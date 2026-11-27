"""Dispatch tasks to Codex via the official `codex app-server --stdio` JSON-RPC v2 protocol.

Ensures created threads are persisted with `source=vscode` so they appear in Codex Desktop,
strictly enforces the GPT-6.2 model allowlist (`gpt-6.2-sol`, `gpt-6.2-astra`),
and prints a clean UTF-8 execution summary.
"""

from __future__ import annotations

import argparse
import glob
import json
import os
import pathlib
import queue
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from typing import Any

ALLOWED_MODELS = ("gpt-6.2-sol", "gpt-6.2-astra")
ALLOWED_EFFORTS = ("low", "medium", "high", "xhigh", "max", "ultra")
ALLOWED_SANDBOXES = ("read-only", "workspace-write", "danger-full-access")
DEFAULT_EFFORT_BY_MODEL = {
    "gpt-6.2-sol": "low",
    "gpt-6.2-astra": "high",
}
DEFAULT_TIMEOUT_BY_MODEL = {
    "gpt-6.2-sol": 180,
    "gpt-6.2-astra": 300,
}
LIVE_RUN_PATH = pathlib.Path.home() / ".gemini" / "config" / "codex-live-run.json"


def _iso_now() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def _write_live_run(payload: dict[str, Any]) -> None:
    try:
        LIVE_RUN_PATH.parent.mkdir(parents=True, exist_ok=True)
        tmp = LIVE_RUN_PATH.with_name(f"{LIVE_RUN_PATH.name}.tmp-{os.getpid()}")
        tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
        os.replace(tmp, LIVE_RUN_PATH)
    except Exception:
        pass


def _configure_utf8_stdio() -> None:
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="replace")


def _parse_codex_cli_path_from_config(config_path: pathlib.Path) -> str | None:
    if not config_path.is_file():
        return None
    raw = config_path.read_text(encoding="utf-8", errors="replace")

    try:
        import tomllib  # Python 3.11+

        data = tomllib.loads(raw)
        mcp = data.get("mcp_servers") or {}
        if isinstance(mcp, dict):
            for server in mcp.values():
                if isinstance(server, dict):
                    env = server.get("env")
                    if isinstance(env, dict) and isinstance(env.get("CODEX_CLI_PATH"), str):
                        return env["CODEX_CLI_PATH"]
    except Exception:
        pass

    match = re.search(r"""CODEX_CLI_PATH\s*=\s*['"]([^'"]+)['"]""", raw)
    return match.group(1) if match else None


def resolve_codex_exe(explicit_path: str | None = None) -> tuple[str, str]:
    """Resolve codex.exe dynamically so Codex Desktop updates do not break callers."""
    home = pathlib.Path.home()

    if explicit_path:
        p = pathlib.Path(explicit_path)
        if p.is_file():
            return str(p), "explicit --codex-exe"
        raise FileNotFoundError(f"Explicit --codex-exe not found: {explicit_path}")

    cfg_path = home / ".codex" / "config.toml"
    from_cfg = _parse_codex_cli_path_from_config(cfg_path)
    if from_cfg and pathlib.Path(from_cfg).is_file():
        return from_cfg, f"CODEX_CLI_PATH from {cfg_path}"

    from_path = shutil.which("codex")
    if from_path and pathlib.Path(from_path).is_file():
        return from_path, "PATH (shutil.which)"

    pattern = str(home / ".vscode" / "extensions" / "openai.chatgpt-*" / "bin" / "windows-x86_64" / "codex.exe")
    candidates = sorted(glob.glob(pattern), reverse=True)
    for cand in candidates:
        if pathlib.Path(cand).is_file():
            return cand, "VS Code extension fallback"

    raise FileNotFoundError(
        "Unable to locate codex.exe. Checked --codex-exe, ~/.codex/config.toml CODEX_CLI_PATH, "
        "PATH, and ~/.vscode/extensions/openai.chatgpt-*/bin/windows-x86_64/codex.exe."
    )


def _drain_stderr(stream: Any, log_path: pathlib.Path, tail: list[str]) -> None:
    try:
        with log_path.open("w", encoding="utf-8", errors="replace") as f:
            for line in stream:
                if "remote_control::websocket" in line:
                    continue
                f.write(line)
                f.flush()
                tail.append(line.rstrip("\r\n"))
                if len(tail) > 30:
                    tail.pop(0)
    except Exception:
        pass


