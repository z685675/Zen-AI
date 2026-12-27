import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import sharp from 'sharp'
import { expect, it, vi } from 'vitest'

import { captureScope } from '../../accountScope'
import { fileStorage } from '../../FileStorage'
import { modelImagePayload, prepareModelImage } from '../modelImage'

vi.unmock('node:fs')
vi.unmock('node:fs/promises')
vi.unmock('node:os')
vi.unmock('node:path')

const raster = (markup: string) =>
  sharp(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="2400" height="600">' + markup + '</svg>'))
    .flatten({ background: '#fff' })
    .png()
    .toBuffer()
const pages = ['文字财务表', '章印小字', '二维码', '透明 PNG', '两帧 GIF', '高像素照片']
async function fixture(n: number) {
  switch (n) {
    case 0:
      return raster(
        '<text x="80" y="130" font-size="40">Total 234.67</text><path d="M10 30H2200 M10 60H2200 M10 90H2200 M120 10V450" stroke="black"/>'
      )
    case 1:
      return raster(
        '<circle cx="1100" cy="350" r="140" fill="white" stroke="red" stroke-width="21"/><text x="980" y="360" fill="red">ARCHIVE 023456</text>'
      )
    case 2:
      return raster(
        Array.from({ length: 225 }, (_, i) =>
          (i * 53) % 11 < 5
            ? '<rect x="' +
              (200 + 19 * (i % 15)) +
              '" y="' +
              (75 + 19 * Math.floor(i / 15)) +
              '" width="19" height="19"/>'
            : ''
        ).join('')
      )
    case 3:
      return sharp({
        create: { width: 2400, height: 600, channels: 4, background: { r: 50, g: 90, b: 200, alpha: 0.45 } }
      })
        .png()
        .toBuffer()
    case 4: {
      // Two tiny independently colored frames and a GIF89a loop/time extension.
      return Buffer.from(
        '47494638396101000100800000000000ffffff21ff0b4e45545343415045322e30030100000021f904000a0000002c000000000100010000020244010021f904000a0000002c00000000010001000002024c01003b',
        'hex'
      )
    }
    default: {
      const width = 2460,
        height = 1536
      const colors = Buffer.alloc(width * height * 3)
      for (let y = 0; y < height; y++)
        for (let x = 0; x < width; x++) {
          const i = (y * width + x) * 3
          const grain = (x * 17 + y * 51 + x * y) % 19
          colors[i] = 110 + 92 * Math.sin(x / 122 + y / 311) + grain
          colors[i + 1] = 110 + 92 * Math.sin(x / 235 - y / 95) + grain
          colors[i + 2] = 110 + 92 * Math.sin(x / 190 + y / 70) + grain
        }
      return sharp(colors, { raw: { width, height, channels: 3 } })
        .png({ compressionLevel: 0 })
        .toBuffer()
    }
  }
}
it.each(pages.map((name, i) => [name, i] as const))('checks transport fidelity for %s', async (_, index) => {
  const source = await fixture(index)
  const before = Buffer.from(source)
  const result = await prepareModelImage(source, 'generic')
  const meta = await sharp(result.bytes, { animated: true }).metadata()
  expect(result.mime).toBe('image/' + meta.format)
  expect(source.equals(before)).toBe(true)
  if (index < 5) {
    expect(result.bytes.equals(before)).toBe(true)
    if (index === 3) expect(meta.hasAlpha).toBe(true)
    if (index === 4) expect(meta.pages).toBe(2)
  } else {
    expect(result.mime).toBe('image/jpeg')
    expect(Math.max(meta.width, meta.height)).toBe(2048)
    expect(result.bytes.length).toBeLessThanOrEqual(source.length * 0.65)
    const sample = (bytes: Buffer) => sharp(bytes).resize(80, 80, { fit: 'fill' }).removeAlpha().raw().toBuffer()
    const a = await sample(source),
      b = await sample(result.bytes)
    expect(a.reduce((sum, val, i) => sum + Math.abs(val - b[i]), 0) / a.length).toBeLessThan(3)
  }
})
it('partitions the cached payload by owner, policy and content', async () => {
  const a = await captureScope({ credential: 'fixture-a' })
  const b = await captureScope({ credential: 'fixture-b' })
  const source = await fixture(3)
  const first = await prepareModelImage(source, 'generic', a)
  expect(await prepareModelImage(Buffer.from(source), 'generic', a)).toBe(first)
  expect(await prepareModelImage(source, 'generic', b)).not.toBe(first)
  expect(await prepareModelImage(source, 'anthropic', a)).not.toBe(first)
  expect((await modelImagePayload(source, 'generic', a)).base64).toBe(source.toString('base64'))
})
it('uses actual bytes in the dedicated FileStorage reader and leaves the generic reader and original bytes intact', async () => {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'zen-model-image-'))
  const storage = fileStorage as unknown as { storageDir: string }
  const original = storage.storageDir
  const bytes = await fixture(3)
  storage.storageDir = temporary
  try {
    await fs.writeFile(path.join(temporary, 'fixture.jpg'), bytes)
    const event = {} as Electron.IpcMainInvokeEvent
    const model = await fileStorage.readModelImage(event, 'fixture.jpg', 'generic')
    const legacy = await fileStorage.base64Image(event, 'fixture.jpg')
    expect(model.mime).toBe('image/png')
    expect(legacy.mime).toBe('image/jpeg')
    expect(Buffer.from(model.base64, 'base64')).toEqual(bytes)
    expect(await fs.readFile(path.join(temporary, 'fixture.jpg'))).toEqual(bytes)
  } finally {
    storage.storageDir = original
    await fs.rm(temporary, { recursive: true, force: true })
  }
})
