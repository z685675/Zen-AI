import fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import PptxGenJS from 'pptxgenjs'
import { expect, it, vi } from 'vitest'

import { beginRecovery, readRecovered } from '../recoveredOutputs'
vi.unmock('node:fs')
vi.unmock('node:fs/promises')
vi.unmock('node:os')
vi.unmock('node:path')

it('recovers complete new slides and changed HTML after cancellation, skipping inputs, hidden files, links and partial writes', async () => {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'zen-output-recovery-'))
  const work = path.join(root, 'work')
  const file = (name: string) => path.join(work, name)
  try {
    await fs.mkdir(work)
    for (const name of ['view.html', 'source.txt', 'read.txt', 'same.txt']) await fs.writeFile(file(name), 'old')
    const recovery = await beginRecovery(work, 'source.txt')
    expect(recovery).toBeDefined()
    recovery!.markRead({ filePath: 'read.txt' })
    await new Promise((resolve) => setTimeout(resolve, 20))
    for (const name of ['source.txt', 'read.txt', 'file.tmp.txt']) await fs.writeFile(file(name), 'new text')
    for (const folder of ['.zen-verify', '.zen-slides', '.zen-ai', 'inputs']) {
      await fs.mkdir(file(folder))
      await fs.writeFile(file(folder + '/ignored.txt'), 'ignored')
    }
    await fs.writeFile(file('view.html'), '<html><body>final</body></html>')
    await fs.writeFile(file('broken.html'), '<html><body>incomplete')
    await fs.writeFile(file('broken.pptx'), 'partial')
    await fs.symlink(root, file('escape'), 'junction')
    const slides = new PptxGenJS()
    slides.addSlide().addText('Overview', { x: 1, y: 1, w: 4, h: 1 })
    await fs.writeFile(file('report.pptx'), (await slides.write({ outputType: 'nodebuffer' })) as Buffer)
    const expected = [file('report.pptx'), file('view.html')].sort()
    expect((await recovery!.finish(root, 'one')).sort()).toEqual(expected)
    expect((await readRecovered(root, 'one', work)).sort()).toEqual(expected)
    expect(await readRecovered(root, 'two', work)).toEqual([])
    await fs.writeFile(file('report.pptx'), 'changed')
    expect(await readRecovered(root, 'one', work)).toEqual([file('view.html')])
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

it('recovers only complete engineering outputs', async () => {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'zen-engineering-'))
  try {
    const recovery = await beginRecovery(root, 'model')
    const json = Buffer.from('{"asset":{"version":"2.0"}} ')
    const glb = Buffer.concat([Buffer.alloc(20), json])
    glb.write('glTF')
    glb.writeUInt32LE(2, 4)
    glb.writeUInt32LE(glb.length, 8)
    glb.writeUInt32LE(json.length, 12)
    glb.write('JSON', 16)
    const files = {
      'model.glb': glb,
      'plan.dxf': Buffer.from(' 0\nSECTION\n  2\nENTITIES\n 0\nENDSEC\n 0\nEOF\n'),
      'site.ifc': Buffer.from('ISO-10303-21;\nHEADER;\nX;\nENDSEC;\nDATA;\n#1=X();\nENDSEC;\nEND-ISO-10303-21;')
    }
    for (const [name, data] of Object.entries(files)) {
      await fs.writeFile(path.join(root, name), data)
      await fs.writeFile(path.join(root, 'bad-' + name), data.subarray(0, -3))
    }
    expect((await recovery!.finish(root, 'test')).sort()).toEqual(
      Object.keys(files)
        .map((n) => path.join(root, n))
        .sort()
    )
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

it('keeps the newest byte-identical output per extension and prefers shorter names on ties', async () => {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'zen-recovery-copies-'))
  try {
    const recovery = await beginRecovery(root, 'office')
    const put = async (name: string, text: string, time: number) => {
      const file = path.join(root, name)
      await fs.writeFile(file, '<main>' + text + '</main>')
      await fs.utimes(file, time, time)
      return file
    }
    const now = Math.ceil(Date.now() / 1000) + 1
    await put('view.html', 'A', now)
    const final = await put('view_Final.HTML', 'A', now + 1)
    await put('another-copy.html', 'B', now)
    const other = await put('b.html', 'B', now)
    const differentType = await put('view.htm', 'A', now)
    const expected = [final, other, differentType].sort()
    expect((await recovery!.finish(root, 'copies')).sort()).toEqual(expected)
    expect((await readRecovered(root, 'copies', root)).sort()).toEqual(expected)
    const next = await beginRecovery(root, 'office')
    const latest = await put('updated.html', 'A', now + 2)
    expect(await next!.finish(root, 'copies')).toEqual([latest])
    expect((await readRecovered(root, 'copies', root)).sort()).toEqual([latest, other, differentType].sort())
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})
