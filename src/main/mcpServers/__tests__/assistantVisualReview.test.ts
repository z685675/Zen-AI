import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import sharp from 'sharp'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import type { AssistantProductOptions } from '../assistantProductTools'
import { cleanupVisualReviews } from '../assistantVisualPreviewStore'
import { inlinePreview, reviewRule, startVisualReview, VisualCheckError } from '../assistantVisualReview'

vi.unmock('node:fs')
vi.unmock('node:fs/promises')
vi.unmock('node:os')
vi.unmock('node:path')
let workspace: string
let temp: string
let root: string
beforeEach(async () => {
  temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'zen-visual-review-')))
  workspace = path.join(temp, 'workspace')
  root = path.join(workspace, '.zen-verify')
  await fs.mkdir(workspace)
  await fs.writeFile(path.join(workspace, 'deck.pdf'), 'user')
})
afterEach(async () => {
  vi.restoreAllMocks()
  await cleanupVisualReviews(workspace)
  await fs.rm(temp, { recursive: true, force: true })
})
const product = (): AssistantProductOptions => ({
  workspace,
  approveOverwrite: async () => false,
  readNativeSkills: async () => []
})

const payload = (result: ReturnType<ReturnType<typeof startVisualReview>['finish']>) =>
  JSON.parse((result.content[0] as { text: string }).text)

it('returns five visual checks and only asks for repairs when there is a material defect', () => {
  const output = payload(startVisualReview(product(), 'deck.pptx').finish({ status: 'ok' }))
  expect(output.guidance).toBe(reviewRule)
  expect(output.guidance.match(/^[1-5]\. /gm)).toHaveLength(5)
  for (const key of ['clipping', 'table headers', 'KPI labels', 'match the source', 'jagged edges']) {
    expect(output.guidance).toContain(key)
  }
  expect(output.guidance).toContain('If all checks pass, deliver immediately')
  expect(output.guidance).toContain('Fix only material defects and recheck the affected views')
})

it('preserves the shared two-repair budget and stops if previews are unavailable', () => {
  const options = product()
  for (const [index, file] of ['deck.pptx', 'deck (1).pptx', 'deck (2).pptx'].entries()) {
    expect(payload(startVisualReview(options, file).finish({})).repairs_remaining).toBe(2 - index)
  }
  expect(() => startVisualReview(options, 'deck.pptx')).toThrow('Visual repair limit reached')
  const result = startVisualReview(options, 'page.html').failed(new VisualCheckError('Preview unavailable', true))
  expect(result.isError).toBe(true)
  expect(payload(result)).toMatchObject({ repairs_remaining: 0, guidance: expect.stringContaining('STOP repairs') })
})

it('shares the hard pixel and byte budget across calls and maps skipped pages', async () => {
  const options = { ...product(), vision: true }
  const png = await sharp({ create: { width: 960, height: 1200, channels: 3, background: '#ddd' } })
    .png()
    .toBuffer()
  for (let i = 0; i < 2; i++) expect(await inlinePreview(options, png)).toBeDefined()
  const review = startVisualReview(options, 'deck.pdf')
  for (let i = 1; i <= 4; i++) await review.save(i, png)
  const output = review.finish({})
  expect(payload(output)).toMatchObject({ attached_pages: [1, 2], unchecked_pages: [3, 4] })
  for (const item of output.content.slice(1))
    expect(item.type === 'image' && Buffer.from(item.data, 'base64').length).toBeLessThanOrEqual(45 * 1024)
})

it('never forwards a noisy JPEG above the page or contact sheet cap', async () => {
  const raw = Buffer.alloc(576 * 720 * 3)
  let x = 1
  for (let i = 0; i < raw.length; i++) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0
    raw[i] = x >>> 24
  }
  const noisy = await sharp(raw, { raw: { width: 576, height: 720, channels: 3 } })
    .png()
    .toBuffer()
  const options = { ...product(), vision: true }
  const atLowest = await sharp(noisy).jpeg({ quality: 48, mozjpeg: true }).toBuffer()
  expect(atLowest.length).toBeGreaterThan(45 * 1024)
  expect((await inlinePreview(options, noisy))?.data.length).toBeUndefined()
  const sheet = await inlinePreview(options, noisy, true)
  if (sheet) expect(Buffer.from(sheet.data, 'base64').length).toBeLessThanOrEqual(120 * 1024)
}, 15000)

