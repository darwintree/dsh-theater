export {
  ACT,
  DEFAULT_CHARACTER_TOOL_NAMES,
  PERCEIVE,
  SPEAK,
  THINK,
  createCharacterTool,
  isCharacterToolName,
  type CharacterToolName,
} from './character-tools.js'
export { createDirectorTools } from './director-tools.js'
export {
  DELIVER,
  FORWARD,
  INSPECT_CHARACTER,
  INVOKE_CHARACTER,
  SPAWN_CHARACTER,
  collectPendingDeliveries,
  extractCharacterTurns,
  extractSettledDirectorToolCalls,
  findCharacterEntry,
  parseEntryRef,
  reconstructRoster,
  renderCharacterInspection,
  renderDeliveredMessage,
  renderForwardedEntry,
  renderTurnOutputForDirector,
  type CharacterOutputEntry,
  type CharacterTurnView,
  type DeliveryKind,
  type ParsedEntryRef,
  type PendingDeliveryItem,
  type SettledDirectorToolCall,
  type SpawnedCharacterSpec,
} from './projection.js'
export {
  DirectorRuntime,
  characterSessionId,
  getDirectorRuntime,
  type InvokeCharacterOutcome,
} from './runtime.js'

export const name = '@darwintree/dsh-theater-director-prototype'

/** Host-level bundle anchor plugin; Director tools mount inside preset scope via `./preset`. */
export function apply(): void {}
