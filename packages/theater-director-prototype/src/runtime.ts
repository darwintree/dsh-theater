import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentHandle } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import * as AgentInstructions from '@deepseek-ai/dsh-agent-instructions'
import { createUserMessage, type ContentBlock } from '@deepseek-ai/dsh-llm'
import { SessionId, type Session, type SessionEvent } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-title'
import { PERSONA_PREFIX_SECTION } from '@deepseek-ai/dsh-system-prompt'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import {
  DEFAULT_CHARACTER_TOOL_NAMES,
  createCharacterTool,
  isCharacterToolName,
  type CharacterToolName,
} from './character-tools.js'
import {
  CHARACTER_ID_PATTERN,
  collectPendingDeliveries,
  dedupeCharacterTools,
  extractCharacterTurns,
  findCharacterEntry,
  isValidModelSelection,
  parseEntryRef,
  reconstructRoster,
  renderCharacterInspection,
  renderDeliveredMessage,
  renderForwardedEntry,
  renderTurnOutputForDirector,
  type CharacterOutputEntry,
  type SpawnedCharacterSpec,
} from './projection.js'

/** Derive the deterministic Character Session ID owned by one Director Session. */
export function characterSessionId(directorSessionId: SessionId, characterId: string): SessionId {
  return SessionId(`${directorSessionId}/characters/${characterId}`)
}

function ensureSessionTitle(session: Session, title: string): void {
  if (session.snapshotEvents().some(event => event.type === 'session/title')) return
  session.append('session/title', {
    title,
    messageSeqs: [],
    source: { kind: 'user' },
  })
}

function validateCharacterId(value: string): string {
  if (!CHARACTER_ID_PATTERN.test(value)) {
    throw new Error(
      `Invalid character id ${JSON.stringify(value)}: must match ${CHARACTER_ID_PATTERN.source}`,
    )
  }
  return value
}

function normalizeCharacterTools(tools?: readonly string[]): readonly CharacterToolName[] {
  if (tools === undefined) return DEFAULT_CHARACTER_TOOL_NAMES
  for (const name of tools) {
    if (!isCharacterToolName(name)) {
      throw new Error(
        `Unknown character tool ${JSON.stringify(name)}; available tools: ${DEFAULT_CHARACTER_TOOL_NAMES.join(', ')}`,
      )
    }
  }
  return dedupeCharacterTools(tools)
}

export interface InvokeCharacterOutcome {
  readonly characterId: string
  readonly turnNumber: number
  readonly deliveredCount: number
  readonly entries: readonly CharacterOutputEntry[]
  readonly rendered: string
}

/**
 * Per-Director live runtime cache.
 * Holds only ephemeral `AgentHandle` instances and a serial invocation lock;
 * all durable state (roster, pending deliveries, Character outputs) lives purely
 * in native DSH Director and Character Sessions with zero custom events.
 */
export class DirectorRuntime {
  private readonly handles = new Map<string, AgentHandle>()
  private invokingCharacterId: string | undefined

  constructor(
    private readonly rootCtx: Context,
    private readonly director: Agent,
  ) {
    director.ctx.effect(() => async () => {
      const owned = [...this.handles.values()]
      this.handles.clear()
      await Promise.allSettled(owned.map(handle => handle.dispose()))
    }, `director-prototype.cleanup(${director.session.id})`)
  }

  /** Create and persist a new independent Character Session. */
  async spawnCharacter(input: {
    readonly id: string
    readonly systemPrompt: string
    readonly tools?: readonly string[]
    readonly model?: { readonly provider: string; readonly model: string }
  }): Promise<{ readonly id: string; readonly sessionId: SessionId; readonly tools: readonly CharacterToolName[] }> {
    const id = validateCharacterId(input.id)
    if (input.systemPrompt.trim() === '') {
      throw new Error('systemPrompt must be non-empty')
    }
    if (input.model !== undefined && !isValidModelSelection(input.model)) {
      throw new Error('model.provider and model.model must be non-empty strings')
    }
    const roster = reconstructRoster(this.director.session.snapshotEvents())
    if (roster.has(id) || this.handles.has(id)) {
      throw new Error(`Character ${JSON.stringify(id)} already exists`)
    }
    const tools = normalizeCharacterTools(input.tools)
    const spec: SpawnedCharacterSpec = {
      id,
      systemPrompt: input.systemPrompt,
      tools,
      ...input.model === undefined ? {} : { model: input.model },
    }
    const sessionId = characterSessionId(this.director.session.id, id)
    const cwd = this.director.session.header.cwd
    const handle = await this.rootCtx.agents.create({
      sessionId,
      meta: {
        ...cwd === undefined ? {} : { cwd },
        origin: 'subagent',
      },
      agentOptions: spec.model ?? this.rootCtx.agentDefaultModel.currentSelection(),
      setup: agentCtx => this.setupCharacter(spec, agentCtx),
    })
    ensureSessionTitle(handle.agent.session, id)
    await this.rootCtx.sessions.flush(handle.agent.session)
    this.handles.set(id, handle)
    return { id, sessionId, tools }
  }

