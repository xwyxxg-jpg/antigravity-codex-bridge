import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';

interface TaskStep {
  title: string;
  status: 'pending' | 'in_progress' | 'done' | 'failed';
  detail?: string;
  updatedAt?: string;
}

interface TrackedTask {
  id: string;
  title: string;
  summary: string;
  status: 'idle' | 'planning' | 'running' | 'completed' | 'failed';
  workspacePath: string;
  workspaceName: string;
  codexThreadName: string;
  codexThreadId: string;
  model: string;
  effort: string;
  sandbox: string;
  subagentsNote: string;
  steps: TaskStep[];
  createdAt: string;
  updatedAt: string;
}

interface LiveRun {
  status?: string;
  threadId?: string;
  title?: string;
  cwd?: string;
  model?: string;
  effort?: string;
  sandbox?: string;
  startedAt?: string;
  updatedAt?: string;
  lastCommand?: string;
  commandsCount?: number;
  fileChanges?: string[];
  subagentEventsCount?: number;
  error?: string;
}

interface CodexThreadItem {
  id: string;
  title: string;
  cwd: string;
  workspaceName: string;
  model: string;
  updatedAt: number;
}

interface BoardPayload {
  activeTaskId: string | null;
  activeTask: TrackedTask | null;
  tasks: TrackedTask[];
  liveRun: LiveRun | null;
  codexThreads: CodexThreadItem[];
  sqliteError?: string | null;
  refreshedAt: string;
}

const app = new App({ name: 'Codex 任务看板', version: '1.0.0' }, {});

let boardState: BoardPayload | null = null;
let activeBottomTab: 'history' | 'codex' = 'history';
let autoRefresh = true;
let isRefreshing = false;
let lastError = '';
let pollTimer: number | null = null;

