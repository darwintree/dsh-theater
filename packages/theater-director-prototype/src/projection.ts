import type { ModelSelection } from '@deepseek-ai/dsh-agent'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import {
  ACT,
  DEFAULT_CHARACTER_TOOL_NAMES,
  PERCEIVE,
  SPEAK,
  isCharacterToolName,
  type CharacterToolName,
} from './character-tools.js'

export const SPAWN_CHARACTER = 'spawn_character'
export const INVOKE_CHARACTER = 'invoke_character'
export const FORWARD = 'forward'
export const DELIVER = 'deliver'
export const INSPECT_CHARACTER = 'inspect_character'

export const CHARACTER_ID_PATTERN = /^[a-zA-Z0-9_-]+$/
const ENTRY_REF_PATTERN = /^([a-zA-Z0-9_-]+):t([1-9]\d*):([1-9]\d*)$/

export type DeliveryKind = 'world' | 'perception' | 'warning'

export interface SpawnedCharacterSpec {
  readonly id: string
  readonly systemPrompt: string
  readonly tools: readonly CharacterToolName[]
  readonly model?: ModelSelection
}

export type CharacterOutputEntry =
  | {
      readonly kind: 'text'
      readonly ref: string
      readonly text: string
    }
  | {
      readonly kind: 'tool'
      readonly ref: string
      readonly name: string
      readonly rawArguments: string
      readonly arguments?: Readonly<Record<string, unknown>>
      readonly result?: {
        readonly content: readonly ContentBlock[]
        readonly isError: boolean
      }
    }

export interface CharacterTurnView {
  readonly turnNumber: number
  readonly inputs: readonly string[]
  readonly entries: readonly CharacterOutputEntry[]
}

export interface ParsedEntryRef {
  readonly characterId: string
  readonly turnNumber: number
  readonly entryIndex: number
}

export interface SettledDirectorToolCall {
  readonly callId: string
  readonly name: string
  readonly rawArguments: string
  readonly arguments?: Readonly<Record<string, unknown>>
  readonly succeeded: boolean
  readonly resultSeq: number
}

export type PendingDeliveryItem =
  | {
      readonly kind: 'forward'
      readonly ref: string
    }
  | {
      readonly kind: 'deliver'
      readonly content: string
      readonly deliveryKind: DeliveryKind
    }

function parseJsonObject(raw: string): Readonly<Record<string, unknown>> | undefined {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
    return parsed as Record<string, unknown>
  } catch {
    return undefined
  }
}

function contentBlocksToText(blocks: readonly ContentBlock[]): string {
  return blocks
    .filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
    .map(block => block.text)
    .join('\n')
}

export function isValidModelSelection(value: unknown): value is ModelSelection {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const candidate = value as Record<string, unknown>
  return typeof candidate.provider === 'string' && candidate.provider.trim() !== ''
    && typeof candidate.model === 'string' && candidate.model.trim() !== ''
}

export function parseDeliveryKind(value: unknown): DeliveryKind {
  return value === 'perception' || value === 'warning' || value === 'world' ? value : 'world'
}

/** Deduplicate and filter known Character tool names in declaration order. */
export function dedupeCharacterTools(raw: readonly unknown[]): readonly CharacterToolName[] {
  const seen = new Set<CharacterToolName>()
  const resolved: CharacterToolName[] = []
  for (const item of raw) {
    if (typeof item !== 'string' || !isCharacterToolName(item) || seen.has(item)) continue
    seen.add(item)
    resolved.push(item)
  }
  return resolved
}

/** Parse a deterministic entry reference such as `alice:t1:2`. */
export function parseEntryRef(ref: string): ParsedEntryRef | undefined {
  const match = ENTRY_REF_PATTERN.exec(ref)
  if (match === null) return undefined
  return {
    characterId: match[1]!,
    turnNumber: Number(match[2]),
    entryIndex: Number(match[3]),
  }
}

interface ObservedToolCall {
  readonly callId: string
  readonly name: string
  readonly rawArguments: string
  readonly arguments?: Readonly<Record<string, unknown>>
}

