import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '..');
const APP_URI = 'ui://codex-tracker/app.html';
const RESOURCE_MIME_TYPE = 'text/html;profile=mcp-app';
const LIVE_RUN_PATH = path.join(os.homedir(), '.gemini', 'config', 'codex-live-run.json');
const CODEX_SQLITE_PATH = path.join(os.homedir(), '.codex', 'state_5.sqlite');

function parseArgs(argv) {
  let dataDir = path.join(PLUGIN_ROOT, 'data');
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--data-dir' && argv[i + 1]) {
      dataDir = argv[i + 1];
      i += 1;
    } else if (argv[i].startsWith('--data-dir=')) {
      dataDir = argv[i].slice('--data-dir='.length);
    }
  }
  return { dataDir };
}

const { dataDir } = parseArgs(process.argv.slice(2));
const STATE_FILE = path.join(dataDir, 'board-state.json');

function cleanWorkspacePath(raw) {
  if (!raw || typeof raw !== 'string') return '';
  return raw.replace(/^\\\\\?\\/, '');
}

function workspaceBasename(raw) {
  const cleaned = cleanWorkspacePath(raw);
  if (!cleaned) return '';
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : cleaned;
}

function readBoardState() {
  try {
    if (!fs.existsSync(STATE_FILE)) {
      return { activeTaskId: null, tasks: [] };
    }
    const parsed = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    const tasks = Array.isArray(parsed.tasks) ? parsed.tasks : [];
    const activeTaskId = typeof parsed.activeTaskId === 'string' ? parsed.activeTaskId : tasks[0]?.id ?? null;
    return { activeTaskId, tasks };
  } catch {
    return { activeTaskId: null, tasks: [] };
  }
}

function writeBoardState(state) {
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
  const tmpFile = `${STATE_FILE}.tmp-${process.pid}`;
  fs.writeFileSync(tmpFile, JSON.stringify(state, null, 2), 'utf8');
  fs.renameSync(tmpFile, STATE_FILE);
}

