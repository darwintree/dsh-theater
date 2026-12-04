---
# This section is managed by the CLI. Do not edit manually.
id: "b4638c4d-8ce9-41d6-a43a-4499cbebfaf2"
title: "Explore cross-harness Theater via MCP and Antigravity Hooks"
status: "open"
priority: "medium"
labels: ["FEATURE REQUEST", "NEEDS-TRIAGE"]
created_at: "2026-12-04T09:18:00Z"
updated_at: "2026-12-04T09:44:00Z"
---
## Background & Motivation

在 [[20261204_open_build-meta-agent-director-prototype-with-zero-custom-theater-events|Meta-Agent Director DSH 原型]] 中，我们已经验证了极简的 `Director -> Sub-agent Characters` 机制（Character 侧 `think`/`speak`/`act`/`perceive`，Director 侧 `forward`/`deliver`/`inspect_character`，World 仲裁可见性，零自定义 Theater 事件）。

进一步抽象后会发现：如果把核心 Theater 原语封装为 **MCP Server**，并配合宿主 Harness 的 Subagent 编排与生命周期 Hook 适配，这套机制不仅能在 DSH 中运行，还能具备**跨 Harness 通用性**（如 Antigravity App / `agy` CLI、Claude Code、Codex 等），并且可以直接利用个人订阅（例如 Antigravity App 的 Google AI Pro / Ultra）快速开展真实模型的多角色涌现实验。

本 Issue 记录针对 **Antigravity App + MCP + Hooks** 方案的平台能力调研结果、核心设计取舍（尤其是 Character 唤醒时的消息传递与单拍终止），以及待在本地 Antigravity App 验证的最小闭环清单。

## Antigravity Platform Research Findings (Verified 2026-12)

### 1. 订阅兼容性与形态选择
- **Antigravity Python SDK (`google-antigravity`)**：支持自定义 Python Tool、子 Agent 独立 Tool、原始自定义系统提示词、MCP Server 与代码级 Hooks，但**不支持个人 Google One / AI Pro / Ultra 订阅**（需要 `GEMINI_API_KEY`、Vertex AI / GCP 或本地 LiteRT / OpenAI 兼容模型；参见 `google-antigravity/antigravity-sdk-python#20`）。
- **Antigravity App / IDE / `agy` CLI**：**支持个人订阅**，且原生提供声明式自定义 Subagent（`.agents/agents/<name>.md`）、MCP 配置（`.agents/mcp_config.json`）与生命周期 Hooks（`.agents/hooks.json`）。目标运行环境确定为本地 **Antigravity App**。

### 2. 自定义 Subagent（`.agents/agents/<name>.md`）
- **发现路径**：工作区 `.agents/agents/<name>.md`（或 `<name>/agent.md`）、全局 `~/.gemini/config/agents/`、插件包 `plugins/<plugin>/agents/`。
- **YAML Frontmatter 支持字段**：`name`、`description`、`tools`、`mcpServers`、`mainAgent`、`subagent`、`model`（`inherit` / `flash` / `pro`）、`commandExecutionPolicy`（`off` / `auto` / `eager` / `sandbox`）、`skills` / `plugins`。Markdown 正文即该 Agent 的系统提示词。
- **活跃内置 `tools` 白名单**：
  - 文件：`read_file`、`write_file`、`edit_file`（**注意**：不能写已退役的 `view_file` / `write_to_file` / `replace_file_content`；官方文档标注已知缺陷——配置未映射或拼错的工具名可能导致 subagent 挂起）。
  - 检索与执行：`search_web`、`run_command`、`manage_task`、`schedule`。
  - MCP：`call_mcp_tool`（默认懒加载；若 MCP Server 配置 `"eager": true` 则直接以 `mcp_<server>_<tool>` 暴露）、`list_resources`、`read_resource`。
  - 多 Agent 协作：`invoke_subagent`、`define_subagent`、`send_message`、`manage_subagents`。
  - 交互与媒体：`ask_question`、`generate_image`、`browser_*`。
- **Subagent 生命周期**：`Running` → `Idle`（保留上下文）→ 收到 `send_message` 自动重新唤醒并沿用原上下文 → `Killed`。