interface ObservedToolResult {
  readonly call: ObservedToolCall
  readonly content: readonly ContentBlock[]
  readonly isError: boolean
  readonly seq: number
}

/**
 * Walk a sequence of Session events matching each open `tool-call` / `tool/call`
 * with its `tool/result`. Evicting a call on settlement prevents providers that
 * reuse per-request IDs (such as `call_0`) across steps or turns from colliding.
 */
function walkToolEvents(
  events: readonly SessionEvent[],
  handlers: {
    readonly onUserText?: (text: string) => void
    readonly onAssistantText?: (text: string) => void
    readonly onToolCall?: (call: ObservedToolCall) => void
    readonly onToolResult?: (result: ObservedToolResult) => void
  },
): void {
  const openCalls = new Map<string, ObservedToolCall>()

  const registerOpenCall = (callId: string, name: string, rawArguments: string): void => {
    if (openCalls.has(callId)) return
    const parsed = parseJsonObject(rawArguments)
    const call: ObservedToolCall = parsed === undefined
      ? { callId, name, rawArguments }
      : { callId, name, rawArguments, arguments: parsed }
    openCalls.set(callId, call)
    handlers.onToolCall?.(call)
  }

  for (const event of events) {
    if (event.type === 'user/message') {
      const text = contentBlocksToText(event.data.content)
      if (text !== '') handlers.onUserText?.(text)
      continue
    }
    if (event.type === 'assistant/message') {
      for (const block of event.data.message.content) {
        if (block.type === 'text') {
          if (block.text.trim() !== '') handlers.onAssistantText?.(block.text)
        } else if (block.type === 'tool-call') {
          registerOpenCall(String(block.id), block.name, block.arguments)
        }
        // Intentionally ignore `reasoning` (native CoT).
      }
      continue
    }
    if (event.type === 'tool/call') {
      registerOpenCall(String(event.data.callId), event.data.name, event.data.arguments)
      continue
    }
    if (event.type === 'tool/result') {
      const callId = String(event.data.message.source.callId)
      const call = openCalls.get(callId)
      if (call === undefined) continue
      openCalls.delete(callId)
      handlers.onToolResult?.({
        call,
        content: [...event.data.message.content],
        isError: event.data.message.isError === true || event.data.error !== undefined,
        seq: event.seq,
      })
    }
  }
}

/**
 * Extract chronological 1-indexed Turns from a Character Session.
 * Excludes native reasoning/CoT blocks and execution-only boundary events;
 * assigns deterministic `characterId:tN:M` refs to every output entry.
 */
export function extractCharacterTurns(
  characterId: string,
  events: readonly SessionEvent[],
): readonly CharacterTurnView[] {
  const slices: SessionEvent[][] = []
  let current: SessionEvent[] | undefined
  for (const event of events) {
    if (event.type === 'turn/start') {
      current = [event]
      slices.push(current)
      continue
    }
    if (current !== undefined) {
      current.push(event)
    }
  }

  return slices.map((slice, index) => {
    const turnNumber = index + 1
    const inputs: string[] = []
    interface MutableToolEntry {
      readonly kind: 'tool'
      readonly ref: string
      readonly name: string
      readonly rawArguments: string
      readonly arguments?: Readonly<Record<string, unknown>>
      result?: {
        readonly content: readonly ContentBlock[]
        readonly isError: boolean
      }
    }
    const entries: Array<Extract<CharacterOutputEntry, { kind: 'text' }> | MutableToolEntry> = []
    const entryByCall = new Map<ObservedToolCall, MutableToolEntry>()
    const nextRef = (): string => `${characterId}:t${turnNumber}:${entries.length + 1}`

    walkToolEvents(slice, {
      onUserText: text => inputs.push(text),
      onAssistantText: text => entries.push({ kind: 'text', ref: nextRef(), text }),
      onToolCall: (call) => {
        const entry: MutableToolEntry = call.arguments === undefined
          ? { kind: 'tool', ref: nextRef(), name: call.name, rawArguments: call.rawArguments }
          : {
              kind: 'tool',
              ref: nextRef(),
              name: call.name,
              rawArguments: call.rawArguments,
              arguments: call.arguments,
            }
        entryByCall.set(call, entry)
        entries.push(entry)
      },
      onToolResult: ({ call, content, isError }) => {
        const entry = entryByCall.get(call)
        if (entry !== undefined) {
          entry.result = { content, isError }
        }
      },
    })

    return { turnNumber, inputs, entries }
  })
}