function readLiveRun() {
  try {
    if (!fs.existsSync(LIVE_RUN_PATH)) return null;
    const raw = fs.readFileSync(LIVE_RUN_PATH, 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function readRecentCodexThreads(limit = 12) {
  if (!fs.existsSync(CODEX_SQLITE_PATH)) {
    return { codexThreads: [], sqliteError: null };
  }
  let db = null;
  try {
    db = new DatabaseSync(CODEX_SQLITE_PATH, { readOnly: true });
    const rows = db
      .prepare(
        `SELECT id, cwd, model, name, title, updated_at
         FROM threads
         WHERE source = 'vscode' AND COALESCE(archived, 0) = 0
         ORDER BY updated_at DESC
         LIMIT ?`
      )
      .all(limit);

    const codexThreads = rows.map((r) => {
      const cwd = cleanWorkspacePath(r.cwd || '');
      const rawTitle = (r.name || r.title || '').trim();
      const firstLine = rawTitle.split(/\r?\n/)[0] || '(未命名会话)';
      return {
        id: String(r.id || ''),
        title: firstLine.slice(0, 120),
        cwd,
        workspaceName: workspaceBasename(cwd) || '未知目录',
        model: String(r.model || ''),
        updatedAt: Number(r.updated_at || 0),
      };
    });
    return { codexThreads, sqliteError: null };
  } catch (err) {
    return { codexThreads: [], sqliteError: err instanceof Error ? err.message : String(err) };
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // ignore close failure
      }
    }
  }
}

function buildPayload(state) {
  const activeTask = state.tasks.find((t) => t.id === state.activeTaskId) || state.tasks[0] || null;
  const liveRun = readLiveRun();
  const { codexThreads, sqliteError } = readRecentCodexThreads(12);
  return {
    activeTaskId: activeTask ? activeTask.id : null,
    activeTask,
    tasks: state.tasks,
    liveRun,
    codexThreads,
    sqliteError,
    refreshedAt: new Date().toISOString(),
  };
}

function summarizeText(payload) {
  const t = payload.activeTask;
  if (!t) {
    return 'Codex 任务看板已就绪（当前暂无记录的派单任务；已同步 Codex 工作区动态）。';
  }
  const done = (t.steps || []).filter((s) => s.status === 'done').length;
  const total = (t.steps || []).length;
  const activeIdx = (t.steps || []).findIndex((s) => s.status === 'in_progress');
  const stepNote = total > 0 ? `步骤 ${done}/${total}${activeIdx >= 0 ? `（当前第 ${activeIdx + 1} 步：${t.steps[activeIdx].title}）` : ''}` : '';
  return [
    `看板已更新：${t.title} [${t.status}]`,
    t.workspacePath ? `工作区：${t.workspacePath}` : '',
    t.codexThreadName ? `Codex 会话：${t.codexThreadName}${t.codexThreadId ? ` (${t.codexThreadId})` : ''}` : '',
    stepNote,
    t.summary ? `当前进展：${t.summary}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

const StepSchema = z.object({
  title: z.string().describe('步骤简明中文标题'),
  status: z.enum(['pending', 'in_progress', 'done', 'failed']).describe('步骤状态'),
  detail: z.string().optional().describe('该步的具体说明或产出'),
});

const BoardInputShape = {
  task_id: z.string().optional().describe('任务唯一 ID；不传时按更新当前任务或新建任务处理'),
  task_title: z.string().optional().describe('Antigravity 总结的任务总标题'),
  summary: z.string().optional().describe('当前走到哪一步的简明人话总结'),
  status: z.enum(['idle', 'planning', 'running', 'completed', 'failed']).optional().describe('整体任务状态'),
  workspace_path: z.string().optional().describe('Codex 正在运行的工作区目录，例如 D:\\my-workspace'),
  codex_thread_name: z.string().optional().describe('Codex 桌面版里对应的任务会话标题'),
  codex_thread_id: z.string().optional().describe('Codex 会话 thread_id'),
  model: z.string().optional().describe('本次调用的模型，例如 gpt-6.2-sol 或 gpt-6.2-astra'),
  effort: z.string().optional().describe('推理深度，如 low / medium / high'),
  sandbox: z.string().optional().describe('沙箱权限，如 read-only / workspace-write'),
  subagents_note: z.string().optional().describe('子代理编排说明，例如 Astra 主控 + Sol 子代理'),
  steps: z.array(StepSchema).optional().describe('由 Antigravity 总结的任务步骤列表'),
};

function hasUpdateFields(args) {
  return Object.keys(BoardInputShape).some((k) => args[k] !== undefined);
}

function upsertTask(state, args) {
  const now = new Date().toISOString();
  const targetId = args.task_id || (args.task_title ? `task-${Date.now()}` : state.activeTaskId || `task-${Date.now()}`);
  const idx = state.tasks.findIndex((t) => t.id === targetId);
  const existing = idx >= 0 ? state.tasks[idx] : null;

  const workspacePath = cleanWorkspacePath(
    args.workspace_path !== undefined ? args.workspace_path : existing?.workspacePath || ''
  );

  const normalizedSteps =
    args.steps !== undefined
      ? args.steps.map((s) => ({
          title: s.title,
          status: s.status,
          detail: s.detail || '',
          updatedAt: now,
        }))
      : existing?.steps || [];

  const updated = {
    id: targetId,
    title: args.task_title ?? existing?.title ?? '未命名 Codex 任务',
    summary: args.summary ?? existing?.summary ?? '',
    status: args.status ?? existing?.status ?? 'planning',
    workspacePath,
    workspaceName: workspaceBasename(workspacePath) || existing?.workspaceName || '',
    codexThreadName: args.codex_thread_name ?? existing?.codexThreadName ?? '',
    codexThreadId: args.codex_thread_id ?? existing?.codexThreadId ?? '',
    model: args.model ?? existing?.model ?? '',
    effort: args.effort ?? existing?.effort ?? '',
    sandbox: args.sandbox ?? existing?.sandbox ?? '',
    subagentsNote: args.subagents_note ?? existing?.subagentsNote ?? '',
    steps: normalizedSteps,
    createdAt: existing?.createdAt || now,
    updatedAt: now,
  };

  const remaining = state.tasks.filter((t) => t.id !== targetId);
  const nextTasks = [updated, ...remaining].slice(0, 30);
  return { activeTaskId: updated.id, tasks: nextTasks };
}

const server = new McpServer({
  name: 'codex-tracker',
  version: '1.0.0',
});

server.registerResource(
  'codex-tracker-app',
  APP_URI,
  {
    title: 'Codex 任务看板',
    description: 'Antigravity 右侧边栏 Codex 任务步骤与工作区实时看板',
    mimeType: RESOURCE_MIME_TYPE,
    _meta: {
      ui: {
        prefersBorder: false,
      },
    },
  },
  async () => {
    const htmlPath = process.env.CODEX_TRACKER_APP_HTML || path.join(PLUGIN_ROOT, 'dist', 'app.html');
    const html = fs.readFileSync(htmlPath, 'utf8');
    return {
      contents: [
        {
          uri: APP_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: html,
          _meta: {
            ui: {
              prefersBorder: false,
            },
          },
        },
      ],
    };
  }
);

server.registerTool(
  'codex_board',
  {
    title: 'Codex 任务看板',
    description:
      '打开或更新 Antigravity 右侧边栏的 Codex 任务看板：展示 Antigravity 总结的任务步骤、当前走到哪一步，以及 Codex 正在哪一个工作区的哪条任务下运行。不传参数时直接打开/刷新当前看板。',
    inputSchema: BoardInputShape,
    _meta: {
      ui: {
        resourceUri: APP_URI,
      },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'Codex 任务看板' },
          { type: 'global', title: 'Codex 任务看板' },
        ],
      },
    },
  },
  async (args = {}) => {
    let state = readBoardState();
    if (hasUpdateFields(args)) {
      state = upsertTask(state, args);
      writeBoardState(state);
    }
    const payload = buildPayload(state);
    return {
      content: [{ type: 'text', text: summarizeText(payload) }],
      structuredContent: payload,
    };
  }
);

server.registerTool(
  'app_get_board_state',
  {
    title: '读取看板实时状态',
    description: '供看板界面刷新任务进度与 Codex 工作区动态。',
    inputSchema: {},
    _meta: {
      ui: {
        visibility: ['app'],
      },
    },
  },
  async () => {
    const state = readBoardState();
    const payload = buildPayload(state);
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: payload,
    };
  }
);

server.registerTool(
  'app_select_task',
  {
    title: '切换当前查看任务',
    description: '在历史派单中切换当前重点展示的任务。',
    inputSchema: {
      task_id: z.string(),
    },
    _meta: {
      ui: {
        visibility: ['app'],
      },
    },
  },
  async ({ task_id }) => {
    const state = readBoardState();
    const exists = state.tasks.some((t) => t.id === task_id);
    const nextState = exists ? { ...state, activeTaskId: task_id } : state;
    if (exists) {
      writeBoardState(nextState);
    }
    const payload = buildPayload(nextState);
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: payload,
    };
  }
);

const transport = new StdioServerTransport();
await server.connect(transport);
