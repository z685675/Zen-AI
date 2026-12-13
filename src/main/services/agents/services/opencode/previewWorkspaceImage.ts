import fs from 'node:fs/promises'
import path from 'node:path'

import { assertSafeOutput } from '@main/mcpServers/assistantFileSafety'
import { MAX_DELIVERABLE_IMAGE_BYTES } from '@shared/filePathStatus'

// The renderer can request a thumbnail, never arbitrary file bytes.
export async function previewWorkspaceImage(root: string, file: string) {
  if (
    !path.isAbsolute(root) ||
    !path.isAbsolute(file) ||
    file.includes('\0') ||
    /[\r\n]/.test(file) ||
    !/\.(png|jpe?g|webp|gif)$/i.test(file)
  )
    return null
  if (process.platform === 'win32' && (!/^[a-z]:[\\/]/i.test(file) || file.slice(2).includes(':'))) return null
  await assertSafeOutput(file, [root])
  const before = await fs.lstat(file)
  if (!before.isFile() || before.nlink !== 1 || before.size < 12 || before.size > MAX_DELIVERABLE_IMAGE_BYTES)
    return null
  const handle = await fs.open(file, 'r')
  try {
    const stat = await handle.stat()
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.size !== before.size ||
      stat.dev !== before.dev ||
      stat.ino !== before.ino
    )
      return null
    await assertSafeOutput(file, [root])
    const bytes = Buffer.alloc(stat.size)
    let offset = 0
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset)
      if (!bytesRead) return null
      offset += bytesRead
    }
    // Refuse SVG and other formats before handing untrusted content to a decoder.
    const magic = bytes.readUInt32BE(0)
    if (
      magic !== 0x89504e47 &&
      magic >>> 8 !== 0xffd8ff &&
      magic >>> 8 !== 0x474946 &&
      !(magic === 0x52494646 && bytes.toString('latin1', 8, 12) === 'WEBP')
    )
      return null
    const sharp = (await import('sharp')).default
    const image = sharp(bytes, { limitInputPixels: 40000000, pages: 1 })
    const { format } = await image.metadata()
    if (!['png', 'jpeg', 'webp', 'gif'].includes(format)) return null
    const result = await image
      .rotate()
      .resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 88 })
      .toBuffer()
    return 'data:image/webp;base64,' + result.toString('base64')
  } finally {
    await handle.close()
  }
}