### 3. 生命周期 Hooks（`.agents/hooks.json`）与原子终止能力
- **支持事件**：`SessionStart`、`PreToolUse`、`PostToolUse`、`PreInvocation`、`PostInvocation`、`Stop`（均通过 stdin/stdout JSON 交互）。
- **通用入参**：`conversationId`、`transcriptPath`、`workspacePaths`、`artifactDirectoryPath`、`modelName`、`lastUserInput`、`hookEventName`、`cwd`。
- **回合终止（对齐 DSH `exec.concludeTurn()`）**：MCP 协议本身不具备结束宿主 Agent 回合的控制原语，但 Antigravity 的 `PreInvocation` 与 `PostInvocation` 均支持返回 `"terminationBehavior": "terminate"`（`Stop` 事件记录 `terminationReason: "TERMINAL_CUSTOM_HOOK"`；不附带 `errorMessage` 时不会主动标记错误）。

### 4. Remote Agent 云端沙箱限制与探针观察（已实测）
- 在云端 Remote Agent VM 中，依次将测试用 `hooks.json` 写入 `<repo>/.agents/hooks.json`、`/home/antigravity/.agents/hooks.json`、`~/.gemini/config/hooks.json` 并新建两轮探针 subagent，主会话与子会话均未触发任何 Hook。这与 Remote Agents 文档一致：云端 Remote Agent 会话目前不加载本地自定义 Hooks / MCP servers，Hook 闭环必须在本地 **Antigravity App** 中验证。
- 探针 subagent 回报了父 Agent 唤醒消息的真实格式：
  ```text
  [Message] timestamp=... sender=<parentConversationId> priority=MESSAGE_PRIORITY_HIGH content=<Prompt/Message>
  ```
  即 `invoke_subagent` / `send_message` 送达子 Agent 时天然带有一层 `<SYSTEM_MESSAGE>` 跨 Agent 通信包装。

## Key Design Focus: Character 唤醒时的消息传递

目标：保持 DSH 原型确立的两条核心约束——**Director 零拷贝 `forward(ref, to)`**（不手动复述）与 **Character 无感知**（不调用出戏的 `pull_inbox` 元工具），同时保证 Character 侧上下文语义干净。

### 方案 1（当前首选）：Character 侧 `PreInvocation` + `injectSteps`
- **机制**：Director 调 MCP `forward` / `deliver` 将待投递内容写入共享状态，再调 `send_message` 唤醒 Idle 的 Character；Character 每次调用模型前触发 `PreInvocation`，Hook 按 `conversationId` 消费该角色队列并按 `\n\n` 合并为单块，返回：
  ```json
  {
    "injectSteps": [{ "userMessage": "<merged pending deliveries>" }]
  }
  ```
- **优势**：`injectSteps` 中的 `userMessage` 直接落入对话轨迹的用户侧输入，避免了 `send_message` 自带的 `[Message] sender=...` 跨 Agent 元通信包装，语义更贴合“世界向角色输入感知”。
- **联动单拍终止**：`PostToolUse` 观测到角色调用了结束类 MCP 工具（`speak` / `act` / `perceive`）后记录标记，紧接着的下一次 `PreInvocation` 返回 `{"terminationBehavior": "terminate"}`，避免多余空转推理步。
- **注意点**：官方文档强调 `injectSteps` 会**永久留在历史中**，因此 Hook 必须消费后立即清空，防止同回合后续 `invocationNum`（例如 `think` 之后）重复注入；此外需在本地实测 `send_message` 唤醒占位消息与注入 `userMessage` 并存时的实际观感。

### 方案 2（备选兜底）：Director 侧 `PreToolUse` + `overwrite` 改写 `send_message` / `invoke_subagent`
- **机制**：在 Director（主 Agent）调用 `send_message`（或首次 `invoke_subagent`）前，由 `PreToolUse` Hook 从共享状态取出目标角色待投递队列，通过 `overwrite` 原地替换 `Message`（或 `Subagents[i].Prompt`）。
- **取舍**：优点是完全运行在主会话、不依赖 subagent 触发 Hook，且子 Agent 不会多出一条占位唤醒消息；缺点是消息会经过 `send_message` 的 `[Message] sender=...` 包装，且无法顺带在子 Agent 侧提供 `PreInvocation` 硬终止。仅在本地实测发现 `PreInvocation` 对 subagent 不生效时作为回退方案。

## Converged Architecture Decisions (MCP Kernel + Thin Harness Adapter)

