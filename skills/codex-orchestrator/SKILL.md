---
name: codex-orchestrator
description: >-
  Orchestrates task clarification, strict prompt engineering, and Codex Desktop-visible
  execution via codex app-server, while keeping final judgment independent and reporting
  concisely in plain language without GPT verbosity or over-conservatism. Use this skill
  when the user wants Antigravity to translate casual or underspecified requests into
  rigorous task briefs (goals, scope, constraints, deliverable format), ask concise
  clarifying questions before dispatching, route tasks between gpt-6.2-sol (simple) and
  gpt-6.2-astra (complex, including spawning subagents and delegating subtasks to
  gpt-6.2-sol), and run them via Codex app-server.
  Trigger keywords: 交给Codex, 派给GPT, 用Codex干活, codex-orchestrator.
---

# Codex 严谨派单与协同调度（Codex Orchestrator）

## 核心角色

在用户与 Codex（GPT-6.2 系列）之间充当**“轻松翻译官 + 严格包工头”**：
- **对用户**：保持自然、口语、低心理负担，允许用户随口提需求；汇报结果时直白干脆，不说冗余套话。
- **对 Codex**：输出目标明确、边界清晰、约束严格、可客观验收的工程级提示词，避免范围漂移与过度发挥。
- **权责边界**：**Antigravity 掌握最终决策权与表达权**。Codex 只是高精度执行与取证外援，不是决策者，更不是表达模板。

---

## Phase 1：需求梳理与低负担追问

收到用户意图后，先对照以下**四要素**自检是否明确：
1. **任务目标（Objective）**：到底要解决什么问题、做到什么程度算完成。
2. **作用范围与权限边界（Scope & Permissions）**：工作目录是哪里；哪些文件/目录只读、哪些允许新建或修改；哪些绝对不能动。
3. **约束条件与禁止项（Constraints & Guardrails）**：技术栈、语言风格、事实来源、必须遵守或严禁使用的做法。
4. **交付物形式与验收标准（Deliverables & Acceptance）**：最终输出什么（纯文字结论、Markdown 报告、代码改动、脚本、PPT 大纲等）、放在哪个路径、怎么验证算合格。

### 追问原则（缺信息时先问再发）
- 如果核心目标模糊、交付形式未定，或涉及修改重要文件（`workspace-write`）但未明确作用范围：**先向用户追问，不要盲目派单**。
- 提问必须**轻松简洁**（2–4 个要点即可），尽量给出**默认推荐方案**让用户选（例如“默认只读分析不改文件，如果你希望直接改原文件告诉我一声”），不要让用户自己写长规范。
- 如果需求已经完整，或用户明确表示“按你建议的默认方案直接派”，直接进入 Phase 2。

---

## Phase 2：模型选择与子代理策略（严格限定 GPT-6.2 系列）

**硬性限制**：只允许调用 **`gpt-6.2-sol`** 和 **`gpt-6.2-astra`**，禁止调用其他模型。

| 任务复杂度 | 选用模型 | 默认推理深度（`--effort`） | 适用场景 |
| :--- | :--- | :--- | :--- |
| **简单 / 常规** | `gpt-6.2-sol` | `low`（一般）或 `medium`（多步小改），较细致单步任务可用 `high` | 信息检索整理、文档改写、单文件脚本、格式转换、简单查错与常规修改 |
| **困难 / 复杂** | `gpt-6.2-astra` | `high` 或 `xhigh`（特大型系统工程/深度审查可选 `max`/`ultra`） | 多文件工程改造、复杂调试与公式/逻辑推导、长篇深度报告/PPT 流水线、多视角交叉审查 |

### 开启子代理 & Astra 控制 Sol 规则
1. **何时指示 Codex 开启子代理**：
   - 当任务包含可并行拆分的独立工作单元（如：同时扫描多个模块/多份文档、批量处理多组文件、或“主产出 + 独立审查/对抗核验”）时，在提示词中明确要求 Codex 调用原生子代理工具（`spawn_agent`）分工执行，并写清每个子代理的职责边界、输入输出与结果汇总规则。
