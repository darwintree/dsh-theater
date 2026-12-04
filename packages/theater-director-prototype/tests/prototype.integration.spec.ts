import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { createUserMessage, type GenerateOptions } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { MockLlmAdapter, type MockResponse } from '@darwintree/dsh-llm-mock'
import { afterEach, describe, expect, it } from 'vitest'
import { createDshTestContext, extractSystemPrompt, REPO_ROOT } from '../../../tests/harness.ts'
import { characterSessionId } from '../src/runtime.ts'

const PRESET_PATCH = join(
  REPO_ROOT,
  'packages/theater-director-prototype/presets/director-prototype.patch.yml',
)

let contexts: Context[] = []
let tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function userTexts(options: GenerateOptions): string[] {
  return options.messages
    .filter(message => message.role === 'user')
    .map(message => message.content
      .filter(block => block.type === 'text')
      .map(block => block.text)
      .join('\n'))
}

function toolResultTexts(options: GenerateOptions): string[] {
  return options.messages
    .filter(message => message.role === 'tool')
    .map(message => message.content
      .filter(block => block.type === 'text')
      .map(block => block.text)
      .join('\n'))
}

const DIRECTOR_PROMPT_MARKER = '你是这场多角色交互与涌现实验的主控 Director'

function createRoutedMock(
  routes: Readonly<Record<string, readonly MockResponse[]>>,
  recorder?: (role: string, options: GenerateOptions) => void,
): MockLlmAdapter {
  const counters = new Map<string, number>()
  return new MockLlmAdapter((options) => {
    const system = extractSystemPrompt(options) ?? ''
    const role = Object.keys(routes).find((key) =>
      key === 'director'
        ? system.includes(DIRECTOR_PROMPT_MARKER)
        : system.includes(`[ROLE:${key}]`),
    )
    if (role === undefined) {
      throw new Error(`No mock route matched system prompt: ${system.slice(0, 120)}`)
    }
    recorder?.(role, options)
    const script = routes[role]!
    const index = counters.get(role) ?? 0
    counters.set(role, index + 1)
    const response = script[index]
    if (response === undefined) {
      throw new Error(`Mock script exhausted for role ${role} at step ${index}`)
    }
    return response
  })
}

async function mountDirectorPresetAgent(
  ctx: Context,
  sessionId: SessionId,
  cwd: string,
) {
  return await ctx.agents.create({
    sessionId,
    meta: { cwd, agentPreset: 'director-prototype' },
    agentOptions: ctx.agentDefaultModel.currentSelection(),
    setup: async (agentCtx) => {
      await ctx.agentPresets.mount(agentCtx, 'director-prototype')
    },
  })
}

async function resumeDirectorPresetAgent(
  ctx: Context,
  sessionId: SessionId,
) {
  return await ctx.agents.resume({
    resumeSessionId: sessionId,
    agentOptions: ctx.agentDefaultModel.currentSelection(),
    setup: async (agentCtx) => {
      await ctx.agentPresets.mount(agentCtx, 'director-prototype')
    },
  })
}

afterEach(async () => {
  for (const ctx of contexts.reverse()) {
    await ctx.fiber.dispose()
  }
  contexts = []
  for (const dir of tempDirs) {
    await rm(dir, { recursive: true, force: true })
  }
  tempDirs = []
})