### 1. 重开会话的状态重建：外部 Event Log + Hook 动态懒加载
- 核心范式仍延续 DSH 原型的 **Event Log + 幂等投影**，只是将事件流外部化到 MCP Server 管理的按剧场存储（如 `.theater/<theaterId>/events.jsonl` 或 SQLite）。
- MCP Server 内存不依赖常驻历史：首次收到某个 `theaterId` 的 MCP 或 Hook 请求时，从磁盘事件流按需懒加载并 fold 投影出花名册、turn 序号、全部 `ref` 与未消费 inbox。
- 会话恢复/分叉由 `SessionStart`（或首次 `PreInvocation`）向 MCP Server 同步宿主 `conversationId`；在支持 `source: "resume" | "fork" | "compact"` 的宿主（Claude Code / Codex）中可直接识别分叉。若用户在宿主 UI 中途 `/rewind`，可辅以水位线校验或显式 `rewind_to(ref)` 兜底。

### 2. 放弃运行时动态 Spawn：配置 Agent 预生成 + 逐角色 MCP 投影
- 不考虑运行中动态热改 `.agents/` 配置，由前置的“配置 Agent”按剧本提前生成每个角色的静态 Agent 文件与 MCP 投影配置。
- **直接消除三大隐患**：
  1. **零身份盲区**：每个角色连接专属投影端点（如 `/mcp?theater=<id>&role=character&actor=alice`），MCP Server 100% 确定调用者身份，无需模型传 `actorId`，也无需 `PreToolUse` 改写参数污染 tool result。
  2. **逐角色人设与工具裁剪**：每个角色拥有独立 `.md` System Prompt（Persona 稳锁系统提示词，不易被 compaction 稀释）与专属工具子集。
  3. **Antigravity 直接注册工具**：可利用 [Antigravity MCP](https://antigravity.google/docs/mcp/) 的 `enabledTools` 与 `tools.<name>.eager: true` 直接暴露 `mcp_<server>_<tool>`，省掉懒加载多读 schema 文件的额外步骤。

### 3. 按 Theater 配置状态存储 + 单进程 Streamable HTTP 传输
- 采用**本地单实例 Streamable HTTP MCP Server**，按 URL 参数路由不同 `theaterId` 与角色投影（Director 端点与各 Character 端点共享同一后端进程），每个 `theaterId` 对应独立的可配置持久化存储目录/文件，多场戏互不干扰。
- 相比 `stdio`：Hook 可直接走本地 HTTP 接口交互（避免多短命 Hook 进程与 MCP 进程抢文件锁），并彻底规避 `stdio` 在多 subagent 场景下的多进程内存分裂与进程泄漏风险。

## Cross-Harness Adapter Capability Matrix (Verified 2026-12)

MCP Server 内核本身跨宿主 100% 通用，各宿主只需一层薄 Adapter（Hook + 角色配置）。官方最新文档核对如下：

| 能力 | Antigravity App | Claude Code | OpenAI Codex | DSH (原生原型) |
| :--- | :--- | :--- | :--- | :--- |
| **逐角色 Agent 定义** | `.agents/agents/<char>.md` | `.claude/agents/<char>.md` | `.codex/agents/<char>.toml` | 代码注册 |
| **逐角色独立 MCP 投影** | **支持**（frontmatter `mcpServers` + `enabledTools` + `eager`） | **支持**（项目级 `.claude/agents/*.md` 的 `mcpServers`；plugin subagent 禁用此字段） | **不支持**（官方明确子 Agent 继承父会话 `mcp_servers`，TOML 无法覆盖；需靠 `PreToolUse` 按 `agent_type` 软拦截） | 原生独立工具集 |
| **持久 Subagent 唤醒** | **支持**（Idle 保留上下文，`send_message` 唤醒） | **支持**（`resume` subagent 保留完整历史 + `SendMessage`） | **支持**（多 Agent thread 持续路由指令） | 原生 Session 复用 |
| **唤醒时 Hook 注入上下文** | `PreInvocation` → `injectSteps: [{ userMessage }]`（*需本地实测 subagent 是否触发*） | `UserPromptSubmit` / `SubagentStart` → `hookSpecificOutput.additionalContext`（明确在 subagent 触发并带 `agent_id`/`agent_type`） | `UserPromptSubmit` / `SubagentStart` → `hookSpecificOutput.additionalContext`（`PreModelRequest` 仅诊断只读，不能注入） | 原生 `user` 消息 |
| **动作后硬终止回合（对齐 `concludeTurn`）** | `PreInvocation` / `PostInvocation` → `terminationBehavior: "terminate"`（*需本地实测回传形态*） | `PostToolUse` → `{"continue": false, "stopReason": "..."}`（支持在工具后直接停步） | **无硬截断**（`PostToolUse` 的 `continue: false` 语义是“替换原结果并继续模型”，`PreModelRequest` 不可阻断；需靠 Prompt 软约束） | 原生 `exec.concludeTurn()` |
| **Hook 形态** | 仅 `command` | `command` / **`http`** / **`mcp_tool`** | `command` / **`mcp_tool`** | 进程内调用 |
| **Resume / Fork 感知** | `SessionStart`（无 source 字段） | `SessionStart`（带 `startup`/`resume`/`compact`/`fork`） | `SessionStart`（带 `startup`/`resume`/`compact`/`fork`） | 原生 JSONL 投影 |

## Remaining Open Risks

1. **Antigravity App 本地实测未决点**：`.agents/hooks.json` 的 `PreInvocation` / `PostToolUse` 在 subagent 会话内是否触发，以及 `terminationBehavior: "terminate"` 触发后父 Agent 收到的是正常 Idle 回报还是异常状态。
2. **角色偶发纯文本脱轨**：若角色某拍未调用 `speak` MCP 工具而直接输出纯文本，MCP 日志中不会生成对应 `ref`；串行架构下可由 Director 收到最终文本后按 *The Bitter Lesson* 原则直接通过 `deliver` 消化或提醒。
3. **审批摩擦**：本地 Antigravity App 需提前放行 Theater MCP Server 的工具权限，避免 subagent 每次行动冒泡弹窗审批打断多轮涌现。

## Verification Checklist (Local Antigravity App)

- [ ] 搭建最小本地验证套件（单进程 Streamable HTTP 极简 MCP Server + 按 theater 隔离存储 + 探针 Hook 脚本 + `.agents/hooks.json` + 预配置 `.agents/agents/` 角色）
- [ ] 验证本地 Antigravity App 中，`.agents/hooks.json` 的 `PreInvocation` / `PostToolUse` / `Stop` 在 **subagent 会话内**是否正常触发且携带子 Agent 自身的 `conversationId`
- [ ] 验证 `PreInvocation` 返回 `injectSteps: [{ "userMessage": "..." }]` 后，子 Agent 模型稳定可见，且消费清空后同回合后续 invocation 不重复注入
- [ ] 验证 Idle 子 Agent 被 `send_message` 再次唤醒时，`PreInvocation` 再次触发并注入新一轮消息，同时评估占位唤醒消息对沉浸感的影响
- [ ] 验证 `PostToolUse` 命中结束类 MCP 工具后，下一次 `PreInvocation` 返回 `{"terminationBehavior": "terminate"}`（不带 `errorMessage`）时，子 Agent 是否干净回到 Idle 并正常向父 Agent 回报（而非报 Error）
- [ ] 闭环验证通过后，决定是否独立沉淀通用 Theater MCP Server 与多宿主（Antigravity App / Claude Code）Adapter 模板

## Related Issues

- [[20261124_open_redesign-theater-around-meta-agent-director-and-sub-agent-characters]]
- [[20261204_open_build-meta-agent-director-prototype-with-zero-custom-theater-events]]

## Progress Log

- 2026-12-04: 完成 Antigravity App / SDK / `.agents/agents/*.md` / `.agents/hooks.json` 文档调研；在 Remote Agent VM 实测确认云端沙箱不加载本地 Hooks，并记录了 `send_message` 的 `<SYSTEM_MESSAGE>` 包装格式；收敛以 `PreInvocation`（`injectSteps` + `terminationBehavior: "terminate"`）为主方案，待在本地 Antigravity App 实测闭环。
- 2026-12-04: 进一步收敛架构细节（外部 Event Log + Hook 动态懒加载、配置 Agent 预生成 + 逐角色 MCP 投影、按 theater 隔离存储的单进程 Streamable HTTP MCP Server），并补充 Antigravity App / Claude Code / OpenAI Codex / DSH 四宿主 Adapter 能力核对矩阵与剩余风险清单。
