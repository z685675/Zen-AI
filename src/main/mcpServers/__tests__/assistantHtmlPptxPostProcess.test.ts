import { randomBytes } from 'node:crypto'

import AdmZip from 'adm-zip'
import PptxGenJS from 'pptxgenjs'
import sharp from 'sharp'
import { describe, expect, it } from 'vitest'

import { postProcessCjkSafePptx } from '../assistantHtmlPptxPostProcess'
import { verifyGeneratedOutput } from '../assistantOutputValidation'

const SLIDE = 'ppt/slides/slide1.xml'

async function makeDeck() {
  const pptx = new PptxGenJS()
  const slide = pptx.addSlide()
  return { pptx, slide }
}

describe('postProcessCjkSafePptx', () => {
  it('widens single lines with anchored alignment and keeps multiline text at its original width', async () => {
    const { pptx, slide } = await makeDeck()
    slide.addText('发布', { x: 2, y: 1, w: 1, h: 0.5, fontSize: 36, align: 'right' })
    slide.addText('标题', { x: 3, y: 2, w: 1, h: 0.3, fontSize: 18, align: 'center' })
    slide.addText('中文长段落', { x: 4, y: 3, w: 1, h: 1, fontSize: 18 })
    slide.addText('末尾', { x: 9, y: 4, w: 0.95, h: 0.3, fontSize: 18 })
    const raw = (await pptx.write({ outputType: 'nodebuffer' })) as Buffer
    const zip = new AdmZip(await postProcessCjkSafePptx(raw))
    const shapes = zip.readAsText(SLIDE).match(/<p:sp\b[\s\S]*?<\/p:sp>/g)!
    expect(shapes[0]).toContain('<a:off x="1548800" y="914400"/><a:ext cx="1194400"')
    expect(shapes[1]).toContain('<a:off x="2668200" y="1828800"/><a:ext cx="1064400"')
    expect(shapes[2]).toContain('<a:ext cx="914400" cy="914400"')
    expect(shapes[3]).toContain('<a:off x="8229600" y="3657600"/><a:ext cx="914400"')
  })

  it('strips highlight and tightens single-line badges without changing box geometry', async () => {
    const { pptx, slide } = await makeDeck()
    slide.addText('品牌徽章', {
      x: 1,
      y: 1,
      w: 1,
      h: 0.45,
      margin: [10, 12, 10, 12],
      fontSize: 16,
      fill: { color: 'AAAAAA' },
      highlight: 'FFFF00'
    })
    const raw = (await pptx.write({ outputType: 'nodebuffer' })) as Buffer
    expect(new AdmZip(raw).readAsText(SLIDE)).toContain('<a:highlight>')
    const xml = new AdmZip(await postProcessCjkSafePptx(raw)).readAsText(SLIDE)
    expect(xml).not.toContain('<a:highlight>')
    expect(xml).toMatch(/<a:bodyPr\b[^>]*lIns="36000" rIns="36000"/)
    expect(xml).toContain('<a:ext cx="914400" cy="411480"')
  })

  it('compresses opaque PNGs, preserves transparent PNGs, and validates the resulting OOXML', async () => {
    const width = 640
    const height = 400
    const raw = { width, height, channels: 4 as const }
    const pixels = randomBytes(width * height * 4)
    for (let index = 3; index < pixels.length; index += 4) pixels[index] = 255
    const opaque = await sharp(pixels, { raw }).png().toBuffer()
    pixels[3] = 0
    const transparent = await sharp(pixels, { raw }).png().toBuffer()
    expect(opaque.length).toBeGreaterThan(600 * 1024)
    expect(transparent.length).toBeGreaterThan(600 * 1024)
    const { pptx, slide } = await makeDeck()
    for (const [index, png] of [opaque, transparent].entries()) {
      slide.addImage({ data: 'image/png;base64,' + png.toString('base64'), x: index, y: 0, w: 1, h: 1 })
    }
    const buffer = await postProcessCjkSafePptx((await pptx.write({ outputType: 'nodebuffer' })) as Buffer)
    const zip = new AdmZip(buffer)
    const media = zip
      .getEntries()
      .filter(({ entryName }) => entryName.startsWith('ppt/media/') && !entryName.endsWith('/'))
    expect(media.map(({ entryName }) => entryName).sort()).toEqual([
      'ppt/media/image-1-1.jpeg',
      'ppt/media/image-1-2.png'
    ])
    expect(await sharp(zip.readFile('ppt/media/image-1-1.jpeg')!).metadata()).toMatchObject({ format: 'jpeg' })
    expect(zip.readAsText('ppt/slides/_rels/slide1.xml.rels')).toContain('../media/image-1-1.jpeg')
    expect(zip.readAsText('[Content_Types].xml')).toContain('Extension="jpeg" ContentType="image/jpeg"')
    const verification = await verifyGeneratedOutput({
      format: 'pptx',
      buffer,
      expectedSlides: 1,
      renderValidation: 'skip'
    })
    expect(verification.checks).toContain('ooxml-relationships')
  })
})