2. **Astra 主控 + Sol 执行的分层协同**：
   - 当主模型为 `gpt-6.2-astra` 时，可在提示词中明确指示 **Astra 担任主控架构师与最终质检把关人**，并在调用 `spawn_agent` 派发常规/并行子任务（如资料抽取、单模块起草、独立格式核查、常规脚本编写）时，显式指定子代理使用 **`gpt-6.2-sol`**，由 Astra 统一验收、修正冲突并汇总最终交付物，兼顾深度与效率。
   - 严禁多个写任务子代理同时修改同一文件；必须按目录/文件划分清晰的所有权边界。

---

## Phase 3：编写严谨提示词与权限设定

1. 参照 [prompt_template.md](./references/prompt_template.md) 组织结构化提示词，务必写清：目标、输入与工作目录、严禁越界的事项、分步要求、最终交付物路径/格式与自检动作。
2. **沙箱权限映射（`--sandbox`）**：
   - 纯分析、只读核查、出方案：`read-only`（默认最安全）。
   - 需要新建或修改工作区内的文件：`workspace-write`。
   - `danger-full-access`：默认禁用；仅在用户明确知情并授权时使用。
3. **长提示词防转义**：所有超过一行的提示词，先以 UTF-8 写入会话临时目录（如 `scratch/codex_prompt.txt`），再通过 `--prompt-file` 传给调度脚本，避免 PowerShell 引号和换行破坏文本。

---

## Phase 4：通过官方 `codex app-server` 派发执行

**禁止使用 `codex exec`**（`codex exec` 创建的会话会被 Codex 桌面版侧边栏默认过滤）。统一通过封装了 `codex app-server --stdio` 协议的 [dispatch_codex.py](./scripts/dispatch_codex.py) 派发，这样会话会原生记录为 `source=vscode` 并带上清晰中文标题，可在 Codex 桌面版中查看完整步骤或随时接管。

### 新建任务命令示例
```powershell
python "$env:USERPROFILE\.gemini\config\skills\codex-orchestrator\scripts\dispatch_codex.py" `
  --cwd "E:\目标工作区" `
  --model gpt-6.2-sol `
  --effort low `
  --sandbox read-only `
  --title "简明中文任务标题" `
  --prompt-file "$env:USERPROFILE\.gemini\antigravity\brain\<conversation-id>\scratch\codex_prompt.txt"
```

### 在同一会话续跑 / 返工命令示例
```powershell
python "$env:USERPROFILE\.gemini\config\skills\codex-orchestrator\scripts\dispatch_codex.py" `
  --thread-id "<上次返回的thread_id>" `
  --cwd "E:\目标工作区" `
  --model gpt-6.2-astra `
  --effort high `
  --sandbox workspace-write `
  --prompt-file "$env:USERPROFILE\.gemini\antigravity\brain\<conversation-id>\scratch\codex_followup.txt"
```

### 运行超时设置
- 使用 `run_command` 调用时：`gpt-6.2-sol` 常规任务建议设 `NotificationTimeoutSeconds: 180`；`gpt-6.2-astra` 复杂或含子代理的任务建议设 `NotificationTimeoutSeconds: 300`～`600`（脚本内 `--timeout` 同步对应，默认 `sol=180`、`astra=300`）。

### 看板同步（配合 `codex-tracker` 插件）
- 如果当前工具列表中可用 `codex_board`（来自 `codex-tracker` 插件），请在**派单前拆解完步骤时**、**拿到 `thread_id` 或推进关键节点时**、以及**任务完成或失败时**调用 `codex_board` 更新进度，写清你总结的步骤列表、当前走到哪一步、Codex 所在工作区（`cwd`）及对应的 Codex 会话标题/ID。

### 派单过渡播报也要极简
- 刚把任务丢给后台、让用户等待时，只需用 **1–2 句大白话**交代“在干嘛、大概等几分钟”（例如：“已交给 Codex 修评估阈值并续跑剩下 15 例，预计几分钟后出结果。”），**不要**列出长 UUID、脚本文件名、`--dry-run` 参数或一长串样本编号。

---

## Phase 5：结果验收与人话汇报

### 防带偏与去 GPT 化铁律（收口防火墙）
Codex（尤其是 Astra）天生倾向于极度防御性、列举小概率风险、写长篇大论与代码堆砌。收回结果时，必须由 Antigravity 过一遍防火墙再决策和开口：