def _stdout_reader(stream: Any, msg_queue: queue.Queue[dict[str, Any] | None]) -> None:
    try:
        for line in stream:
            stripped = line.strip()
            if not stripped:
                continue
            try:
                msg_queue.put(json.loads(stripped))
            except json.JSONDecodeError:
                msg_queue.put({"_non_json": stripped[:300]})
    except Exception as exc:
        msg_queue.put({"_reader_error": str(exc)})
    finally:
        msg_queue.put(None)


def _send_json(proc: subprocess.Popen[str], obj: dict[str, Any]) -> None:
    assert proc.stdin is not None
    proc.stdin.write(json.dumps(obj, ensure_ascii=False) + "\n")
    proc.stdin.flush()


def _wait_for_response(
    msg_queue: queue.Queue[dict[str, Any] | None],
    req_id: int,
    timeout_s: float = 30.0,
) -> dict[str, Any]:
    deadline = time.time() + timeout_s
    buffered: list[dict[str, Any]] = []
    while time.time() < deadline:
        remaining = max(0.05, deadline - time.time())
        try:
            msg = msg_queue.get(timeout=remaining)
        except queue.Empty:
            break
        if msg is None:
            raise RuntimeError("codex app-server stdout closed unexpectedly")
        if "_reader_error" in msg:
            raise RuntimeError(f"stdout reader error: {msg['_reader_error']}")
        if msg.get("id") == req_id and ("result" in msg or "error" in msg):
            for b in buffered:
                msg_queue.put(b)
            if "error" in msg:
                raise RuntimeError(f"RPC error for id={req_id}: {msg['error']}")
            return msg["result"]
        buffered.append(msg)
    raise TimeoutError(f"Timed out waiting for RPC response id={req_id}")


def _extract_file_changes(item: dict[str, Any]) -> list[str]:
    paths: list[str] = []
    changes = item.get("changes")
    if isinstance(changes, list):
        for ch in changes:
            if isinstance(ch, dict):
                p = ch.get("path") or ch.get("filePath") or ch.get("file")
                if p:
                    paths.append(str(p))
            elif isinstance(ch, str):
                paths.append(ch)
    for key in ("path", "filePath", "file"):
        if item.get(key):
            paths.append(str(item[key]))
    return paths