const marker = '.zen-verify-meta.json'
const minute = 60_000
const day = 1440 * minute
const png = await sharp({ create: { width: 10, height: 10, channels: 3, background: '#f90' } })
  .png()
  .toBuffer()
const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex')

async function group(age: number, artifact = 'deck.pdf', pages = [png], id: string = randomUUID(), parent = root) {
  const folder = path.join(parent, id)
  await fs.mkdir(folder, { recursive: true })
  const meta = {
    schemaVersion: 1,
    id,
    createdAt: Date.now() - age,
    artifact,
    pages: pages.map((data, index) => ({ name: 'page-' + (index + 1) + '.png', sha256: sha(data) }))
  }
  await fs.writeFile(path.join(folder, marker), JSON.stringify(meta))
  for (const [i, page] of meta.pages.entries()) await fs.writeFile(path.join(folder, page.name), pages[i])
  return folder
}

it('records only a relative artifact and checksummed preview inventory, even for concurrent saves', async () => {
  const options = product()
  const review = startVisualReview(options, path.join(workspace, '文档', '报告 1.pdf'))
  await Promise.all([1, 2, 3, 4, 5].map((n) => review.save(n, png)))
  const result = payload(review.finish({}))
  expect(result.rendered_previews).toHaveLength(4)
  const folder = path.dirname(result.rendered_previews[0].path)
  const raw = await fs.readFile(path.join(folder, marker), 'utf8')
  expect(JSON.parse(raw)).toEqual({
    schemaVersion: 1,
    id: path.basename(folder),
    createdAt: expect.any(Number),
    artifact: '文档/报告 1.pdf',
    pages: await Promise.all(
      result.rendered_previews.map(async (p: { path: string }) => ({
        name: path.basename(p.path),
        sha256: sha(await fs.readFile(p.path))
      }))
    )
  })
  expect(raw).not.toContain(workspace)
  const external = startVisualReview(options, path.join(temp, 'private.pdf'))
  await external.save(1, png)
  const output = payload(external.finish({}))
  const info = await fs.readFile(path.join(path.dirname(output.rendered_previews[0].path), marker), 'utf8')
  expect(JSON.parse(info).artifact).toBeNull()
  expect(info).not.toContain('private.pdf')
})

it('protects an active session across turns beyond expiry and never evicts a recent orphan', async () => {
  const options = product()
  options.signal = new AbortController().signal
  const review = startVisualReview(options, 'removed.pdf')
  await review.save(1, png)
  const file = payload(review.finish({})).rendered_previews[0].path
  await cleanupVisualReviews(workspace)
  options.signal = new AbortController().signal
  const now = Date.now() + 8 * day
  vi.spyOn(Date, 'now').mockReturnValue(now)
  const recent = await group(29 * minute, 'removed.pdf')
  const old = await group(31 * minute, 'removed.pdf')
  await Promise.all(Array.from({ length: 4 }, () => cleanupVisualReviews(workspace)))
  expect((await fs.stat(file)).size).toBeGreaterThan(0)
  expect(await fs.readdir(recent)).toContain(marker)
  await expect(fs.stat(old)).rejects.toMatchObject({ code: 'ENOENT' })
  expect(options.signal.aborted).toBe(false)
})

it('triggers expiry and orphan removal automatically while preserving a live deliverable', async () => {
  const expired = await group(8 * day)
  const stale = await group(40 * minute, 'missing/file.pdf')
  const keep = await group(6 * day)
  const review = startVisualReview(product(), 'new.pdf')
  await review.save('default', png)
  const out = payload(review.finish({ status: 'ok' }))
  await vi.waitFor(async () => expect(await fs.readdir(root)).toHaveLength(2))
  for (const removed of [expired, stale]) await expect(fs.stat(removed)).rejects.toMatchObject({ code: 'ENOENT' })
  expect(await fs.readdir(keep)).toContain(marker)
  expect(await fs.readFile(path.join(workspace, 'deck.pdf'), 'utf8')).toBe('user')
  expect(out.status).toBe('ok')
})

