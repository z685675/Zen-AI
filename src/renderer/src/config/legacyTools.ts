// Product visibility is independent of developer mode and persisted layout choices.
export const legacyToolsEnabled = false

const legacyIds = new Set(['apps', 'minapp', 'knowledge', 'code', 'code_tools'])

export function isToolEntryVisible(id: string) {
  return legacyToolsEnabled || !legacyIds.has(id)
}