/** Resolve one deterministic `characterId:tN:M` ref from a Character Session's events. */
export function findCharacterEntry(
  characterId: string,
  events: readonly SessionEvent[],
  ref: string,
): CharacterOutputEntry | undefined {
  const parsed = parseEntryRef(ref)
  if (parsed === undefined || parsed.characterId !== characterId) return undefined
  const turns = extractCharacterTurns(characterId, events)
  const turn = turns[parsed.turnNumber - 1]
  return turn?.entries[parsed.entryIndex - 1]
}

/** Render one Character atomic turn for the Director with deterministic entry refs. */
export function renderTurnOutputForDirector(
  characterId: string,
  turn: CharacterTurnView,
): string {
  const header = `[${characterId} 本拍产出 (t${turn.turnNumber})]`
  if (turn.entries.length === 0) {
    return `${header}\n(无可见文本或工具调用)`
  }
  const lines = [header]
  for (const entry of turn.entries) {
    if (entry.kind === 'text') {
      lines.push(`- (${entry.ref}) text:\n  ${entry.text.replaceAll('\n', '\n  ')}`)
      continue
    }
    const argsText = entry.arguments === undefined ? entry.rawArguments : JSON.stringify(entry.arguments)
    lines.push(`- (${entry.ref}) tool: ${entry.name}\n  args: ${argsText}`)
    if (entry.result !== undefined) {
      const renderedResult = contentBlocksToText(entry.result.content)
      if (entry.result.isError || renderedResult !== '') {
        const prefix = entry.result.isError ? 'error' : 'result'
        lines.push(`  ${prefix}: ${renderedResult || '(empty)'}`)
      }
    }
  }
  return lines.join('\n')
}

/** Render a forwarded Character output entry for recipient Characters. */
export function renderForwardedEntry(characterId: string, entry: CharacterOutputEntry): string {
  if (entry.kind === 'text') {
    return `[${characterId}] ${entry.text}`
  }
  if (entry.name === SPEAK && typeof entry.arguments?.content === 'string') {
    const target = typeof entry.arguments.target === 'string' && entry.arguments.target.trim() !== ''
      ? entry.arguments.target.trim()
      : undefined
    return target === undefined
      ? `[${characterId} 说] ${entry.arguments.content}`
      : `[${characterId} 对 ${target} 说] ${entry.arguments.content}`
  }
  if (entry.name === ACT && typeof entry.arguments?.content === 'string') {
    return `[${characterId} 行动] ${entry.arguments.content}`
  }
  if (entry.name === PERCEIVE && typeof entry.arguments?.content === 'string') {
    return `[${characterId} 探查] ${entry.arguments.content}`
  }
  const argsText = entry.arguments === undefined ? entry.rawArguments : JSON.stringify(entry.arguments)
  return `[${characterId} (${entry.name})] ${argsText}`
}

/** Format a direct `deliver` payload for recipient Characters. */
export function renderDeliveredMessage(content: string, kind: DeliveryKind): string {
  switch (kind) {
    case 'warning':
      return `[警告] ${content}`
    case 'perception':
      return `[感知/回忆] ${content}`
    case 'world':
      return content
  }
}

