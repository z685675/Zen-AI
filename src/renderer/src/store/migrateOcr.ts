import type { OcrSystemConfig } from '@renderer/types'

import type { OcrState } from './ocr'

export function migrateOcr232<T extends { ocr?: OcrState }>(state: T): T {
  const system = state.ocr?.providers?.find((p) => p.id === 'system')
  const langs = (system?.config as OcrSystemConfig | undefined)?.langs
  if (!Array.isArray(langs) || langs.length !== 1 || String(langs[0]).toLowerCase() !== 'en-us') return state
  return {
    ...state,
    ocr: {
      ...state.ocr,
      providers: state.ocr?.providers.map((p) => (p === system ? { ...p, config: { ...p.config, langs: [] } } : p))
    }
  }
}
