---
# This section is managed by the CLI. Do not edit manually.
id: "50d90344-0723-4d0f-8d63-dc403b8329f1"
title: "Build Meta-Agent Director prototype with zero custom Theater events"
status: "open"
priority: "high"
labels: ["FEATURE REQUEST", "NEEDS-TRIAGE"]
created_at: "2026-12-04T07:33:00Z"
updated_at: "2026-12-04T08:03:00Z"
---
## Background & Goal

关联架构路线：[[20261124_open_redesign-theater-around-meta-agent-director-and-sub-agent-characters|Redesign Theater around Meta-Agent Director and Sub-agent Characters]]

为验证 **Meta-Agent (Director) → Sub-agent (Characters)** 新建模在真实多 Agent 交互与涌现场景下的表达力和稳定性，先搭建一个**独立、极简、零自定义 Theater Session 事件**的可运行原型，不破坏仓库现有的 `packages/stage`、`packages/theater`、`packages/theater-role-play` 与 `packages/theater-gomoku`。

## Non-Goals (Prototype Scope)

- 不引入独立的 `Performance Session`、`Theater Main Loop` 或自定义 `theater/*` Session 事件。
- 暂不实现跨 Sub-agent 联立 `Fork`。
- 不实现多角色并发执行（仅串行）。
- 不引入“确定性快路径 + LLM Director”混合路由。
- 不耦合 `@darwintree/dsh-stage`（保持 Stage-free 独立运行，未来与 Stage 正交叠加）。

## Design Specification

### 1. Runtime Topology
- **Director**：一个标准 DSH Agent Session（挂载本原型插件提供的 5 个 Director 工具），直接在原生 DSH Agent Loop 中运行；人类随时可直接与 Director 对话、引导或暂停。
- **Characters**：每个角色对应一个独立的 DSH Agent Session（Session ID 按确定性规则如 `${directorSessionId}:char:${characterId}` 派生），隔离各自记忆、人设与领域工具。
- **零自定义事件与冷恢复**：
  - 角色花名册与配置直接从 Director Session 中成功的 `spawn_character` Tool Call 重建（冷恢复时按需 `agents.resume` 对应 Character Session）；
  - 待送达消息不预先写入闲置 Character Session，而是在调用 `invoke_character(characterId)` 时，扫描 Director Session 中**自上次 `invoke_character(characterId)` 以来**所有指向该角色的成功 `forward` / `deliver` 调用，按时间顺序拼接为该角色的本次输入 Instruction。

### 2. Director Tools (5 Orthogonal Primitives)

1. **`spawn_character({ id, systemPrompt, tools?, model? })`**
   - 创建并注册一个独立 Character Session（挂载对应领域工具集与人设）；拒绝重复 `id`。
2. **`invoke_character({ characterId })`**
   - 收集自上次调用 `characterId` 以来所有指向它的 `forward` / `deliver` 内容拼成 Instruction，串行推进该角色运行 1 个原子 Turn（角色调用需仲裁 Tool 时经 `exec.concludeTurn()` 立即闭合）。
   - 提取该角色本拍产生的增量内容（公开文本 + 全部工具调用与结果；**默认不含原生 CoT/reasoning**），为每条条目赋予确定性短引用 ID（如 `alice:t1:1`、`alice:t1:2`），以清晰可读的文本返回给 Director。
3. **`forward({ ref, to })`**
   - **零复读原样放行**：Director 仲裁可见受众 `to: string[]`（不要求覆盖全员），通过 `ref` 引用某角色产出条目；校验 `ref` 与 `to` 中角色均有效；真正送达时从源 Character Session 原文解析渲染。
4. **`deliver({ to, content, kind? })`**
   - 定向向一个或多个角色投递差异化视角感知、世界旁白、探索结果，或对不合理行动 / “文本 + Tool 混用”发出警告（`kind: 'world' | 'perception' | 'warning'` 等轻量标注）。
5. **`inspect_character({ characterId, limit? })`**
   - 只读 Pull 原语，查看指定角色的人设与近期历史上下文（含其已收到的可见消息、输出与工具调用记录）。

### 3. Character Tools (Prototype Domain Set)

角色对“消息投递”和“Director”概念不可见，仅调用领域工具：
- **`think({ thought })`**：确定性本地工具，返回 `null`，**不** `concludeTurn()`。
- **`speak({ target?, content })`**：需 World 仲裁，直接调用 `exec.concludeTurn()` 闭合当前拍。
- **`act({ content })`**：需 World 仲裁，直接调用 `exec.concludeTurn()` 闭合当前拍。
- **`perceive({ content })`**：需 World 仲裁，直接调用 `exec.concludeTurn()` 闭合当前拍（Director 通过 `deliver` 回传感知结果后再 `invoke_character` 即可连续行动）。

### 4. Package Placement

- 作为独立实验包放置在 workspace 下（如 `packages/theater-director-prototype` 或 `example/director-prototype`，保持现有包与测试零回归），并适配仓库的 TypeScript project references 与 `tests/built-exports.spec.ts` 规范。

## Verification Checklist

- [x] **基础多视角仲裁（A 对 B 说话，C 旁听，D 潜伏）**：Alice 调 `think` + `speak` → Director 用 `forward` 原样放行给 `[bob, carol]`、用 `deliver` 给 `dave` 发送模糊偷听视角 → 验证 B/C/D 下次 `invoke_character` 各自仅收到对应内容，且无关角色未收到多余内容
- [x] **中途探查与连贯行动（无 Nested Turn）**：Alice 调 `perceive` 闭合拍 → Director `deliver` 私有线索 → 再次 `invoke_character(alice)` 后 Alice 基于线索继续行动
- [x] **非固化产出与柔性监督（The Bitter Lesson）**：
  - 角色越界或“文本 + Tool 混用”时，Director 收到完整增量并发出 `deliver(..., kind: 'warning')` 警告而非引擎抛错熔断；
  - 角色忘了调任何 Tool 直接输出纯文本结束 Turn 时，`invoke_character` 正常返回该文本增量及 `ref`，Director 可正常 `forward` 或提醒
- [x] **按需观测（Pull）**：`inspect_character` 能读取指定角色人设与近期上下文（且不含 CoT 噪声）
- [x] **冷恢复（Zero Custom Events）**：关闭并重新 `agents.resume` Director Session 后，无需任何自定义 `theater/*` 事件，仍能重建角色会话、正确解析历史 `ref` 并继续推进演出
- [x] **可运行示例与全仓检查**：提供可接真实 LLM 运行的示例入口/preset（`director-prototype`），且 `pnpm run check` 全量通过

## Progress Log

- 2026-12-04: 完成独立原型 Issue 整理，待确认范围与细节后开始搭建原型。
- 2026-12-04: 完成独立实验包 `packages/theater-director-prototype`（`@darwintree/dsh-theater-director-prototype`）与 `director-prototype` DSH preset，完成 Standards + Spec 双轴 Code Review，并修复了跨步复用 `callId`、冷恢复重复 `tools` 去重、空白 `model` 校验、`inspect_character` 渲染窗口 CoT 断言与 `pnpm-lock.yaml` 增量同步；全仓 `pnpm run check`（13 个测试文件 / 72 个测试）全部通过。