/** Render a Character's persona and recent turn history for `inspect_character`. */
export function renderCharacterInspection(
  spec: SpawnedCharacterSpec,
  events: readonly SessionEvent[],
  limit = 10,
): string {
  const turns = extractCharacterTurns(spec.id, events)
  const effectiveLimit = Math.max(1, Math.floor(limit))
  const recent = turns.slice(-effectiveLimit)
  const sections: string[] = [
    `[角色档案: ${spec.id}]`,
    `工具: ${spec.tools.join(', ') || '(无)'}`,
    `设定:\n${spec.systemPrompt}`,
  ]
  if (recent.length === 0) {
    sections.push('[历史记录]\n(尚未行动)')
    return sections.join('\n\n')
  }
  const historyLines = [`[近期历史 (共 ${turns.length} 拍，展示最近 ${recent.length} 拍)]`]
  for (const turn of recent) {
    historyLines.push(`--- t${turn.turnNumber} ---`)
    if (turn.inputs.length > 0) {
      historyLines.push('收到可见信息:')
      for (const input of turn.inputs) {
        historyLines.push(`  ${input.replaceAll('\n', '\n  ')}`)
      }
    }
    historyLines.push(renderTurnOutputForDirector(spec.id, turn))
  }
  sections.push(historyLines.join('\n'))
  return sections.join('\n\n')
}

/**
 * Extract all settled Director tool calls in settlement (`tool/result`) order.
 * Any currently executing call has not yet emitted a `tool/result`, so it is
 * excluded automatically without relying on `callId` uniqueness across turns.
 */
export function extractSettledDirectorToolCalls(
  events: readonly SessionEvent[],
): readonly SettledDirectorToolCall[] {
  const settled: SettledDirectorToolCall[] = []
  walkToolEvents(events, {
    onToolResult: ({ call, isError, seq }) => {
      settled.push({
        callId: call.callId,
        name: call.name,
        rawArguments: call.rawArguments,
        ...call.arguments === undefined ? {} : { arguments: call.arguments },
        succeeded: !isError,
        resultSeq: seq,
      })
    },
  })
  return settled
}

/**
 * Reconstruct the active Character roster purely from settled successful
 * `spawn_character` tool calls in the Director Session (zero custom events).
 */
export function reconstructRoster(
  directorEvents: readonly SessionEvent[],
): ReadonlyMap<string, SpawnedCharacterSpec> {
  const roster = new Map<string, SpawnedCharacterSpec>()
  for (const call of extractSettledDirectorToolCalls(directorEvents)) {
    if (!call.succeeded || call.name !== SPAWN_CHARACTER || call.arguments === undefined) continue
    const id = call.arguments.id
    const systemPrompt = call.arguments.systemPrompt
    if (typeof id !== 'string' || typeof systemPrompt !== 'string') continue
    const rawTools = call.arguments.tools
    const tools = Array.isArray(rawTools)
      ? dedupeCharacterTools(rawTools)
      : DEFAULT_CHARACTER_TOOL_NAMES
    const model = isValidModelSelection(call.arguments.model) ? call.arguments.model : undefined
    roster.set(id, {
      id,
      systemPrompt,
      tools,
      ...model === undefined ? {} : { model },
    })
  }
  return roster
}

/**
 * Collect chronological settled `forward` and `deliver` items targeting
 * `characterId` since the previous settled successful `invoke_character(characterId)`.
 */
export function collectPendingDeliveries(
  directorEvents: readonly SessionEvent[],
  characterId: string,
): readonly PendingDeliveryItem[] {
  const settled = extractSettledDirectorToolCalls(directorEvents)
  let previousInvokeIndex = -1
  for (let index = settled.length - 1; index >= 0; index -= 1) {
    const call = settled[index]!
    if (!call.succeeded) continue
    if (call.name === INVOKE_CHARACTER && call.arguments?.characterId === characterId) {
      previousInvokeIndex = index
      break
    }
  }

  const items: PendingDeliveryItem[] = []
  for (const call of settled.slice(previousInvokeIndex + 1)) {
    if (!call.succeeded || call.arguments === undefined) continue
    const recipients = call.arguments.to
    if (!Array.isArray(recipients) || !recipients.includes(characterId)) continue
    if (call.name === FORWARD && typeof call.arguments.ref === 'string') {
      items.push({ kind: 'forward', ref: call.arguments.ref })
    } else if (call.name === DELIVER && typeof call.arguments.content === 'string') {
      items.push({
        kind: 'deliver',
        content: call.arguments.content,
        deliveryKind: parseDeliveryKind(call.arguments.kind),
      })
    }
  }
  return items
}
