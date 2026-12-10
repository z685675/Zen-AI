import { EventEmitter } from 'node:events'

import type { BrowserWindow } from 'electron'
import { expect, it, vi } from 'vitest'

const shortcuts = vi.hoisted(() => new Map<string, () => void>())
vi.mock('electron', () => ({
  globalShortcut: {
    register: (accelerator: string, handler: () => void) => {
      if (shortcuts.has(accelerator)) return false
      shortcuts.set(accelerator, handler)
      return true
    },
    unregister: (accelerator: string) => shortcuts.delete(accelerator),
    unregisterAll: () => shortcuts.clear()
  }
}))
vi.mock('../ConfigManager', () => ({
  configManager: {
    getShortcuts: () => [{ key: 'zoom_reset', shortcut: ['CommandOrControl', '0'], enabled: true }]
  }
}))
vi.mock('../SelectionService', () => ({ default: {} }))
vi.mock('../WindowService', () => ({ windowService: {} }))
vi.mock('@main/utils/zoom', () => ({ handleZoomFactor: vi.fn() }))

import { registerShortcuts, unregisterAllShortcuts } from '../ShortcutService'

it('preserves the desktop emergency hotkey on blur and settings refresh', () => {
  const window = Object.assign(new EventEmitter(), { isDestroyed: () => false, isFocused: () => true })
  const emergency = 'CommandOrControl+Shift+Escape'
  const handler = () => {}
  shortcuts.set(emergency, handler)
  try {
    registerShortcuts(window as unknown as BrowserWindow)
    expect(shortcuts.has('CommandOrControl+0')).toBe(true)
    window.emit('blur')
    expect(shortcuts.has('CommandOrControl+0')).toBe(false)
    expect(shortcuts.get(emergency)).toBe(handler)
    window.emit('focus')
    expect(shortcuts.has('CommandOrControl+0')).toBe(true)
    unregisterAllShortcuts()
    expect(shortcuts.get(emergency)).toBe(handler)
  } finally {
    unregisterAllShortcuts()
    shortcuts.clear()
  }
})