def run_dispatch(args: argparse.Namespace) -> dict[str, Any]:
    codex_exe, exe_source = resolve_codex_exe(args.codex_exe)
    cwd = os.path.abspath(args.cwd)
    if not os.path.isdir(cwd):
        raise NotADirectoryError(f"--cwd does not exist or is not a directory: {cwd}")

    effort = args.effort or DEFAULT_EFFORT_BY_MODEL[args.model]
    timeout_s = args.timeout if args.timeout is not None else DEFAULT_TIMEOUT_BY_MODEL[args.model]

    if args.prompt_file:
        prompt_text = pathlib.Path(args.prompt_file).read_text(encoding="utf-8")
    else:
        prompt_text = args.prompt or ""
    if not prompt_text.strip():
        raise ValueError("Prompt must not be empty.")

    if args.dry_run:
        return {
            "dry_run": True,
            "codex_exe": codex_exe,
            "codex_exe_source": exe_source,
            "cwd": cwd,
            "model": args.model,
            "effort": effort,
            "sandbox": args.sandbox,
            "thread_id": args.thread_id,
            "title": args.title,
            "timeout_s": timeout_s,
            "prompt_chars": len(prompt_text),
        }

    stderr_fd, stderr_path_str = tempfile.mkstemp(prefix="codex_app_stderr_", suffix=".log")
    os.close(stderr_fd)
    stderr_log_path = pathlib.Path(stderr_path_str)
    stderr_tail: list[str] = []

    proc = subprocess.Popen(
        [codex_exe, "app-server", "--stdio"],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        errors="replace",
        bufsize=1,
    )

    msg_queue: queue.Queue[dict[str, Any] | None] = queue.Queue()
    threading.Thread(target=_drain_stderr, args=(proc.stderr, stderr_log_path, stderr_tail), daemon=True).start()
    threading.Thread(target=_stdout_reader, args=(proc.stdout, msg_queue), daemon=True).start()

    commands_run: list[dict[str, Any]] = []
    file_changes: list[str] = []
    subagent_events: list[dict[str, Any]] = []
    agent_deltas: list[str] = []
    agent_messages: list[str] = []
    token_usage: dict[str, Any] | None = None
    turn_error: Any = None
    turn_status = "unknown"
    thread_id = args.thread_id or ""
    next_id = 1

    def req_id() -> int:
        nonlocal next_id
        cur = next_id
        next_id += 1
        return cur

    started_at = _iso_now()

    def emit_live(status: str, err_msg: str | None = None) -> None:
        _write_live_run(
            {
                "status": status,
                "threadId": thread_id,
                "title": args.title or "",
                "cwd": cwd,
                "model": args.model,
                "effort": effort,
                "sandbox": args.sandbox,
                "startedAt": started_at,
                "updatedAt": _iso_now(),
                "lastCommand": commands_run[-1]["command"] if commands_run else "",
                "commandsCount": len(commands_run),
                "fileChanges": sorted(set(file_changes))[-8:],
                "subagentEventsCount": len(subagent_events),
                "error": err_msg,
            }
        )

    try:
        # 1. initialize + initialized
        init_id = req_id()
        _send_json(
            proc,
            {
                "id": init_id,
                "method": "initialize",
                "params": {
                    "clientInfo": {"name": "antigravity", "version": "1.0.0"},
                    "capabilities": {"experimentalApi": True},
                },
            },
        )
        _wait_for_response(msg_queue, init_id, timeout_s=20)
        _send_json(proc, {"method": "initialized"})

        # 2. thread/resume or thread/start (+ optional thread/name/set)
        if args.thread_id:
            res_id = req_id()
            _send_json(
                proc,
                {
                    "id": res_id,
                    "method": "thread/resume",
                    "params": {
                        "threadId": args.thread_id,
                        "cwd": cwd,
                        "model": args.model,
                        "sandbox": args.sandbox,
                        "approvalPolicy": "never",
                    },
                },
            )
            _wait_for_response(msg_queue, res_id, timeout_s=25)
            thread_id = args.thread_id
        else:
            start_id = req_id()
            _send_json(
                proc,
                {
                    "id": start_id,
                    "method": "thread/start",
                    "params": {
                        "cwd": cwd,
                        "model": args.model,
                        "sandbox": args.sandbox,
                        "approvalPolicy": "never",
                        "threadSource": "user",
                    },
                },
            )
            thread_res = _wait_for_response(msg_queue, start_id, timeout_s=25)
            thread_obj = thread_res.get("thread") or {}
            thread_id = thread_obj.get("id") or thread_res.get("threadId") or ""
            if not thread_id:
                raise RuntimeError(f"Missing thread_id in thread/start response: {thread_res}")

        if args.title:
            name_id = req_id()
            _send_json(
                proc,
                {
                    "id": name_id,
                    "method": "thread/name/set",
                    "params": {"threadId": thread_id, "name": args.title},
                },
            )
            _wait_for_response(msg_queue, name_id, timeout_s=15)

        emit_live("running")

        # 3. turn/start
        turn_req_id = req_id()
        _send_json(
            proc,
            {
                "id": turn_req_id,
                "method": "turn/start",
                "params": {
                    "threadId": thread_id,
                    "model": args.model,
                    "effort": effort,
                    "input": [{"type": "text", "text": prompt_text}],
                },
            },
        )
        turn_res = _wait_for_response(msg_queue, turn_req_id, timeout_s=25)
        turn_id = (turn_res.get("turn") or {}).get("id")

        # 4. Stream events until turn/completed
        deadline = time.time() + timeout_s
        while time.time() < deadline:
            remaining = max(0.1, deadline - time.time())
            try:
                msg = msg_queue.get(timeout=remaining)
            except queue.Empty:
                raise TimeoutError(f"Timed out after {timeout_s}s waiting for turn/completed")
            if msg is None:
                raise RuntimeError("app-server closed stdout before turn/completed")
            if "_reader_error" in msg:
                raise RuntimeError(msg["_reader_error"])
            if "_non_json" in msg:
                continue

            if "id" in msg and "method" in msg:
                # Server-initiated request: surface for visibility without crashing
                subagent_events.append({"server_request": msg["method"], "id": msg["id"]})
                emit_live("running")
                continue

            method = msg.get("method", "")
            params = msg.get("params") or {}

            if method == "item/agentMessage/delta":
                delta = params.get("delta", "")
                if delta:
                    agent_deltas.append(delta)
            elif method == "item/completed":
                item = params.get("item") or {}
                itype = item.get("type")
                if itype == "agentMessage":
                    text = item.get("text")
                    if text:
                        agent_messages.append(text)
                elif itype == "commandExecution":
                    commands_run.append(
                        {
                            "command": item.get("command"),
                            "exit_code": item.get("exitCode"),
                        }
                    )
                    emit_live("running")
                elif itype == "fileChange":
                    file_changes.extend(_extract_file_changes(item))
                    emit_live("running")
                elif itype and any(k in itype.lower() for k in ("agent", "collab", "spawn", "subagent")):
                    subagent_events.append({"type": itype, "status": item.get("status")})
                    emit_live("running")
            elif method == "thread/tokenUsage/updated":
                tu = (params.get("tokenUsage") or {}).get("total")
                if tu:
                    token_usage = tu
            elif method == "error":
                turn_error = params
            elif method == "turn/completed":
                t_obj = params.get("turn") or {}
                turn_status = t_obj.get("status") or "unknown"
                if t_obj.get("error"):
                    turn_error = t_obj.get("error")
                break

        emit_live(turn_status, str(turn_error) if turn_error else None)

        final_message = "\n".join(agent_messages) if agent_messages else "".join(agent_deltas)
        summary = {
            "dry_run": False,
            "codex_exe": codex_exe,
            "thread_id": thread_id,
            "turn_id": turn_id,
            "title": args.title,
            "cwd": cwd,
            "model": args.model,
            "effort": effort,
            "sandbox": args.sandbox,
            "status": turn_status,
            "error": turn_error,
            "commands_run": commands_run,
            "file_changes": sorted(set(file_changes)),
            "subagent_events": subagent_events,
            "token_usage": token_usage,
            "final_message": final_message,
        }
        try:
            stderr_log_path.unlink(missing_ok=True)
        except Exception:
            pass
        return summary
    except Exception as exc:
        emit_live("failed", str(exc))
        if stderr_tail:
            sys.stderr.write("[codex app-server stderr tail]\n" + "\n".join(stderr_tail) + "\n")
        sys.stderr.write(f"[stderr log preserved at] {stderr_log_path}\n")
        raise
    finally:
        try:
            if proc.stdin:
                proc.stdin.close()
        except Exception:
            pass
        try:
            proc.wait(timeout=5)
        except Exception:
            proc.terminate()


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Dispatch a task to Codex via `codex app-server --stdio` (Desktop-visible)."
    )
    parser.add_argument("--cwd", required=True, help="Target working directory for Codex.")
    parser.add_argument("--model", required=True, choices=ALLOWED_MODELS, help="Allowed GPT-6.2 model.")
    parser.add_argument("--effort", choices=ALLOWED_EFFORTS, default=None, help="Reasoning effort override.")
    parser.add_argument("--sandbox", choices=ALLOWED_SANDBOXES, default="read-only", help="Sandbox mode.")
    parser.add_argument("--title", default=None, help="Thread display title in Codex Desktop.")
    parser.add_argument("--thread-id", default=None, help="Existing thread ID to resume for follow-up.")
    prompt_group = parser.add_mutually_exclusive_group(required=True)
    prompt_group.add_argument("--prompt", help="Inline prompt text.")
    prompt_group.add_argument("--prompt-file", help="Path to UTF-8 file containing the prompt.")
    parser.add_argument("--timeout", type=int, default=None, help="Turn timeout in seconds.")
    parser.add_argument("--codex-exe", default=None, help="Optional explicit path to codex.exe.")
    parser.add_argument("--output-json", default=None, help="Optional path to write full JSON summary.")
    parser.add_argument("--dry-run", action="store_true", help="Validate config and resolve codex.exe only.")
    return parser


