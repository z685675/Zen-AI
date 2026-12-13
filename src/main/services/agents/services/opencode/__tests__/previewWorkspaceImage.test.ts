import fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import sharp from 'sharp'
import { expect, it, vi } from 'vitest'

import { previewWorkspaceImage } from '../previewWorkspaceImage'
vi.unmock('node:fs')
vi.unmock('node:fs/promises')
vi.unmock('node:os')
vi.unmock('node:path')
it('returns re-encoded workspace thumbnails only and rejects escapes, links, oversized and disguised files', async () => {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'zen-preview-'))
  try {
    const root = path.join(dir, 'workspace')
    await fs.mkdir(root)
    const file = path.join(root, 'image.png')
    const outside = path.join(dir, 'outside.png')
    const image = sharp({ create: { width: 2000, height: 100, channels: 3, background: 'red' } })
    for (const ext of ['png', 'jpeg', 'gif', 'webp'] as const) {
      const target = path.join(root, 'image.' + ext)
      await image.clone().toFormat(ext).toFile(target)
      const result = await previewWorkspaceImage(root, target)
      expect(result).toMatch(/^data:image\/webp;base64,/)
      expect((await sharp(Buffer.from(result!.split(',')[1], 'base64')).metadata()).width).toBe(1600)
    }
    await fs.copyFile(file, outside)
    await expect(previewWorkspaceImage(root, outside)).rejects.toThrow('outside')
    await fs.symlink(dir, path.join(root, 'escape'), 'junction')
    await expect(previewWorkspaceImage(root, path.join(root, 'escape', 'outside.png'))).rejects.toThrow('outside')
    await fs.link(outside, path.join(root, 'linked.png'))
    expect(await previewWorkspaceImage(root, path.join(root, 'linked.png'))).toBeNull()
    await fs.writeFile(file, '<svg onload="example()"></svg>')
    expect(await previewWorkspaceImage(root, file)).toBeNull()
    expect(await previewWorkspaceImage(root, file + '.svg')).toBeNull()
    await fs.truncate(file, 20 * 1024 * 1024 + 1)
    expect(await previewWorkspaceImage(root, file)).toBeNull()
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})
