import type { Context } from '@deepseek-ai/cordis'
import { defineTool, type ToolDefinition, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import { DEFAULT_CHARACTER_TOOL_NAMES } from './character-tools.js'
import {
  DELIVER,
  FORWARD,
  INSPECT_CHARACTER,
  INVOKE_CHARACTER,
  SPAWN_CHARACTER,
  parseDeliveryKind,
} from './projection.js'
import { getDirectorRuntime, type DirectorRuntime } from './runtime.js'

function requireRuntime(ctx: Context, exec: ToolRunContext): DirectorRuntime {
  if (exec.agent === undefined) {
    throw new Error('Director prototype tools require an active calling agent')
  }
  return getDirectorRuntime(ctx, exec.agent)
}

/** Construct the 5 orthogonal Director tools bound to the calling DSH Meta-Agent. */
export function createDirectorTools(ctx: Context): readonly ToolDefinition[] {
  const spawnCharacterTool = defineTool({
    name: SPAWN_CHARACTER,
    description: [
      '创建并注册一个拥有独立持久化记忆与人设的角色（Sub-agent）。',
      '每个角色仅能感知你通过 forward 或 deliver 投递给它的信息。',
    ].join(' '),
    parameters: {
      id: {
        type: 'string',
        required: true,
        description: '角色唯一 ID（仅限字母、数字、下划线或连字符，如 alice、bob）。',
      },
      systemPrompt: {
        type: 'string',
        required: true,
        description: '角色的人设、背景、目标与行动风格提示词。',
      },
      tools: {
        type: 'array',
        items: { type: 'string', enum: [...DEFAULT_CHARACTER_TOOL_NAMES] },
        description: `可选：分配给该角色的领域工具子集，默认全部启用（${DEFAULT_CHARACTER_TOOL_NAMES.join('、')}）。`,
      },
      model: {
        type: 'object',
        additionalProperties: false,
        description: '可选：覆盖该角色使用的模型路由。',
        properties: {
          provider: { type: 'string', required: true },
          model: { type: 'string', required: true },
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string', required: true },
          sessionId: { type: 'string', required: true },
          tools: { type: 'array', required: true, items: { type: 'string' } },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: `已创建角色 ${value.id}（工具：${value.tools.join(', ') || '无'}）。`,
      }],
    },
    async execute(args, exec) {
      const result = await requireRuntime(ctx, exec).spawnCharacter({
        id: args.id,
        systemPrompt: args.systemPrompt,
        ...args.tools === undefined ? {} : { tools: args.tools },
        ...args.model === undefined ? {} : { model: args.model },
      })
      return {
        id: result.id,
        sessionId: String(result.sessionId),
        tools: [...result.tools],
      }
    },
  })

  const invokeCharacterTool = defineTool({
    name: INVOKE_CHARACTER,
    description: [
      '串行推进指定角色行动一拍。',
      '系统会自动把自上次调用该角色以来所有指向它的 forward 和 deliver 内容送达给它，',
      '并返回它本拍的文本与全部工具产出（含可用于 forward 的短引用 ref，不含模型原始 CoT）。',
    ].join(' '),
    parameters: {
      characterId: {
        type: 'string',
        required: true,
        description: '要推进的角色 ID。',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          characterId: { type: 'string', required: true },
          turnNumber: { type: 'integer', required: true },
          deliveredCount: { type: 'integer', required: true },
          rendered: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.rendered }],
    },
    async execute(args, exec) {
      const outcome = await requireRuntime(ctx, exec).invokeCharacter(args.characterId, exec.signal)
      return {
        characterId: outcome.characterId,
        turnNumber: outcome.turnNumber,
        deliveredCount: outcome.deliveredCount,
        rendered: outcome.rendered,
      }
    },
  })

  const forwardTool = defineTool({
    name: FORWARD,
    description: [
      '零复读原样放行：通过引用条目 ref（如 alice:t1:2），将某位角色的原始产出原样投递给你作为 World 仲裁出的受众列表。',
      '仅需列出实际能感知到的角色，无需覆盖全体角色；受众会在下次 invoke_character 时收到。',
    ].join(' '),
    parameters: {
      ref: {
        type: 'string',
        required: true,
        description: '要原样转发的角色产出条目引用 ID（格式如 alice:t1:2）。',
      },
      to: {
        type: 'array',
        required: true,
        items: { type: 'string' },
        description: '能够原样感知到该条目的目标角色 ID 列表。',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ref: { type: 'string', required: true },
          to: { type: 'array', required: true, items: { type: 'string' } },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: `已安排将 ${value.ref} 原样转发给 [${value.to.join(', ')}]。`,
      }],
    },
    async execute(args, exec) {
      const validated = await requireRuntime(ctx, exec).validateForward(args.ref, args.to)
      return {
        ref: validated.ref,
        to: [...validated.recipients],
      }
    },
  })

  const deliverTool = defineTool({
    name: DELIVER,
    description: [
      '向指定的一个或多个角色定向投递内容：用于差异化感知（如潜伏偷听只听清片段）、世界环境变化、',
      'perceive 探查结果，或对越界行为与“文本+工具混用”发出警告。',
    ].join(' '),
    parameters: {
      to: {
        type: 'array',
        required: true,
        items: { type: 'string' },
        description: '接收该消息的目标角色 ID 列表。',
      },
      content: {
        type: 'string',
        required: true,
        description: '投递给目标角色的内容。',
      },
      kind: {
        type: 'string',
        enum: ['world', 'perception', 'warning'],
        description: '可选消息类别：world（默认世界/视角描写）、perception（探查/回忆结果）、warning（监督警告）。',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          to: { type: 'array', required: true, items: { type: 'string' } },
          kind: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: `已向 [${value.to.join(', ')}] 投递 ${value.kind} 消息。`,
      }],
    },
    async execute(args, exec) {
      const validated = requireRuntime(ctx, exec).validateDeliver(args.to, args.content)
      return {
        to: [...validated.recipients],
        kind: parseDeliveryKind(args.kind),
      }
    },
  })

  const inspectCharacterTool = defineTool({
    name: INSPECT_CHARACTER,
    description: '只读查看指定角色的设定档案、工具与近期完整上下文（含其收到过的可见消息与产出，不含 CoT）。',
    parameters: {
      characterId: {
        type: 'string',
        required: true,
        description: '要查看的角色 ID。',
      },
      limit: {
        type: 'integer',
        description: '可选：最多展示最近多少拍的历史，默认 10。',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          characterId: { type: 'string', required: true },
          report: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.report }],
    },
    async execute(args, exec) {
      const report = await requireRuntime(ctx, exec).inspectCharacter(args.characterId, args.limit)
      return {
        characterId: args.characterId,
        report,
      }
    },
  })

  return [
    spawnCharacterTool,
    invokeCharacterTool,
    forwardTool,
    deliverTool,
    inspectCharacterTool,
  ]
}