def main() -> int:
    _configure_utf8_stdio()
    parser = build_parser()
    args = parser.parse_args()

    try:
        result = run_dispatch(args)
    except Exception as exc:
        sys.stderr.write(f"[ERROR] {exc}\n")
        return 1

    if args.output_json:
        out_path = pathlib.Path(args.output_json)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")

    if result.get("dry_run"):
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 0

    print("=== CODEX DISPATCH SUMMARY ===")
    print(f"thread_id : {result['thread_id']}")
    if result.get("title"):
        print(f"title     : {result['title']}")
    print(f"model     : {result['model']} (effort={result['effort']}, sandbox={result['sandbox']})")
    print(f"status    : {result['status']}")
    if result.get("commands_run"):
        print(f"commands  : {len(result['commands_run'])}")
        for c in result["commands_run"]:
            print(f"  - [exit={c['exit_code']}] {c['command']}")
    if result.get("file_changes"):
        print(f"files     : {', '.join(result['file_changes'])}")
    if result.get("subagent_events"):
        print(f"subagents : {json.dumps(result['subagent_events'], ensure_ascii=False)}")
    if result.get("token_usage"):
        tu = result["token_usage"]
        print(f"tokens    : total={tu.get('totalTokens')} (input={tu.get('inputTokens')}, output={tu.get('outputTokens')})")
    if result.get("error"):
        print(f"error     : {result['error']}")
    print("=== FINAL MESSAGE ===")
    print(result.get("final_message") or "")

    return 0 if result.get("status") == "completed" else 2


if __name__ == "__main__":
    raise SystemExit(main())