  /** Validate recipients and source entry reference for `forward`. */
  async validateForward(ref: string, to: readonly string[]): Promise<{
    readonly sourceCharacterId: string
    readonly ref: string
    readonly recipients: readonly string[]
  }> {
    const recipients = this.validateRecipients(to)
    const resolved = await this.resolveEntry(ref)
    return {
      sourceCharacterId: resolved.characterId,
      ref,
      recipients,
    }
  }

  /** Validate recipients and content for `deliver`. */
  validateDeliver(to: readonly string[], content: string): {
    readonly recipients: readonly string[]
  } {
    const recipients = this.validateRecipients(to)
    if (content.trim() === '') {
      throw new Error('deliver content must be non-empty')
    }
    return { recipients }
  }

  /**
   * Run one serial atomic Turn for `characterId`.
   * Delivers all chronological `forward`/`deliver` items targeting `characterId`
   * since its previous successful `invoke_character`, then returns the newly
   * produced entries with deterministic refs.
   */
  async invokeCharacter(
    characterId: string,
    signal: ToolRunContext['signal'],
  ): Promise<InvokeCharacterOutcome> {
    if (this.invokingCharacterId !== undefined) {
      throw new Error(
        `Cannot invoke ${JSON.stringify(characterId)} while ${JSON.stringify(this.invokingCharacterId)} is still active (serial execution only)`,
      )
    }
    this.invokingCharacterId = characterId
    try {
      const character = await this.ensureCharacter(characterId)
      if (character.status !== 'idle') {
        throw new Error(`Character ${JSON.stringify(characterId)} is not idle`)
      }

      const pending = collectPendingDeliveries(
        this.director.session.snapshotEvents(),
        characterId,
      )
      const parts: string[] = []
      for (const item of pending) {
        if (item.kind === 'deliver') {
          parts.push(renderDeliveredMessage(item.content, item.deliveryKind))
          continue
        }
        const resolved = await this.resolveEntry(item.ref)
        parts.push(renderForwardedEntry(resolved.characterId, resolved.entry))
      }
      const blocks: ContentBlock[] = [{
        type: 'text',
        text: parts.length > 0 ? parts.join('\n\n') : '现在轮到你行动。',
      }]

      const beforeSeq = character.session.seq
      const onAbort = (): void => {
        character.cancel({ kind: 'parent' })
      }
      if (signal.aborted) {
        onAbort()
        throw new Error(`Invocation of ${JSON.stringify(characterId)} was aborted`)
      }
      signal.addEventListener('abort', onAbort, { once: true })
      try {
        character.followup(createUserMessage({
          content: blocks,
          source: { kind: 'user' },
        }))
        await character.whenIdle()
      } finally {
        signal.removeEventListener('abort', onAbort)
      }

      await this.rootCtx.sessions.flush(character.session)

      const newEvents = character.session.snapshotEvents().slice(beforeSeq)
      const turnEnd = [...newEvents].reverse()
        .find((event): event is SessionEvent<'turn/end'> => event.type === 'turn/end')
      if (turnEnd === undefined) {
        throw new Error(`Character ${JSON.stringify(characterId)} produced no settled turn`)
      }
      if (turnEnd.data.reason.kind === 'error') {
        throw new Error(turnEnd.data.reason.error.message)
      }
      if (turnEnd.data.reason.kind === 'aborted') {
        throw new Error(`Character ${JSON.stringify(characterId)} turn was aborted`)
      }

      const turns = extractCharacterTurns(characterId, character.session.snapshotEvents())
      const latestTurn = turns.at(-1)
      if (latestTurn === undefined) {
        throw new Error(`Character ${JSON.stringify(characterId)} has no extracted turn`)
      }
      return {
        characterId,
        turnNumber: latestTurn.turnNumber,
        deliveredCount: pending.length,
        entries: latestTurn.entries,
        rendered: renderTurnOutputForDirector(characterId, latestTurn),
      }
    } finally {
      this.invokingCharacterId = undefined
    }
  }