it('removes the empty root after the last managed group expires', async () => {
  await group(8 * day)
  await cleanupVisualReviews(workspace)
  await expect(fs.stat(root)).rejects.toMatchObject({ code: 'ENOENT' })
})

it('reclaims orphans before evicting the oldest groups over 20 and includes protected groups in totals', async () => {
  const oldest = await group(3 * day)
  const next = await group(2 * day)
  for (let i = 0; i < 18; i++) await group(day)
  await group(5 * minute)
  const orphan = await group(40 * minute, 'gone.pdf')
  await cleanupVisualReviews(workspace)
  expect(await fs.readdir(root)).toHaveLength(20)
  await expect(fs.stat(oldest)).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(fs.stat(orphan)).rejects.toMatchObject({ code: 'ENOENT' })
  expect(await fs.readdir(next)).toContain(marker)
})

it('evicts oldest by actual bytes even below 20 groups', async () => {
  const data = Buffer.alloc(1500 * 1024, 1)
  const folders: string[] = []
  for (let i = 0; i < 9; i++) folders.push(await group((10 - i) * 60 * minute, 'deck.pdf', [data, data, data, data]))
  await cleanupVisualReviews(workspace)
  expect(await fs.readdir(root)).toHaveLength(8)
  await expect(fs.stat(folders[0])).rejects.toMatchObject({ code: 'ENOENT' })
  expect(await fs.readdir(folders[1])).toContain(marker)
}, 15000)

it('preserves unmarked, invalid, mixed and replaced contents including hard links', async () => {
  const plain = path.join(root, randomUUID())
  await fs.mkdir(plain, { recursive: true })
  await fs.writeFile(path.join(plain, 'page-1.png'), png)
  await group(8 * day, 'deck.pdf', [png], 'my-folder')
  await group(8 * day, '../escape.pdf')
  const invalid = await group(8 * day)
  await fs.writeFile(path.join(invalid, marker), '{}')
  const extra = await group(8 * day)
  await fs.writeFile(path.join(extra, 'notes.txt'), 'user')
  const edited = await group(8 * day, 'deck.pdf', [png, png])
  await fs.writeFile(path.join(edited, 'page-2.png'), 'replacement')
  const shared = await group(8 * day)
  await fs.link(path.join(shared, 'page-1.png'), path.join(workspace, 'shared.png'))
  const before = await fs.readdir(root)
  await cleanupVisualReviews(workspace)
  expect(await fs.readdir(root)).toEqual(before)
  expect(await fs.readFile(path.join(extra, 'notes.txt'), 'utf8')).toBe('user')
  expect(await fs.readFile(path.join(edited, 'page-1.png'))).toEqual(png)
  expect(await fs.readFile(path.join(edited, 'page-2.png'), 'utf8')).toBe('replacement')
  expect(await fs.readdir(shared)).toContain('page-1.png')
})

it('refuses a symlink or junction at the root for writes and cleanup, even inside the workspace', async () => {
  const other = path.join(workspace, 'user')
  const target = await group(8 * day, 'deck.pdf', [png], randomUUID(), other)
  await fs.symlink(other, root, 'junction')
  await cleanupVisualReviews(workspace)
  await expect(startVisualReview(product(), 'example.pdf').save(1, png)).rejects.toThrow('Unsafe preview directory')
  expect(await fs.readdir(other)).toEqual([path.basename(target)])
  expect(await fs.readFile(path.join(target, 'page-1.png'))).toEqual(png)
})

it('skips linked UUID groups, nested junctions and linked artifacts without following them', async () => {
  const id = randomUUID()
  const target = await group(8 * day, 'deck.pdf', [png], id, temp)
  const nested = await group(8 * day)
  await fs.symlink(target, path.join(root, id), 'junction')
  await fs.symlink(target, path.join(nested, 'page-1-link'), 'junction')
  await fs.symlink(target, path.join(workspace, 'linked'), 'junction')
  const uncertain = await group(day, 'linked/missing.pdf')
  await cleanupVisualReviews(workspace)
  expect((await fs.lstat(path.join(root, id))).isSymbolicLink()).toBe(true)
  for (const dir of [target, nested, uncertain]) expect(await fs.readFile(path.join(dir, 'page-1.png'))).toEqual(png)
})