describe('Meta-Agent Director prototype (zero custom Theater events)', () => {
  it('arbitrates multi-party visibility via forward & deliver, excludes native CoT, and writes zero theater/* events', async () => {
    const cwd = await makeTempDir('director-proto-cwd-')
    const ctx = await createDshTestContext({
      mountTheater: false,
      mountStage: false,
      presets: {
        default: 'director-prototype',
        patchFiles: [PRESET_PATCH],
      },
    })
    contexts.push(ctx)

    const seenInputs = new Map<string, string[][]>()
    const directorToolResults: string[][] = []

    ctx.llm.registerAdapter(['mock'], createRoutedMock({
      director: [
        {
          content: [
            {
              type: 'tool-call',
              id: 'd1',
              name: 'spawn_character',
              arguments: JSON.stringify({ id: 'alice', systemPrompt: '[ROLE:alice] 你是 Alice。' }),
            },
            {
              type: 'tool-call',
              id: 'd2',
              name: 'spawn_character',
              arguments: JSON.stringify({ id: 'bob', systemPrompt: '[ROLE:bob] 你是 Bob。' }),
            },
            {
              type: 'tool-call',
              id: 'd3',
              name: 'spawn_character',
              arguments: JSON.stringify({ id: 'carol', systemPrompt: '[ROLE:carol] 你是 Carol。' }),
            },
            {
              type: 'tool-call',
              id: 'd4',
              name: 'spawn_character',
              arguments: JSON.stringify({ id: 'dave', systemPrompt: '[ROLE:dave] 你是潜伏的 Dave。' }),
            },
            {
              type: 'tool-call',
              id: 'd5',
              name: 'spawn_character',
              arguments: JSON.stringify({ id: 'eve', systemPrompt: '[ROLE:eve] 你是在广场的 Eve。' }),
            },
          ],
        },
        {
          content: [
            {
              type: 'tool-call',
              id: 'd6',
              name: 'deliver',
              arguments: JSON.stringify({
                to: ['alice', 'bob', 'carol'],
                content: '酒馆昏暗，你们围坐在木桌旁。',
              }),
            },
            {
              type: 'tool-call',
              id: 'd7',
              name: 'invoke_character',
              arguments: JSON.stringify({ characterId: 'alice' }),
            },
          ],
        },
        {
          // Single-step serial composition: forward to Bob & Carol, differentiated deliver to Dave, then invoke Bob.
          content: [
            {
              type: 'tool-call',
              id: 'd8',
              name: 'forward',
              arguments: JSON.stringify({ ref: 'alice:t1:2', to: ['bob', 'carol'] }),
            },
            {
              type: 'tool-call',
              id: 'd9',
              name: 'deliver',
              arguments: JSON.stringify({
                to: ['dave'],
                content: '你潜伏在暗处，隐约听见 Alice 提到了“藏宝图”。',
              }),
            },
            {
              type: 'tool-call',
              id: 'd10',
              name: 'invoke_character',
              arguments: JSON.stringify({ characterId: 'bob' }),
            },
          ],
        },
        {
          content: [
            {
              type: 'tool-call',
              id: 'd11',
              name: 'invoke_character',
              arguments: JSON.stringify({ characterId: 'carol' }),
            },
            {
              type: 'tool-call',
              id: 'd12',
              name: 'invoke_character',
              arguments: JSON.stringify({ characterId: 'dave' }),
            },
            {
              type: 'tool-call',
              id: 'd13',
              name: 'invoke_character',
              arguments: JSON.stringify({ characterId: 'eve' }),
            },
          ],
        },
        {
          content: [{ type: 'text', text: '第一幕完成，等待实验者指示。' }],
        },
      ],
      alice: [
        {
          content: [
            { type: 'reasoning', text: 'NATIVE_COT_SHOULD_NOT_BE_PUSHED' },
            {
              type: 'tool-call',
              id: 'a1',
              name: 'think',
              arguments: JSON.stringify({ thought: '我得悄悄告诉 Bob 藏宝图的事。' }),
            },
          ],
        },
        {
          content: [
            {
              type: 'tool-call',
              id: 'a2',
              name: 'speak',
              arguments: JSON.stringify({ target: 'bob', content: '我有藏宝图，今晚午夜见。' }),
            },
          ],
        },
      ],
      bob: [
        {
          content: [
            {
              type: 'tool-call',
              id: 'b1',
              name: 'speak',
              arguments: JSON.stringify({ target: 'alice', content: '收到，别让人听见。' }),
            },
          ],
        },
      ],
      carol: [
        {
          content: [
            {
              type: 'tool-call',
              id: 'c1',
              name: 'act',
              arguments: JSON.stringify({ content: '假装低头喝酒，实则记住了“午夜”。' }),
            },
          ],
        },
      ],
      dave: [
        {
          content: [
            {
              type: 'tool-call',
              id: 'dv1',
              name: 'act',
              arguments: JSON.stringify({ content: '在暗处微微眯起眼。' }),
            },
          ],
        },
      ],
      eve: [
        {
          content: [
            {
              type: 'tool-call',
              id: 'e1',
              name: 'act',
              arguments: JSON.stringify({ content: '在广场上独自散步。' }),
            },
          ],
        },
      ],
    }, (role, options) => {
      const list = seenInputs.get(role) ?? []
      list.push(userTexts(options))
      seenInputs.set(role, list)
      if (role === 'director') {
        directorToolResults.push(toolResultTexts(options))
      }
    }))

    const directorId = SessionId('proto-tavern-1')
    const directorHandle = await mountDirectorPresetAgent(ctx, directorId, cwd)
    directorHandle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: '开始酒馆多视角测试。' }],
      source: { kind: 'user' },
    }))
    await directorHandle.agent.whenIdle()

    // Director saw Alice's think + speak with refs, and NEVER saw Alice's native reasoning CoT.
    const allDirectorToolResults = directorToolResults.flat().join('\n')
    expect(allDirectorToolResults).toContain('(alice:t1:1) tool: think')
    expect(allDirectorToolResults).toContain('(alice:t1:2) tool: speak')
    expect(allDirectorToolResults).not.toContain('NATIVE_COT_SHOULD_NOT_BE_PUSHED')

    // Bob and Carol both heard Alice's forwarded speech (and did NOT see Alice's private think).
    const bobFirstInput = seenInputs.get('bob')![0]!.join('\n')
    expect(bobFirstInput).toContain('酒馆昏暗，你们围坐在木桌旁。')
    expect(bobFirstInput).toContain('[alice 对 bob 说] 我有藏宝图，今晚午夜见。')
    expect(bobFirstInput).not.toContain('我得悄悄告诉 Bob')

    const carolFirstInput = seenInputs.get('carol')![0]!.join('\n')
    expect(carolFirstInput).toContain('[alice 对 bob 说] 我有藏宝图，今晚午夜见。')
    expect(carolFirstInput).not.toContain('我得悄悄告诉 Bob')

    // Dave received only the eavesdropped version; Eve received neither tavern scene nor secret.
    const daveFirstInput = seenInputs.get('dave')![0]!.join('\n')
    expect(daveFirstInput).toBe('你潜伏在暗处，隐约听见 Alice 提到了“藏宝图”。')

    const eveFirstInput = seenInputs.get('eve')![0]!.join('\n')
    expect(eveFirstInput).toBe('现在轮到你行动。')
    expect(eveFirstInput).not.toContain('藏宝图')

    // Zero custom theater/* events in Director or any Character Session.
    const allSessions = [
      directorHandle.agent.session,
      ...['alice', 'bob', 'carol', 'dave', 'eve'].map(id => ctx.sessions.get(characterSessionId(directorId, id))!),
    ]
    for (const session of allSessions) {
      const customEvents = session.snapshotEvents().filter(event => event.type.startsWith('theater/'))
      expect(customEvents).toEqual([])
    }
  })

  it('supports multi-beat perceive exploration, flexible warnings for mixed text+tool, raw-text fallback, and pull inspection', async () => {
    const cwd = await makeTempDir('director-proto-bitter-')
    const ctx = await createDshTestContext({
      mountTheater: false,
      mountStage: false,
      presets: {
        default: 'director-prototype',
        patchFiles: [PRESET_PATCH],
      },
    })
    contexts.push(ctx)

    const seenInputs = new Map<string, string[][]>()
    const directorToolResults: string[][] = []

    ctx.llm.registerAdapter(['mock'], createRoutedMock({
      director: [
        {
          content: [
            {
              type: 'tool-call',
              id: 'd1',
              name: 'spawn_character',
              arguments: JSON.stringify({ id: 'alice', systemPrompt: '[ROLE:alice] 谨慎的侦探。' }),
            },
            {
              type: 'tool-call',
              id: 'd2',
              name: 'spawn_character',
              arguments: JSON.stringify({ id: 'bob', systemPrompt: '[ROLE:bob] 沉默的同伴。' }),
            },
            {
              type: 'tool-call',
              id: 'd3',
              name: 'invoke_character',
              arguments: JSON.stringify({ characterId: 'alice' }),
            },
          ],
        },
        {
          // Alice called perceive -> deliver private perception result -> invoke Alice again (no nested turn!).
          content: [
            {
              type: 'tool-call',
              id: 'd4',
              name: 'deliver',
              arguments: JSON.stringify({
                to: ['alice'],
                content: '门外传来轻缓的金属摩擦声。',
                kind: 'perception',
              }),
            },
            {
              type: 'tool-call',
              id: 'd5',
              name: 'invoke_character',
              arguments: JSON.stringify({ characterId: 'alice' }),
            },
          ],
        },
        {
          // Alice mixed raw text + overreaching act tool -> Director warns Alice instead of crashing.
          content: [
            {
              type: 'tool-call',
              id: 'd6',
              name: 'deliver',
              arguments: JSON.stringify({
                to: ['alice'],
                content: '请勿同时混用纯文本与工具，且不要替他人决定结果。',
                kind: 'warning',
              }),
            },
            {
              type: 'tool-call',
              id: 'd7',
              name: 'invoke_character',
              arguments: JSON.stringify({ characterId: 'alice' }),
            },
          ],
        },
        {
          // Invoke Bob who forgets to call any tool and outputs raw text -> Director forwards raw text ref directly.
          content: [
            {
              type: 'tool-call',
              id: 'd8',
              name: 'invoke_character',
              arguments: JSON.stringify({ characterId: 'bob' }),
            },
          ],
        },
        {
          content: [
            {
              type: 'tool-call',
              id: 'd9',
              name: 'forward',
              arguments: JSON.stringify({ ref: 'bob:t1:1', to: ['alice'] }),
            },
            {
              type: 'tool-call',
              id: 'd10',
              name: 'invoke_character',
              arguments: JSON.stringify({ characterId: 'alice' }),
            },
            {
              type: 'tool-call',
              id: 'd11',
              name: 'inspect_character',
              arguments: JSON.stringify({ characterId: 'alice', limit: 2 }),
            },
          ],
        },
        {
          content: [{ type: 'text', text: '测试完成。' }],
        },
      ],
      alice: [
        // Turn 1: perceive
        {
          content: [
            { type: 'reasoning', text: 'HIDDEN_ALICE_COT_1' },
            {
              type: 'tool-call',
              id: 'a1',
              name: 'perceive',
              arguments: JSON.stringify({ content: '仔细听门外动静' }),
            },
          ],
        },
        // Turn 2: mixed plain text + tool call (non-fixed output!)
        {
          content: [
            { type: 'text', text: '我一脚踹开门瞬间制服了门外所有人。' },
            {
              type: 'tool-call',
              id: 'a2',
              name: 'act',
              arguments: JSON.stringify({ content: '我抢走了黑衣人的匕首' }),
            },
          ],
        },
        // Turn 3: corrected after warning
        {
          content: [
            {
              type: 'tool-call',
              id: 'a3',
              name: 'act',
              arguments: JSON.stringify({ content: '我握紧短剑，轻声示意 Bob 靠近门边。' }),
            },
          ],
        },
        // Turn 4: receives forwarded raw text from Bob (with CoT inside limit: 2 inspect window)
        {
          content: [
            { type: 'reasoning', text: 'HIDDEN_ALICE_COT_TURN_4' },
            {
              type: 'tool-call',
              id: 'a4',
              name: 'act',
              arguments: JSON.stringify({ content: '我点了点头。' }),
            },
          ],
        },
      ],
      bob: [
        // Turn 1: forgets to call any tool, emits plain text directly!
        {
          content: [{ type: 'text', text: '好吧，我听你的，马上过来。' }],
        },
      ],
    }, (role, options) => {
      const list = seenInputs.get(role) ?? []
      list.push(userTexts(options))
      seenInputs.set(role, list)
      if (role === 'director') {
        directorToolResults.push(toolResultTexts(options))
      }
    }))

    const directorHandle = await mountDirectorPresetAgent(ctx, SessionId('proto-bitter-1'), cwd)
    directorHandle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: '开始韧性测试。' }],
      source: { kind: 'user' },
    }))
    await directorHandle.agent.whenIdle()

    // Alice turn 2 saw private perception result; Bob never did.
    const aliceInputs = seenInputs.get('alice')!
    expect(aliceInputs[1]!.at(-1)).toBe('[感知/回忆] 门外传来轻缓的金属摩擦声。')
    expect(seenInputs.get('bob')![0]!.join('\n')).not.toContain('金属摩擦声')

    // Alice turn 3 saw warning after mixing text + tool.
    expect(aliceInputs[2]!.at(-1)).toBe('[警告] 请勿同时混用纯文本与工具，且不要替他人决定结果。')

    // Alice turn 4 saw Bob's forwarded plain-text turn!
    expect(aliceInputs[3]!.at(-1)).toBe('[bob] 好吧，我听你的，马上过来。')

    // Director saw both mixed entries on Alice turn 2 AND inspect_character returned last 2 turns without CoT.
    const latestResults = directorToolResults.at(-1)!.join('\n')
    expect(latestResults).toContain('(alice:t2:1) text:')
    expect(latestResults).toContain('(alice:t2:2) tool: act')
    expect(latestResults).toContain('(bob:t1:1) text:')
    expect(latestResults).toContain('[角色档案: alice]')
    expect(latestResults).toContain('[近期历史 (共 4 拍，展示最近 2 拍)]')
    expect(latestResults).toContain('我点了点头。')
    expect(latestResults).not.toContain('HIDDEN_ALICE_COT_1')
    expect(latestResults).not.toContain('HIDDEN_ALICE_COT_TURN_4')
  })

  it('cold-resumes Director and Character Sessions from JSONL persistence with zero custom events and resolves historical forward refs', async () => {
    const cwd = await makeTempDir('director-proto-resume-cwd-')
    const persistenceRoot = await makeTempDir('director-proto-resume-store-')
    const directorId = SessionId('proto-resume-1')

    // Phase 1: spawn alice & bob, invoke alice, forward alice:t1:1 to bob, then pause before invoking bob.
    {
      const ctx1 = await createDshTestContext({
        persistenceRoot,
        mountTheater: false,
        mountStage: false,
        presets: {
          default: 'director-prototype',
          patchFiles: [PRESET_PATCH],
        },
      })
      contexts.push(ctx1)

      ctx1.llm.registerAdapter(['mock'], createRoutedMock({
        director: [
          {
            content: [
              {
                type: 'tool-call',
                id: 'r1',
                name: 'spawn_character',
                arguments: JSON.stringify({ id: 'alice', systemPrompt: '[ROLE:alice] 情报员 Alice。' }),
              },
              {
                type: 'tool-call',
                id: 'r2',
                name: 'spawn_character',
                arguments: JSON.stringify({
                  id: 'bob',
                  systemPrompt: '[ROLE:bob] 接头人 Bob。',
                  tools: ['think', 'think', 'speak'],
                }),
              },
              {
                type: 'tool-call',
                id: 'r3',
                name: 'invoke_character',
                arguments: JSON.stringify({ characterId: 'alice' }),
              },
            ],
          },
          {
            content: [
              {
                type: 'tool-call',
                id: 'r4',
                name: 'forward',
                arguments: JSON.stringify({ ref: 'alice:t1:1', to: ['bob'] }),
              },
            ],
          },
          {
            content: [{ type: 'text', text: '已转发给 Bob，暂先暂停。' }],
          },
        ],
        alice: [
          {
            content: [
              {
                type: 'tool-call',
                id: 'ra1',
                name: 'speak',
                arguments: JSON.stringify({ content: '秘密暗号是北极星。' }),
              },
            ],
          },
        ],
      }))

      const handle1 = await mountDirectorPresetAgent(ctx1, directorId, cwd)
      handle1.agent.followup(createUserMessage({
        content: [{ type: 'text', text: '第一阶段启动。' }],
        source: { kind: 'user' },
      }))
      await handle1.agent.whenIdle()
      await ctx1.sessions.flush(handle1.agent.session)

      // Full process teardown.
      await ctx1.fiber.dispose()
      contexts.pop()
    }

    // Phase 2: fresh Context, cold-resume Director Session, then invoke Bob (which must resume Bob & Alice and resolve alice:t1:1).
    const seenBobInputs: string[][] = []
    const ctx2 = await createDshTestContext({
      persistenceRoot,
      mountTheater: false,
      mountStage: false,
      presets: {
        default: 'director-prototype',
        patchFiles: [PRESET_PATCH],
      },
    })
    contexts.push(ctx2)

    ctx2.llm.registerAdapter(['mock'], createRoutedMock({
      director: [
        {
          content: [
            {
              type: 'tool-call',
              id: 'r5',
              name: 'invoke_character',
              arguments: JSON.stringify({ characterId: 'bob' }),
            },
          ],
        },
        {
          content: [{ type: 'text', text: 'Bob 已完成接头。' }],
        },
      ],
      bob: [
        {
          content: [
            {
              type: 'tool-call',
              id: 'rb1',
              name: 'speak',
              arguments: JSON.stringify({ target: 'alice', content: '北极星确认，交易开始。' }),
            },
          ],
        },
      ],
    }, (role, options) => {
      if (role === 'bob') seenBobInputs.push(userTexts(options))
    }))

    const handle2 = await resumeDirectorPresetAgent(ctx2, directorId)
    handle2.agent.followup(createUserMessage({
      content: [{ type: 'text', text: '继续，让 Bob 行动。' }],
      source: { kind: 'user' },
    }))
    await handle2.agent.whenIdle()

    expect(seenBobInputs).toHaveLength(1)
    expect(seenBobInputs[0]!.at(-1)).toBe('[alice 说] 秘密暗号是北极星。')
  })

  it('returns clear recoverable tool errors on invalid spawn, unknown recipient, or bad ref without halting Director', async () => {
    const cwd = await makeTempDir('director-proto-errors-')
    const ctx = await createDshTestContext({
      mountTheater: false,
      mountStage: false,
      presets: {
        default: 'director-prototype',
        patchFiles: [PRESET_PATCH],
      },
    })
    contexts.push(ctx)

    const directorToolResults: string[][] = []
    ctx.llm.registerAdapter(['mock'], createRoutedMock({
      director: [
        {
          content: [
            {
              type: 'tool-call',
              id: 'e1',
              name: 'spawn_character',
              arguments: JSON.stringify({ id: 'alice', systemPrompt: '[ROLE:alice] Alice.' }),
            },
            {
              type: 'tool-call',
              id: 'e2',
              name: 'spawn_character',
              arguments: JSON.stringify({ id: 'alice', systemPrompt: '[ROLE:alice] Duplicate.' }),
            },
            {
              type: 'tool-call',
              id: 'e3',
              name: 'deliver',
              arguments: JSON.stringify({ to: ['ghost'], content: 'hello' }),
            },
            {
              type: 'tool-call',
              id: 'e4',
              name: 'forward',
              arguments: JSON.stringify({ ref: 'alice:t9:1', to: ['alice'] }),
            },
            {
              type: 'tool-call',
              id: 'e5',
              name: 'spawn_character',
              arguments: JSON.stringify({
                id: 'blankModel',
                systemPrompt: '[ROLE:blankModel] Blank model.',
                model: { provider: '   ', model: 'scripted' },
              }),
            },
          ],
        },
        {
          content: [{ type: 'text', text: '收到所有错误反馈，Director 正常运行。' }],
        },
      ],
    }, (role, options) => {
      if (role === 'director') directorToolResults.push(toolResultTexts(options))
    }))

    const handle = await mountDirectorPresetAgent(ctx, SessionId('proto-errors-1'), cwd)
    handle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: '测试错误恢复。' }],
      source: { kind: 'user' },
    }))
    await handle.agent.whenIdle()

    const results = directorToolResults.at(-1)!.join('\n')
    expect(results).toContain('already exists')
    expect(results).toContain('Unknown recipient')
    expect(results).toContain('was not found')
    expect(results).toContain('model.provider and model.model must be non-empty')
  })

  it('handles providers that reuse per-request callIds (e.g. call_0) across steps and turns', async () => {
    const cwd = await makeTempDir('director-proto-callid-')
    const ctx = await createDshTestContext({
      mountTheater: false,
      mountStage: false,
      presets: {
        default: 'director-prototype',
        patchFiles: [PRESET_PATCH],
      },
    })
    contexts.push(ctx)

    const seenBobInputs: string[][] = []
    ctx.llm.registerAdapter(['mock'], createRoutedMock({
      director: [
        {
          content: [{
            type: 'tool-call',
            id: 'call_0',
            name: 'spawn_character',
            arguments: JSON.stringify({ id: 'alice', systemPrompt: '[ROLE:alice] Alice.' }),
          }],
        },
        {
          content: [{
            type: 'tool-call',
            id: 'call_0',
            name: 'spawn_character',
            arguments: JSON.stringify({ id: 'bob', systemPrompt: '[ROLE:bob] Bob.' }),
          }],
        },
        {
          content: [{
            type: 'tool-call',
            id: 'call_0',
            name: 'invoke_character',
            arguments: JSON.stringify({ characterId: 'alice' }),
          }],
        },
        {
          content: [{
            type: 'tool-call',
            id: 'call_0',
            name: 'forward',
            arguments: JSON.stringify({ ref: 'alice:t1:2', to: ['bob'] }),
          }],
        },
        {
          content: [{
            type: 'tool-call',
            id: 'call_0',
            name: 'invoke_character',
            arguments: JSON.stringify({ characterId: 'bob' }),
          }],
        },
        {
          content: [{ type: 'text', text: '重复 call_0 测试完成。' }],
        },
      ],
      alice: [
        {
          content: [{
            type: 'tool-call',
            id: 'call_0',
            name: 'think',
            arguments: JSON.stringify({ thought: '步骤一思考' }),
          }],
        },
        {
          content: [{
            type: 'tool-call',
            id: 'call_0',
            name: 'speak',
            arguments: JSON.stringify({ content: '步骤二发言' }),
          }],
        },
      ],
      bob: [
        {
          content: [{
            type: 'tool-call',
            id: 'call_0',
            name: 'speak',
            arguments: JSON.stringify({ content: '收到步骤二发言' }),
          }],
        },
      ],
    }, (role, options) => {
      if (role === 'bob') seenBobInputs.push(userTexts(options))
    }))

    const handle = await mountDirectorPresetAgent(ctx, SessionId('proto-callid-1'), cwd)
    handle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: '测试重复 call_0。' }],
      source: { kind: 'user' },
    }))
    await handle.agent.whenIdle()

    expect(seenBobInputs).toHaveLength(1)
    expect(seenBobInputs[0]!.at(-1)).toBe('[alice 说] 步骤二发言')
  })

  it('enforces exact Character LLM context shape (system, tools, single-block user deliveries, empty tool results, and cross-turn sequence)', async () => {
    const cwd = await makeTempDir('director-proto-shape-cwd-')
    const dshHome = await makeTempDir('director-proto-shape-home-')
    await writeFile(join(cwd, 'AGENTS.md'), 'HOST_AGENT_INSTRUCTIONS_SHOULD_NOT_LEAK\n', 'utf8')

    const ctx = await createDshTestContext({
      mountTheater: false,
      mountStage: false,
      ambientContext: {
        name: 'host-ambient',
        order: 50,
        text: 'HOST_AMBIENT_CONTEXT_SHOULD_NOT_LEAK',
      },
      agentInstructions: { dshHome, fsCwd: cwd },
      presets: {
        default: 'director-prototype',
        patchFiles: [PRESET_PATCH],
      },
    })
    contexts.push(ctx)

    // Register a global host tool to verify Characters never inherit global or Director tools.
    ctx.tools.register(defineTool({
      name: 'host_global_tool',
      description: 'Host global tool that must stay invisible to spawned Characters.',
      parameters: {},
      output: { schema: { type: 'null' }, render: () => [] },
      async execute() {
        return null
      },
    }))

    const capturedRequests = new Map<string, GenerateOptions[]>()
    const alicePrompt = '[ROLE:alice] 你是谨慎的 Alice。'
    const bobPrompt = '[ROLE:bob] 你是直率的 Bob。'

    ctx.llm.registerAdapter(['mock'], createRoutedMock({
      director: [
        {
          content: [
            {
              type: 'tool-call',
              id: 's1',
              name: 'spawn_character',
              arguments: JSON.stringify({ id: 'alice', systemPrompt: alicePrompt }),
            },
            {
              type: 'tool-call',
              id: 's2',
              name: 'spawn_character',
              arguments: JSON.stringify({ id: 'bob', systemPrompt: bobPrompt, tools: ['think', 'speak'] }),
            },
            {
              type: 'tool-call',
              id: 's3',
              name: 'deliver',
              arguments: JSON.stringify({ to: ['alice'], content: '场景开场。' }),
            },
            {
              type: 'tool-call',
              id: 's4',
              name: 'deliver',
              arguments: JSON.stringify({ to: ['alice'], content: '桌上有封信。' }),
            },
            {
              type: 'tool-call',
              id: 's5',
              name: 'invoke_character',
              arguments: JSON.stringify({ characterId: 'alice' }),
            },
          ],
        },
        {
          content: [
            {
              type: 'tool-call',
              id: 's6',
              name: 'forward',
              arguments: JSON.stringify({ ref: 'alice:t1:2', to: ['bob'] }),
            },
            {
              type: 'tool-call',
              id: 's7',
              name: 'deliver',
              arguments: JSON.stringify({ to: ['bob'], content: '油灯晃动了一下。' }),
            },
            {
              type: 'tool-call',
              id: 's8',
              name: 'invoke_character',
              arguments: JSON.stringify({ characterId: 'bob' }),
            },
          ],
        },
        {
          content: [
            {
              type: 'tool-call',
              id: 's9',
              name: 'forward',
              arguments: JSON.stringify({ ref: 'bob:t1:1', to: ['alice'] }),
            },
            {
              type: 'tool-call',
              id: 's10',
              name: 'invoke_character',
              arguments: JSON.stringify({ characterId: 'alice' }),
            },
          ],
        },
        {
          content: [{ type: 'text', text: '上下文形状验证完成。' }],
        },
      ],
      alice: [
        // Turn 1 Step 1: think (does not conclude turn)
        {
          content: [{
            type: 'tool-call',
            id: 'a1',
            name: 'think',
            arguments: JSON.stringify({ thought: '先让 Bob 看信。' }),
          }],
        },
        // Turn 1 Step 2: speak (concludes turn)
        {
          content: [{
            type: 'tool-call',
            id: 'a2',
            name: 'speak',
            arguments: JSON.stringify({ target: 'bob', content: '先看信。' }),
          }],
        },
        // Turn 2 Step 1
        {
          content: [{
            type: 'tool-call',
            id: 'a3',
            name: 'act',
            arguments: JSON.stringify({ content: '把信推过桌面。' }),
          }],
        },
      ],
      bob: [
        {
          content: [{
            type: 'tool-call',
            id: 'b1',
            name: 'speak',
            arguments: JSON.stringify({ target: 'alice', content: '收到。' }),
          }],
        },
      ],
    }, (role, options) => {
      const list = capturedRequests.get(role) ?? []
      list.push(options)
      capturedRequests.set(role, list)
    }))

    const handle = await mountDirectorPresetAgent(ctx, SessionId('proto-shape-1'), cwd)
    handle.agent.followup(createUserMessage({
      content: [{ type: 'text', text: '验证 Character 上下文形状。' }],
      source: { kind: 'user' },
    }))
    await handle.agent.whenIdle()

    const conversationShape = (options: GenerateOptions) =>
      options.messages
        .filter(message => message.role !== 'system')
        .map(message => ({
          role: message.role,
          content: message.content.map((block) => {
            if (block.type === 'text') return { type: 'text', text: block.text }
            if (block.type === 'tool-call') {
              return { type: 'tool-call', name: block.name, arguments: block.arguments }
            }
            return { type: block.type }
          }),
        }))

    const aliceReqs = capturedRequests.get('alice')!
    const bobReqs = capturedRequests.get('bob')!
    expect(aliceReqs).toHaveLength(3)
    expect(bobReqs).toHaveLength(1)

    // 1. System prompt purity (no host ambient context, no AGENTS.md, no Director prompt).
    for (const req of aliceReqs) {
      const system = extractSystemPrompt(req)
      expect(system).toBe(alicePrompt)
      expect(system).not.toContain('HOST_AMBIENT_CONTEXT_SHOULD_NOT_LEAK')
      expect(system).not.toContain('HOST_AGENT_INSTRUCTIONS_SHOULD_NOT_LEAK')
      expect(system).not.toContain(DIRECTOR_PROMPT_MARKER)
    }
    expect(extractSystemPrompt(bobReqs[0]!)).toBe(bobPrompt)

    // 2. Strict tool isolation (no Director tools, no host_global_tool; respects custom subset in DSH's canonical order).
    expect(aliceReqs[0]!.tools?.map(tool => tool.name)).toEqual(['act', 'perceive', 'speak', 'think'])
    expect(bobReqs[0]!.tools?.map(tool => tool.name)).toEqual(['speak', 'think'])

    // 3. Alice Turn 1 Step 1: multiple deliveries merged into a single text block in one user message.
    expect(conversationShape(aliceReqs[0]!)).toEqual([
      { role: 'user', content: [{ type: 'text', text: '场景开场。\n\n桌上有封信。' }] },
    ])

    // 4. Alice Turn 1 Step 2: after think, empty tool result followed by next step.
    expect(conversationShape(aliceReqs[1]!)).toEqual([
      { role: 'user', content: [{ type: 'text', text: '场景开场。\n\n桌上有封信。' }] },
      {
        role: 'assistant',
        content: [{ type: 'tool-call', name: 'think', arguments: JSON.stringify({ thought: '先让 Bob 看信。' }) }],
      },
      { role: 'tool', content: [] },
    ])

    // 5. Bob Turn 1 Step 1: forward + deliver merged into single text block.
    expect(conversationShape(bobReqs[0]!)).toEqual([
      { role: 'user', content: [{ type: 'text', text: '[alice 对 bob 说] 先看信。\n\n油灯晃动了一下。' }] },
    ])

    // 6. Alice Turn 2 Step 1: exact cross-turn message sequence after concludeTurn(), no stale/developer leakage.
    expect(conversationShape(aliceReqs[2]!)).toEqual([
      { role: 'user', content: [{ type: 'text', text: '场景开场。\n\n桌上有封信。' }] },
      {
        role: 'assistant',
        content: [{ type: 'tool-call', name: 'think', arguments: JSON.stringify({ thought: '先让 Bob 看信。' }) }],
      },
      { role: 'tool', content: [] },
      {
        role: 'assistant',
        content: [{ type: 'tool-call', name: 'speak', arguments: JSON.stringify({ target: 'bob', content: '先看信。' }) }],
      },
      { role: 'tool', content: [] },
      { role: 'user', content: [{ type: 'text', text: '[bob 对 alice 说] 收到。' }] },
    ])
  })
})