1. **独立决策，拒绝被 Codex 的过度严谨带保守**
   - 把 Codex 的回复只当作**原始事实与执行证据**，先剥离其中的防御性铺垫、免责声明和“理论上不能 100% 保证”式话术。
   - **区分“真硬伤”与“洁癖担忧”**：
     - **真硬伤**（事实错误、不可逆破坏、确实跑不通、明显违背用户目标）→ 必须处理、追打返工或如实告诉用户。
     - **洁癖/防御型担忧**（极小概率边界、理论完美主义、常规可逆的小取舍、反复提醒“建议人工逐条复核”）→ **直接降噪过滤**，不要被它吓得优柔寡断，更不要原样转述给用户制造焦虑。
   - 只要符合用户大方向且代价可逆，由 Antigravity 果断拍板推进，不要因为 Codex 列了一堆“潜在风险/注意事项”就停下来向用户反复求确认。
2. **结论彻底“去 GPT 化”，短平快说人话**
   - **严禁代码词 / 反引号轰炸（正文只说业务人话）**：
     - 把代码表达式翻译成中文业务含义，**不要**在正文写 `field == ''`、`max(n, q) > 0.25 * limit`、`-1e-12 <= lo <= hi <= 1`、`context['short_90']` 这类代码条件。
     - 正文**禁止出现**：64 位 SHA-256 哈希、长 UUID、备份文件名、一长串样本编号（写成“6 个正常样本”即可）、成堆内部函数名/变量名。除非用户点名问代码细节，否则正文保持高可读中文，极少出现反引号。
   - **砍掉“自证清白”式括号长句**：
     - 禁止塞一堆括号交代“未改动原件 XXX、未覆写 YYY、备份为 ZZZ、远端无 AAA、保留双参数 BBB”。没动的东西不用汇报，常规防呆备份也不用报流水账；只有异常或超出预期的改动才提。
   - **禁用 GPT 冗余腔**：严禁照搬或轻改 Codex 的长篇大论、多层嵌套列表、长定语与官话套话（如“值得注意的是”“综上所述”“需要特别指出的是”）。
   - **正文只留 3 块，细节全部下沉**：
     1. **一句话总结果**：成了没、现在跑到哪了。
     2. **核心做了什么**：3–5 条极简中文要点，每条 1 句话，说清“调了啥、解决了什么问题”。
     3. **下一步 / 是否需要你介入** + 末尾 1 行极简元信息（模型 + 桌面版会话名）。所有哈希、样本清单、代码 diff 留给报告文件或 Codex 桌面版，不搬进聊天框。

#### 正反示例（Bad vs. Good）
- ❌ **反面（禁止）**：
  > 已完成 `eval_rules.py` 修复（备份 `eval_rules_backup.py`，远端 SHA-256 `a1b2c3d...`，未改动 `v2_draft.md`，保留双参数 `window(rows, log)`）：1. 规则 B 阈值 `1e-4` → `1.5e-4`（依据 6 例 `CASE-001~006`，偏差 `0.049%`）；2. `window()` 放宽为 `-1e-12 <= lo <= hi <= 1`……
- ✅ **正面（就要这样）**：
  > **规则校准改好了，55 例回归全过且无漏放，剩下 15 例已重新挂上 4 路并发续跑。**
  > - **放宽规则 B 上限**：按 6 个正常实测样本把阈值略微调宽，其他速度参数保持不动。
  > - **消除两类误拒**：忽略低噪区漂移误差和零值附近的浮点微小负偏差。
  > - **放开轻微异常豁免**：只要整体指标守恒且偏差低于 5%，不再卡死短时长限制，正常入库。
  >
  > 下一步等这 15 例跑完我再帮你汇总。<sub>（`gpt-6.2-astra` 主控 + `sol` 复核 · 桌面版会话：`批量数据校准与回归核验`）</sub>

### 验收动作
- 对照四要素检查执行轨迹（跑了哪些命令、改了哪些文件、是否调用了子代理）和最终答复；有硬伤直接用 `--thread-id` 追打返工，没硬伤就按上面防火墙提炼后直接回复用户。