it('isolates cleanup failures from verification and retries on a later pass', async () => {
  const old = await group(8 * day)
  const review = startVisualReview(product(), 'deck.pdf')
  await review.save(1, png)
  const unlink = vi.spyOn(fs, 'unlink').mockRejectedValueOnce(Object.assign(new Error('busy'), { code: 'EBUSY' }))
  const result = payload(review.finish({ verified: true }))
  await vi.waitFor(() => expect(unlink).toHaveBeenCalled())
  expect(result.verified).toBe(true)
  expect(await fs.readdir(old)).toContain(marker)
  expect((await fs.stat(result.rendered_previews[0].path)).size).toBeGreaterThan(0)
  await cleanupVisualReviews(workspace)
  await expect(fs.stat(old)).rejects.toMatchObject({ code: 'ENOENT' })
})

it('resumes after a partial cleanup when a file was busy', async () => {
  const folder = await group(8 * day, 'deck.pdf', [png, png])
  const normal = fs.unlink
  const unlink = vi
    .spyOn(fs, 'unlink')
    .mockImplementationOnce(normal)
    .mockRejectedValueOnce(Object.assign(new Error('busy'), { code: 'EBUSY' }))
  await cleanupVisualReviews(workspace)
  unlink.mockRestore()
  expect((await fs.readdir(folder)).sort()).toEqual([marker, 'page-2.png'])
  await cleanupVisualReviews(workspace)
  await expect(fs.stat(folder)).rejects.toMatchObject({ code: 'ENOENT' })
})

it('survives concurrent empty-root removal during the first preview write', async () => {
  const stale = await group(8 * day)
  const mkdir = fs.mkdir
  let raced = false
  vi.spyOn(fs, 'mkdir').mockImplementation(async (target, options) => {
    if (!raced && path.dirname(String(target)) === root) {
      raced = true
      await cleanupVisualReviews(workspace)
      await expect(fs.stat(stale)).rejects.toMatchObject({ code: 'ENOENT' })
      await expect(fs.stat(root)).rejects.toMatchObject({ code: 'ENOENT' })
    }
    return mkdir(target, options)
  })
  const review = startVisualReview(product(), 'deck.pdf')
  await review.save(1, png)
  expect(raced).toBe(true)
  expect((await fs.stat(payload(review.finish({})).rendered_previews[0].path)).size).toBeGreaterThan(0)
})

it('rejects an unsafe preview label before creating any workspace files', async () => {
  await expect(startVisualReview(product(), 'deck.pdf').save('../outside', png)).rejects.toThrow('Invalid preview page')
  expect(await fs.readdir(workspace)).toEqual(['deck.pdf'])
})

it('reclaims a real saved group after restart only once its original disappears and protection ends', async () => {
  const review = startVisualReview(product(), 'deck.pdf')
  await review.save(1, png)
  const file = payload(review.finish({})).rendered_previews[0].path
  await cleanupVisualReviews(workspace)
  vi.resetModules()
  const restarted = await import('../assistantVisualPreviewStore')
  const now = Date.now()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 31 * minute)
  await restarted.cleanupVisualReviews(workspace)
  expect((await fs.stat(file)).size).toBeGreaterThan(0)
  await fs.unlink(path.join(workspace, 'deck.pdf'))
  clock.mockReturnValue(now + 32 * minute)
  await restarted.cleanupVisualReviews(workspace)
  await expect(fs.stat(root)).rejects.toMatchObject({ code: 'ENOENT' })
})

it('rejects junctions in place of the manifest or a listed page', async () => {
  const outside = path.join(temp, 'outside')
  await fs.mkdir(outside)
  await fs.writeFile(path.join(outside, 'notes.txt'), 'user')
  for (const name of [marker, 'page-1.png']) {
    const folder = await group(8 * day)
    const file = path.join(folder, name)
    await fs.unlink(file)
    await fs.symlink(outside, file, 'junction')
    await cleanupVisualReviews(workspace)
    expect((await fs.lstat(file)).isSymbolicLink()).toBe(true)
    expect(await fs.readdir(folder)).toHaveLength(2)
  }
  expect(await fs.readFile(path.join(outside, 'notes.txt'), 'utf8')).toBe('user')
})
