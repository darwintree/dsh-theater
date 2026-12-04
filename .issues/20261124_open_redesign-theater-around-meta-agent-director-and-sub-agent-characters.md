---
# This section is managed by the CLI. Do not edit manually.
id: "90785f95-efb0-4f84-9714-4250eff71514"
title: "Redesign Theater around Meta-Agent Director and Sub-agent Characters"
status: "open"
priority: "high"
labels: ["FEATURE REQUEST", "NEEDS-TRIAGE"]
created_at: "2026-11-24T10:31:00Z"
updated_at: "2026-12-04T09:19:00Z"
---
## Problem

当前 Theater 的多角色编排结构（尤其是 `packages/theater-role-play`）存在明显的结构性脆弱性：编排层用确定性代码固化了交互流程和严格的 Tool 协议约束（如强制全员覆盖 `voice_over` + 必须调用 `recommend_next_character` / `end_performance` 收尾、同步栈 `Nested Character Turn`、三轮 repair loop 熔断），而 LLM Agent 的实际产出是非固化的。一旦 Agent 脱离预想产出，就必须不断打补丁修复。

## Positioning & First Principle

- **核心定位**：面向多 Agent 交互与涌现实验的通用底层。
- **第一性原则（The Bitter Lesson）**：提供极简、正交、高表达力的底层原语，信任并尊重模型能力，相信不可思议的事情会涌现出来；用高表达力架构和智能主控消化模糊状态，而非持续叠加流程校验与防呆补丁。

## Confirmed Architecture Decisions

### 1. 与 `Stage` 严格正交
- `@darwintree/dsh-stage` 保持纯粹，只承担可选的确定性领域环境状态机（物理规则、棋盘、位置、资源等），对多 Agent 交互、Director 与消息投递一无所知。
- 不引入 Synthetic Stage；Stage-free 场景继续不依赖 `@darwintree/dsh-stage`；需要确定性世界状态时，直接将 `Stage` 挂载在 Director 的 DSH Agent Session 上（DSH 原生支持）。

### 2. 回归原生 `Meta-Agent (Director) -> Sub-agent (Characters)` 模式
- **彻底取消独立的 `Performance Session`、外层 `Theater Main Loop` 以及自定义 Theater Session 事件**：
  - Director 本身就是一个标准的 DSH Agent Session（负责处理模糊状态、仲裁可见性与调度推进）；
  - 恢复、持久化、人类随时对话与打断，直接由 DSH 框架原生承接；
  - 彻底移除 `Nested Character Turn`、全员覆盖强制 `voice_over`、3 轮 repair loop 熔断，以及中间方案曾讨论过的 `PendingIntent` 工单状态机与 `theater/intent-*` / `theater/segment-*` / `theater/message-delivered` 自定义事件。
- **不做“确定性快路径 + LLM Director”双大脑混合路由**：避免重新产生竞争控制面与补丁；纯确定性场景（如纯五子棋）可继续使用确定性代码驱动。
- **单域全量过目，仅支持串行执行**：当前先做单场景、单 Director 全量过目与串行单角色推进；不硬编码全局单例 `'dm'`，不强制全员覆盖矩阵，为未来多域/小镇扩展留出自然边界。

### 3. 角色表达意图，World（Director）仲裁可见性
- **角色对“消息投递”和“Director”概念不可见**：角色只调用领域 Tool（例如 `think`、`speak`、`act`、`perceive`），不计算受众、不生成投递草稿。
- **“谁能看到/听到什么”由 World（Director）仲裁**：例如 A 对 B 说话，旁边的 C 与潜伏在暗处的 D 都能听到，且 D 可能只听清片断——最终受众和差异化感知完全由 Director 结合世界上下文决定。
- **确定性 vs 需仲裁 Tool 分界**：
  - 代码可直接判定的确定性 Tool（如 `think`、确定性 `Stage` 操作）：本地同步执行完成，不结束当前 Turn；
  - 需 World 仲裁的动作 Tool（如 `speak`、`act`、`perceive`）：直接调用 DSH 的 `exec.concludeTurn()` 闭合当前原子拍，将控制权交还给顶层 Director（避免死锁、避免多余空转推理步，也无需挂起 JS 栈帧）。
- **零复读原样放行 + 改写/警告分离**：
  - Director 通过 `forward` 引用角色原文并指定受众名单实现“零复读原样放行”；
  - 通过 `deliver` 定向发送差异化视角、世界旁白、感知结果或警告（如对越界或“文本 + Tool 混用”发出提醒）；
  - 投递只记录在 Director Session 的 Tool Call 中，**不立即写入闲置的 Character Session**，直到目标角色下次被 `invoke_character` 时按序拼成输入送达。

### 4. 上下文同步机制（Push + Pull）
- **Push（返回增量）**：`invoke_character` 结束时，将角色本拍的增量产出（公开文本 + 全部工具调用与结果对 Director 透明，附带短引用 ID；模型原生 CoT/reasoning 默认不推）作为 `tool/result` 直接返回给 Director。
- **Pull（按需观测）**：向 Director 提供只读观测原语 `inspect_character`，按需翻查任意角色的人设与近期完整历史。

### 5. 阶段性取舍（原型优先）
- **跨 Sub-agent 联立 `Fork` 暂缓**：调整建模后优先跑通原型验证体验，待核心范式跑顺后再按需补齐多 Session 水位线与联立 Fork。
- **角色会话管理通过工具完成**：由 Director 通过工具动态创建/注册角色（确定性派生 Character Session ID，或从 Director Session 工具调用历史重建），不引入复杂的配置快照事件。

## Next Steps

- [ ] 实现最小原型验证新建模：见 [[20261204_open_build-meta-agent-director-prototype-with-zero-custom-theater-events|Meta-Agent Director 最小原型]]
- [ ] 探索基于 MCP + Hooks 的跨 Harness（本地 Antigravity App 等）通用落地：见 [[20261204_open_explore-cross-harness-theater-via-mcp-and-antigravity-hooks|MCP + Antigravity Hooks 跨 Harness 探索]]
- [ ] 原型跑通并评估体验后，规划旧 `packages/theater` / `packages/theater-role-play` 迁移与 ADR（ADR-0003 / 0004 / 0007 等）演进

## Progress Log

- 2026-11-24: 初步确认多 Agent 涌现底层定位、The Bitter Lesson 原则、与 Stage 正交边界、`concludeTurn()` 原子拍与 Push/Pull 上下文同步。
- 2026-12-04: 通过删除测试与“World 仲裁可见性”校正，彻底删除 `PendingIntent`、独立 `Performance Session` 与自定义 Theater 事件，收敛为原生 `Meta-Agent (Director) -> Sub-agent (Characters)` 极简模型，并拆出独立原型实现 Issue [[20261204_open_build-meta-agent-director-prototype-with-zero-custom-theater-events]]。
- 2026-12-04: 补充跨 Harness 通用化调研（MCP + Antigravity App Hooks），拆出独立跟踪 Issue [[20261204_open_explore-cross-harness-theater-via-mcp-and-antigravity-hooks]]。