  /** Read-only Pull view of a Character's persona and recent turns (excluding CoT). */
  async inspectCharacter(characterId: string, limit?: number): Promise<string> {
    const spec = this.requireSpec(characterId)
    const character = await this.ensureCharacter(characterId)
    return renderCharacterInspection(spec, character.session.snapshotEvents(), limit)
  }

  private async resolveEntry(ref: string): Promise<{
    readonly characterId: string
    readonly entry: CharacterOutputEntry
  }> {
    const parsed = parseEntryRef(ref)
    if (parsed === undefined) {
      throw new Error(`Invalid entry ref ${JSON.stringify(ref)}; expected format "<characterId>:t<turn>:<index>"`)
    }
    const sourceAgent = await this.ensureCharacter(parsed.characterId)
    const entry = findCharacterEntry(parsed.characterId, sourceAgent.session.snapshotEvents(), ref)
    if (entry === undefined) {
      throw new Error(`Entry ref ${JSON.stringify(ref)} was not found in character ${JSON.stringify(parsed.characterId)}`)
    }
    return { characterId: parsed.characterId, entry }
  }

  private requireSpec(characterId: string): SpawnedCharacterSpec {
    const roster = reconstructRoster(this.director.session.snapshotEvents())
    const spec = roster.get(characterId)
    if (spec === undefined) {
      const known = [...roster.keys()].join(', ') || '(none)'
      throw new Error(`Unknown character ${JSON.stringify(characterId)}; spawned characters: ${known}`)
    }
    return spec
  }

  private validateRecipients(to: readonly string[]): readonly string[] {
    if (!Array.isArray(to) || to.length === 0) {
      throw new Error('to must be a non-empty array of character IDs')
    }
    const roster = reconstructRoster(this.director.session.snapshotEvents())
    const deduped: string[] = []
    const seen = new Set<string>()
    for (const id of to) {
      if (typeof id !== 'string' || !roster.has(id)) {
        const known = [...roster.keys()].join(', ') || '(none)'
        throw new Error(`Unknown recipient ${JSON.stringify(id)}; spawned characters: ${known}`)
      }
      if (seen.has(id)) continue
      seen.add(id)
      deduped.push(id)
    }
    return deduped
  }

  private async ensureCharacter(characterId: string): Promise<Agent> {
    const existing = this.handles.get(characterId)
    if (existing !== undefined) return existing.agent

    const spec = this.requireSpec(characterId)
    const sessionId = characterSessionId(this.director.session.id, characterId)
    const alreadyLive = this.rootCtx.agents.get(sessionId)
    if (alreadyLive !== undefined) return alreadyLive

    const handle = await this.rootCtx.agents.resume({
      resumeSessionId: sessionId,
      agentOptions: spec.model ?? this.rootCtx.agentDefaultModel.currentSelection(),
      setup: agentCtx => this.setupCharacter(spec, agentCtx),
    })
    ensureSessionTitle(handle.agent.session, characterId)
    this.handles.set(characterId, handle)
    return handle.agent
  }

  private setupCharacter(spec: SpawnedCharacterSpec, agentCtx: Context): void {
    const instructionsModule = AgentInstructions as {
      suppressAgentInstructions?: (ctx: Context) => void
    }
    if (typeof instructionsModule.suppressAgentInstructions === 'function') {
      instructionsModule.suppressAgentInstructions(agentCtx)
    } else {
      agentCtx.on('agent/pre-step', async ({ agent }, next) => {
        const decision = await next()
        for (const message of agent.inbox.nextStep) {
          if (message.source.kind === 'agent-instructions') agent.inbox.remove(message.id)
        }
        if (decision.kind === 'reject') return decision
        const filtered = decision.messages.filter(message => message.source.kind !== 'agent-instructions')
        return filtered.length === decision.messages.length ? decision : { ...decision, messages: filtered }
      }, { prepend: true })
    }
    agentCtx.systemPrompt.suppressRuntimeContext()
    agentCtx.systemPrompt.section({
      name: PERSONA_PREFIX_SECTION,
      order: agentCtx.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_PREFIX'),
      text: spec.systemPrompt,
      complete: true,
    })
    agentCtx.tools.restrict({ allow: [] })
    for (const toolName of spec.tools) {
      agentCtx.tools.register(createCharacterTool(toolName))
    }
  }
}

const runtimesBySession = new WeakMap<Session, DirectorRuntime>()

/** Resolve or lazily construct the per-Director runtime bound to `director.session`. */
export function getDirectorRuntime(ctx: Context, director: Agent): DirectorRuntime {
  let runtime = runtimesBySession.get(director.session)
  if (runtime === undefined) {
    runtime = new DirectorRuntime(ctx.root, director)
    runtimesBySession.set(director.session, runtime)
  }
  return runtime
}
