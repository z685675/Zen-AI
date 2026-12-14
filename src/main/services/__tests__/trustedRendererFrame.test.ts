import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { expect, it, vi } from 'vitest'

import { trustedRendererFrame } from '../trustedRendererFrame'
vi.unmock('node:path')
it('only trusts live main frames for exact local renderer entries', () => {
  const root = path.resolve('app root', 'renderer')
  const file = pathToFileURL(path.join(root, 'index.html')).href
  function trusted(url: string, child = false, destroyed = false) {
    const frame = { url }
    return trustedRendererFrame(
      {
        senderFrame: frame,
        sender: { mainFrame: child ? { url } : frame, isDestroyed: () => destroyed }
      } as unknown as Electron.IpcMainInvokeEvent,
      root
    )
  }
  expect(trusted(file + '?id=1#/home')).toBe(true)
  expect(trusted(file, true)).toBe(false)
  expect(trusted(file, false, true)).toBe(false)
  expect(trusted(file + '.bak')).toBe(false)
  expect(trusted('https://example.invalid/index.html')).toBe(false)
})
