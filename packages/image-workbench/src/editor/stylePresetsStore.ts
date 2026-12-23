import { readWorkbench, writeWorkbench } from '../workbenchDatabase'

export type StylePreset = { id: string; name: string; prompt: string; updatedAt: number }

export function saveStylePreset(value: Pick<StylePreset, 'name' | 'prompt'> & { id?: string }): Promise<StylePreset> {
  const preset = {
    id: value.id ?? crypto.randomUUID(),
    name: value.name.trim(),
    prompt: value.prompt.trim(),
    updatedAt: Date.now()
  }
  if (
    !preset.id ||
    preset.id.length > 128 ||
    !preset.name ||
    preset.name.length > 120 ||
    !preset.prompt ||
    preset.prompt.length > 4000
  )
    return Promise.reject(new Error('invalid_style_preset'))
  return writeWorkbench('styles', (store) => store.put(preset, preset.id)).then(() => preset)
}

export function getStylePreset(id: string): Promise<StylePreset | undefined> {
  return readWorkbench('styles', (store) => {
    const request = store.get(id)
    return () => request.result
  })
}

export function listStylePresets(): Promise<StylePreset[]> {
  return readWorkbench('styles', (store) => {
    const request = store.getAll()
    return () => request.result.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))
  })
}

export function removeStylePreset(id: string) {
  return writeWorkbench('styles', (store) => store.delete(id))
}
