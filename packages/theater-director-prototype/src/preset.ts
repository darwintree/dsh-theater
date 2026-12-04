import type { Context } from '@deepseek-ai/cordis'
import { createDirectorTools } from './director-tools.js'

export const name = '@darwintree/dsh-theater-director-prototype/preset'
export const inject = ['agents', 'sessions', 'tools', 'agentDefaultModel']

/** Register the 5 orthogonal Director tools scoped to Agents using this preset. */
export function apply(ctx: Context): void {
  for (const tool of createDirectorTools(ctx)) {
    ctx.tools.register(tool)
  }
}
