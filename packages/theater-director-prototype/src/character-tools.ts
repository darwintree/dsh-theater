import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'

export const THINK = 'think'
export const SPEAK = 'speak'
export const ACT = 'act'
export const PERCEIVE = 'perceive'

export const DEFAULT_CHARACTER_TOOL_NAMES = [THINK, SPEAK, ACT, PERCEIVE] as const
export type CharacterToolName = (typeof DEFAULT_CHARACTER_TOOL_NAMES)[number]

const KNOWN_CHARACTER_TOOLS = new Set<string>(DEFAULT_CHARACTER_TOOL_NAMES)

const noOutput = { schema: { type: 'null' as const }, render: () => [] }

export function isCharacterToolName(value: string): value is CharacterToolName {
  return KNOWN_CHARACTER_TOOLS.has(value)
}

/** Construct one prototype domain Tool for a Character Session. */
export function createCharacterTool(name: CharacterToolName): ToolDefinition {
  switch (name) {
    case THINK:
      return defineTool({
        name: THINK,
        description: [
          '记录只有你自己知晓的内心想法、动机推演与计划。',
          '调用此工具不会结束当前行动拍，你可以在思考后继续说话、行动或探查。',
        ].join(' '),
        parameters: {
          thought: {
            type: 'string',
            required: true,
            description: '以第一人称记录你的内心想法或盘算。',
          },
        },
        output: noOutput,
        async execute() {
          return null
        },
      })

    case SPEAK:
      return defineTool({
        name: SPEAK,
        description: [
          '向他人或周围说出一段话。你可以可选地指明你打算说话的对象（target），但谁实际听到取决于现场环境。',
          '调用后将等待世界响应，结束本拍行动。',
        ].join(' '),
        parameters: {
          target: {
            type: 'string',
            description: '可选：你意图对话的对象名称或角色 ID。',
          },
          content: {
            type: 'string',
            required: true,
            description: '你说出的具体话语（可附带语气或动作神态）。',
          },
        },
        output: noOutput,
        async execute(_args, exec) {
          exec.concludeTurn()
          return null
        },
      })

    case ACT:
      return defineTool({
        name: ACT,
        description: [
          '描述你在当前场景中尝试做出的具体行动（仅描述你的尝试与动作，不要替他人或环境决定结果）。',
          '调用后将等待世界裁定结果，结束本拍行动。',
        ].join(' '),
        parameters: {
          content: {
            type: 'string',
            required: true,
            description: '你尝试采取的具体动作与意图。',
          },
        },
        output: noOutput,
        async execute(_args, exec) {
          exec.concludeTurn()
          return null
        },
      })

    case PERCEIVE:
      return defineTool({
        name: PERCEIVE,
        description: [
          '主动观察环境、留意异常动静、或回忆与当下相关的个人记忆。',
          '调用后将等待世界反馈你感知/回忆到的结果，结束本拍行动。',
        ].join(' '),
        parameters: {
          content: {
            type: 'string',
            required: true,
            description: '你想观察的对象、方式或想回忆确认的问题。',
          },
        },
        output: noOutput,
        async execute(_args, exec) {
          exec.concludeTurn()
          return null
        },
      })
  }
}
