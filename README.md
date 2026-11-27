# Antigravity Codex Bridge

将 **Google Antigravity** 与 **OpenAI Codex（桌面版 / `codex app-server`）** 打通的一套“主控编排技能 + 右侧边栏实时任务看板”组合方案。

核心理念：**你只需用日常口语跟 Antigravity 聊需求，Antigravity 负责追问补齐边界、转译成严谨任务单、通过官方 `codex app-server` 协议派给本地 Codex 执行（全程在 Codex 桌面版侧边栏可见），并把 Codex 的冗长输出过滤成简洁大白话汇报给你，同时在 Antigravity 右侧边栏实时展示步骤进度。**

---

## 整体架构

```mermaid
flowchart LR
    U["用户（日常口语需求）"] --> A["Antigravity 主控<br/>codex-orchestrator Skill"]
    A -->|"1. 更新步骤与工作区位置"| B["右侧边栏看板插件<br/>codex-tracker (MCP App)"]
    A -->|"2. 严谨提示词 + app-server JSON-RPC"| C["本地 codex.exe<br/>gpt-6.2-sol / gpt-6.2-astra"]
    C -->|"写入 source=vscode 会话"| D["Codex 桌面版侧边栏<br/>可随时查看细节与接管"]
    C -->|"写入实时命令/文件遥测"| B
    C -->|"3. 原始输出与证据"| A
    A -->|"4. 收口防火墙过滤后的人话结论"| U
```

---

## 核心特性

### 1. `codex-orchestrator` 全局编排技能
- **低负担需求梳理**：派单前按「目标、范围与权限、约束与禁止项、交付形式」四要素自检；没说清时先用 2–4 个简短问题确认，不让用户手写长规范。
- **GPT-6.2 分级调度与子代理**：
  - 简单/常规任务走 `gpt-6.2-sol`；
  - 复杂/多文件工程走 `gpt-6.2-astra`，并支持指示 Astra 开启原生 `spawn_agent` 子代理，或由 **Astra 主控 + Sol 子代理分工执行**。
- **官方 `codex app-server` 派单（非 `codex exec`）**：原生写入 `source=vscode` 并设置中文会话标题，在 **Codex 桌面版**侧边栏直接可见并支持同会话续跑返工。
- **收口防火墙（防带偏 + 去 GPT 化）**：把 Codex 当作取证与执行外援，过滤其防御性免责声明、长篇代码词堆砌和假想风险，由 Antigravity 独立决策并用大白话短平快汇报结果。

### 2. `codex-tracker` 右侧边栏任务看板（MCP App）
- **Antigravity 右上角辅助面板打开**：基于 `@modelcontextprotocol/ext-apps` 构建，单文件打包内联运行，适配明/暗主题。
- **任务步骤与位置一眼看清**：展示 Antigravity 总结的步骤进度条、当前走到哪一步、Codex 正在哪个工作区目录下跑、对应的 Codex 会话名与 `thread_id`。
- **实时遥测 + Codex 桌面版动态**：支持 5 秒自动刷新，底部可只读查看本地 `~/.codex/state_5.sqlite` 中各工作区最近的 Codex 会话动态。

---

## 前置条件

- **Google Antigravity** 桌面端
- **OpenAI Codex 桌面版**（或内置 `codex.exe` 的 VS Code OpenAI 扩展，需已在本地完成登录配置）
- **Node.js `22.5+`**（插件后端使用了原生 `node:sqlite`）
- **Python `3.10+`**（运行 `dispatch_codex.py` 调度脚本）

---

## 快速安装（Windows）

### 方式一：一键脚本安装
克隆本仓库后，在仓库根目录运行 PowerShell：

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

脚本会自动将：
- `skills/codex-orchestrator` 复制到 `%USERPROFILE%\.gemini\config\skills\codex-orchestrator`
- `plugins/codex-tracker` 复制到 `%USERPROFILE%\.gemini\config\plugins\codex-tracker`，并执行依赖安装与前端构建（`dist/app.html`）

### 方式二：手动安装
1. 将 `skills/codex-orchestrator` 复制到 `%USERPROFILE%\.gemini\config\skills\codex-orchestrator`。
2. 将 `plugins/codex-tracker` 复制到 `%USERPROFILE%\.gemini\config\plugins\codex-tracker`。
3. 进入插件目录构建前端：
   ```powershell
   cd "$env:USERPROFILE\.gemini\config\plugins\codex-tracker"
   npm ci
   npm run build
   ```

---

## 使用方式

1. **打开右侧任务看板**：在 Antigravity 右上角辅助面板点击 **`+`**，选择 **`Codex 任务看板`**（也可从左侧栏打开）。
2. **自然派单**：新开对话后直接说：
   - “交给 Codex 帮我整理 `D:\my-workspace` 下的文档目录”
   - “派给 GPT-6.2-astra，用子代理拆开审查这个项目”
3. **查看详细过程**：需要审计 Codex 执行的每条命令或接管会话时，打开 **Codex 桌面版**（如未热刷新，切换一下工作区或重开即可看到对应中文标题会话）。

---

## 目录结构

```text
antigravity-codex-bridge/
├── install.ps1                          # Windows 一键安装与构建脚本
├── LICENSE                              # MIT License
├── README.md
├── skills/
│   └── codex-orchestrator/              # Antigravity 主控编排技能
│       ├── SKILL.md
│       ├── references/
│       │   └── prompt_template.md       # 严谨派单模板 & Astra+Sol 协同模板
│       └── scripts/
│           └── dispatch_codex.py        # codex app-server --stdio 调度脚本
└── plugins/
    └── codex-tracker/                   # Antigravity MCP App 任务看板插件
        ├── plugin.json
        ├── mcp_config.json
        ├── package.json
        ├── assets/logo.svg
        ├── app/                         # 前端源码（TS / CSS / HTML 模板）
        ├── scripts/build-app.mjs        # 单文件打包脚本
        ├── server/index.mjs             # MCP Server + 只读 SQLite 同步
        └── skills/codex-tracker/SKILL.md
```

---

## License

[MIT](./LICENSE)