function esc(value: unknown): string {
  const s = value == null ? '' : String(value);
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function statusLabel(status: string | undefined): { text: string; cls: string; pulse: boolean } {
  switch (status) {
    case 'running':
      return { text: '运行中', cls: 'pill-running', pulse: true };
    case 'planning':
      return { text: '规划中', cls: 'pill-planning', pulse: true };
    case 'completed':
      return { text: '已完成', cls: 'pill-completed', pulse: false };
    case 'failed':
      return { text: '出错', cls: 'pill-failed', pulse: false };
    default:
      return { text: '待派单', cls: 'pill-idle', pulse: false };
  }
}

function formatTime(isoOrEpoch: string | number | undefined): string {
  if (!isoOrEpoch) return '';
  let date: Date;
  if (typeof isoOrEpoch === 'number') {
    date = new Date(isoOrEpoch > 1e12 ? isoOrEpoch : isoOrEpoch * 1000);
  } else {
    date = new Date(isoOrEpoch);
  }
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function formatDateTime(epochSec: number | undefined): string {
  if (!epochSec) return '';
  const d = new Date(epochSec > 1e12 ? epochSec : epochSec * 1000);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

function formatElapsed(startedIso: string | undefined): string {
  if (!startedIso) return '';
  const ms = Date.now() - new Date(startedIso).getTime();
  if (!Number.isFinite(ms) || ms < 0) return '';
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return `${m}m ${s % 60}s`;
}

function applyPayload(result: { structuredContent?: unknown } | undefined): void {
  const sc = result?.structuredContent as BoardPayload | undefined;
  if (sc && typeof sc === 'object') {
    boardState = sc;
    lastError = '';
  }
}

async function refreshFromServer(): Promise<void> {
  if (isRefreshing) return;
  isRefreshing = true;
  render();
  try {
    const res = await app.callServerTool({ name: 'app_get_board_state', arguments: {} });
    applyPayload(res);
  } catch (err) {
    lastError = err instanceof Error ? err.message : String(err);
  } finally {
    isRefreshing = false;
    render();
  }
}

async function selectTask(taskId: string): Promise<void> {
  try {
    const res = await app.callServerTool({
      name: 'app_select_task',
      arguments: { task_id: taskId },
    });
    applyPayload(res);
  } catch (err) {
    lastError = err instanceof Error ? err.message : String(err);
  }
  render();
}

function syncPolling(): void {
  if (pollTimer !== null) {
    window.clearInterval(pollTimer);
    pollTimer = null;
  }
  if (autoRefresh) {
    pollTimer = window.setInterval(() => {
      void refreshFromServer();
    }, 5000);
  }
}

function renderStepIcon(status: TaskStep['status']): string {
  switch (status) {
    case 'done':
      return '<span class="step-icon done" title="已完成">✓</span>';
    case 'in_progress':
      return '<span class="step-icon in_progress" title="进行中">●</span>';
    case 'failed':
      return '<span class="step-icon failed" title="失败">✕</span>';
    default:
      return '<span class="step-icon pending" title="待执行">○</span>';
  }
}

function renderLiveBanner(live: LiveRun | null, active: TrackedTask | null): string {
  if (!live || !live.status) return '';
  const isRunning = live.status === 'running';
  const matchesThread = !active?.codexThreadId || !live.threadId || active.codexThreadId === live.threadId;
  if (!isRunning && !matchesThread) return '';
  if (!isRunning && active?.status === 'completed') return '';

  const elapsed = isRunning ? formatElapsed(live.startedAt) : '';
  const wsName = live.cwd ? live.cwd.replace(/^\\\\\?\\/, '').split(/[\\/]/).filter(Boolean).pop() || live.cwd : '';
  const fileLine =
    live.fileChanges && live.fileChanges.length > 0
      ? `<div>修改文件：<span class="mono">${esc(live.fileChanges.slice(-2).join(', '))}</span></div>`
      : '';
  const cmdLine = live.lastCommand
    ? `<div>最近命令：<span class="mono">${esc(live.lastCommand)}</span></div>`
    : '';

  return `
    <div class="live-banner">
      <div class="live-banner-head">
        <span>${isRunning ? '● Codex 正在后台执行' : `最近一次执行状态：${esc(live.status)}`}</span>
        <span>${elapsed ? `已用时 ${esc(elapsed)}` : esc(formatTime(live.updatedAt))}</span>
      </div>
      ${live.cwd ? `<div>运行目录：<span class="ws-badge">${esc(wsName)}</span><span class="mono muted">${esc(live.cwd)}</span></div>` : ''}
      ${live.title ? `<div>会话任务：${esc(live.title)}</div>` : ''}
      ${cmdLine}
      ${fileLine}
    </div>
  `;
}

function renderActiveTask(task: TrackedTask | null, live: LiveRun | null): string {
  if (!task) {
    const liveHtml = renderLiveBanner(live, null);
    return `
      ${liveHtml}
      <div class="card">
        <h2 class="task-heading">当前暂无进行中的派单任务</h2>
        <div class="summary-callout">你可以直接在对话里用口语交代想让 Codex 做的事（例如“帮我把 D:\\my-workspace 下的笔记整理成索引”）。Antigravity 梳理好边界并派单后，这里会实时显示步骤进度与 Codex 所在工作区。</div>
      </div>
    `;
  }

  const steps = Array.isArray(task.steps) ? task.steps : [];
  const total = steps.length;
  const doneCount = steps.filter((s) => s.status === 'done').length;
  const activeIndex = steps.findIndex((s) => s.status === 'in_progress');
  const currentStepNum = activeIndex >= 0 ? activeIndex + 1 : doneCount;
  const pct = total > 0 ? Math.round((doneCount / total) * 100) : task.status === 'completed' ? 100 : 0;
  const isAllDone = total > 0 && doneCount === total;

  const wsName = task.workspaceName || (task.workspacePath ? task.workspacePath.split(/[\\/]/).filter(Boolean).pop() || task.workspacePath : '未指定');

  const stepsHtml =
    steps.length > 0
      ? `<div class="steps-list">
          ${steps
            .map((step, idx) => {
              const cls =
                step.status === 'in_progress'
                  ? 'step-item active'
                  : step.status === 'failed'
                  ? 'step-item failed'
                  : 'step-item';
              return `
                <div class="${cls}">
                  ${renderStepIcon(step.status)}
                  <div class="step-body">
                    <div class="step-title-row">
                      <span class="step-title">${idx + 1}. ${esc(step.title)}</span>
                      <span class="step-time">${esc(formatTime(step.updatedAt))}</span>
                    </div>
                    ${step.detail ? `<div class="step-detail">${esc(step.detail)}</div>` : ''}
                  </div>
                </div>
              `;
            })
            .join('')}
        </div>`
      : '<div class="empty-state">尚未写入细化步骤</div>';

  return `
    <div class="card">
      <div class="card-header">
        <span class="card-title">Codex 运行位置与会话</span>
        <span class="step-time">更新于 ${esc(formatTime(task.updatedAt))}</span>
      </div>
      <h2 class="task-heading">${esc(task.title)}</h2>
      <div class="meta-grid">
        <span class="meta-label">所在工作区</span>
        <span class="meta-value">
          <span class="ws-badge">${esc(wsName)}</span>
          <span class="mono muted">${esc(task.workspacePath || '未指定')}</span>
        </span>
        <span class="meta-label">Codex 任务</span>
        <span class="meta-value">
          ${task.codexThreadName ? esc(task.codexThreadName) : '<span class="muted">等待创建或未命名</span>'}
          ${task.codexThreadId ? `<div class="mono muted">ID: ${esc(task.codexThreadId.slice(0, 12))}…</div>` : ''}
        </span>
        <span class="meta-label">调度配置</span>
        <span class="meta-value">
          <div class="tag-row">
            ${task.model ? `<span class="tag">${esc(task.model)}</span>` : ''}
            ${task.effort ? `<span class="tag">effort: ${esc(task.effort)}</span>` : ''}
            ${task.sandbox ? `<span class="tag">${esc(task.sandbox)}</span>` : ''}
            ${task.subagentsNote ? `<span class="tag">${esc(task.subagentsNote)}</span>` : ''}
          </div>
        </span>
      </div>
      ${renderLiveBanner(live, task)}
    </div>

    <div class="card">
      <div class="card-header">
        <span class="card-title">Antigravity 总结的任务步骤</span>
        <span class="mono muted">${total > 0 ? `${doneCount}/${total} 步 (${pct}%)` : ''}</span>
      </div>
      ${
        total > 0
          ? `
            <div class="progress-row">
              <span>${activeIndex >= 0 ? `当前进行到第 ${currentStepNum} 步` : isAllDone ? '全部步骤已完成' : `已完成 ${doneCount} 步`}</span>
              <span>${pct}%</span>
            </div>
            <div class="progress-track">
              <div class="progress-fill ${isAllDone ? 'done' : ''}" style="width: ${pct}%"></div>
            </div>
          `
          : ''
      }
      ${task.summary ? `<div class="summary-callout">${esc(task.summary)}</div>` : ''}
      ${stepsHtml}
    </div>
  `;
}

function renderBottomDrawer(state: BoardPayload): string {
  const historyRows =
    state.tasks.length > 0
      ? state.tasks
          .map((t) => {
            const st = statusLabel(t.status);
            const selected = t.id === state.activeTaskId ? 'selected' : '';
            return `
              <button type="button" class="list-row ${selected}" data-select-task="${esc(t.id)}">
                <div class="list-row-top">
                  <span class="list-row-title">${esc(t.title)}</span>
                  <span class="pill ${st.cls}">${esc(st.text)}</span>
                </div>
                <div class="muted" style="font-size:11px;">
                  <span class="ws-badge">${esc(t.workspaceName || '未指定')}</span>
                  ${t.model ? `<span class="mono">${esc(t.model)}</span> · ` : ''}${esc(formatTime(t.updatedAt))}
                </div>
              </button>
            `;
          })
          .join('')
      : '<div class="empty-state">暂无历史派单记录</div>';

  const codexRows =
    state.codexThreads.length > 0
      ? state.codexThreads
          .map((th) => {
            return `
              <div class="list-row static">
                <div class="list-row-top">
                  <span class="list-row-title" title="${esc(th.title)}">${esc(th.title)}</span>
                  <span class="step-time">${esc(formatDateTime(th.updatedAt))}</span>
                </div>
                <div class="muted" style="font-size:11px;">
                  <span class="ws-badge">${esc(th.workspaceName)}</span>
                  ${th.model ? `<span class="mono">${esc(th.model)}</span> · ` : ''}
                  <span class="mono">${esc(th.id.slice(0, 8))}</span>
                </div>
              </div>
            `;
          })
          .join('')
      : `<div class="empty-state">${state.sqliteError ? `读取 Codex 记录失败：${esc(state.sqliteError)}` : '暂未读取到 Codex 桌面版会话'}</div>`;

  return `
    <div class="card">
      <div class="tabs-bar">
        <button type="button" class="tab-btn ${activeBottomTab === 'history' ? 'active' : ''}" data-tab="history">
          历史派单 (${state.tasks.length})
        </button>
        <button type="button" class="tab-btn ${activeBottomTab === 'codex' ? 'active' : ''}" data-tab="codex">
          Codex 工作区动态 (${state.codexThreads.length})
        </button>
      </div>
      <div class="list-stack">
        ${activeBottomTab === 'history' ? historyRows : codexRows}
      </div>
    </div>
  `;
}

function render(): void {
  const root = document.getElementById('app');
  if (!root) return;

  const active = boardState?.activeTask ?? null;
  const effectiveStatus =
    boardState?.liveRun?.status === 'running' && active?.status !== 'completed'
      ? 'running'
      : active?.status ?? (boardState?.liveRun?.status === 'running' ? 'running' : 'idle');
  const pill = statusLabel(effectiveStatus);

  root.innerHTML = `
    <div class="topbar">
      <div class="topbar-title-group">
        <h1 class="topbar-title">Codex 任务看板</h1>
        <span class="pill ${pill.cls}">
          ${pill.pulse ? '<span class="pulse-dot"></span>' : ''}
          ${esc(pill.text)}
        </span>
      </div>
      <div class="topbar-actions">
        <button type="button" class="btn ${autoRefresh ? 'btn-active' : ''}" id="btn-auto">
          ${autoRefresh ? '5s 自动' : '已暂停'}
        </button>
        <button type="button" class="btn" id="btn-refresh" ${isRefreshing ? 'disabled' : ''}>
          ${isRefreshing ? '刷新中…' : '刷新'}
        </button>
      </div>
    </div>
    ${lastError ? `<div class="pill pill-failed">通信提示：${esc(lastError)}</div>` : ''}
    ${renderActiveTask(active, boardState?.liveRun ?? null)}
    ${boardState ? renderBottomDrawer(boardState) : ''}
  `;

  root.querySelector('#btn-refresh')?.addEventListener('click', () => {
    void refreshFromServer();
  });
  root.querySelector('#btn-auto')?.addEventListener('click', () => {
    autoRefresh = !autoRefresh;
    syncPolling();
    render();
  });
  root.querySelectorAll<HTMLElement>('[data-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const tab = btn.dataset.tab;
      if (tab === 'history' || tab === 'codex') {
        activeBottomTab = tab;
        render();
      }
    });
  });
  root.querySelectorAll<HTMLElement>('[data-select-task]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.selectTask;
      if (id) void selectTask(id);
    });
  });
}

// Register handlers BEFORE connect() so initial tool input/result are never missed.
app.ontoolinput = () => {
  if (!boardState) render();
};

app.ontoolresult = (result) => {
  applyPayload(result);
  render();
};

app.ontoolcancelled = () => {
  render();
};

app.onhostcontextchanged = (ctx) => {
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

async function init(): Promise<void> {
  render();
  await app.connect();
  const ctx = app.getHostContext();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  syncPolling();

  window.setTimeout(() => {
    if (!boardState) {
      void refreshFromServer();
    }
  }, 350);
}

void init();
