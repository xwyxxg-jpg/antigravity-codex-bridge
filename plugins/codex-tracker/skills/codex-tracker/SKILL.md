---
name: codex-tracker
description: >-
  Update the Codex 任务看板 (codex_board) side-pane UI whenever Antigravity plans,
  dispatches, advances, or completes a task delegated to Codex / GPT. Use alongside
  codex-orchestrator or whenever the user asks to view or track Codex task progress.
---

# Codex 任务看板同步规范

当你在处理需要派给 Codex（GPT-6.2）的任务，或用户打开/询问看板进度时，使用 `codex_board` 工具实时同步进度，让用户可以在 Antigravity 右侧边栏随时看到：

1. **你总结的任务步骤（`steps`）**：每步用简洁清晰的中文标题 + 状态（`pending` / `in_progress` / `done` / `failed`）+ 当前细节 `detail`，并写清 `summary` 说明当前走到哪一步。
   - **提炼铁律**：`summary` 与步骤 `detail` 必须由 Antigravity 用**简短大白话（1–2 句话）**提炼，直接说“干了啥 / 卡在哪 / 下一步干嘛”，**严禁**粘贴 Codex 冗长输出、防御性免责话术、代码条件表达式（如 `field == ''`）、64 位哈希、备份文件名或成串样本编号，保证用户 2 秒扫完。
2. **Codex 所在位置与具体任务**：
   - `workspace_path`：明确写出 Codex 正在运行的目录（如 `D:\my-workspace`）。
   - `codex_thread_name` 与 `codex_thread_id`：写清 Codex 桌面版里对应的会话标题和 ID。
   - `model` / `effort` / `sandbox` / `subagents_note`：标明使用的是 `gpt-6.2-sol` 还是 `gpt-6.2-astra`，以及是否开启了子代理。

## 更新时机

- **派单前 / 需求拆解完成**：调用 `codex_board`（`status: "planning"` 或 `"running"`），把拆好的全流程步骤写上去，并把当前第 1 步标为 `in_progress`。
- **关键节点推进**：每推进一个阶段或收到 Codex 中间结果时，更新对应步骤状态为 `done`、下一步为 `in_progress`，并更新 `summary` 与 `codex_thread_id`。
- **任务完成或失败**：将 `status` 设为 `"completed"` 或 `"failed"`，把最终结论摘要写入 `summary` 和最后一步 `detail`。
- **纯查看**：用户想直接打开或看当前看板时，直接调用 `codex_board({})`。
