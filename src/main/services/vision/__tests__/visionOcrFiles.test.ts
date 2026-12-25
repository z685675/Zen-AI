import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { readAuthorizedVisionFile, recordVisionAttachment, takeVisionAttachments } from '../visionOcrFiles'

vi.unmock('node:fs')
vi.unmock('node:fs/promises')
vi.unmock('node:path')
vi.unmock('node:os')
let root: string
const png = Buffer.from('89504e470d0a1a0a11223344', 'hex')

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'zen-vision-ocr-'))
})
afterEach(async () => {
  vi.restoreAllMocks()
  await fs.rm(root, { recursive: true, force: true })
})

describe('file egress authorization', () => {
  it('allows a narrow authorized workspace but rejects broad directories and offline accurate requests', async () => {
    const desktop = path.join(root, 'Desktop')
    const workspace = path.join(desktop, 'work')
    await fs.mkdir(workspace, { recursive: true })
    const file = path.join(workspace, 'page.png')
    await fs.writeFile(file, png)
    const policy = { uploadAllowed: true, workspaceRoots: [workspace], broadRoots: [desktop] }
    expect(await readAuthorizedVisionFile(file, policy)).toEqual({ bytes: png, format: 'png' })
    for (const denied of [
      { ...policy, workspaceRoots: [desktop] },
      { ...policy, workspaceRoots: [root] },
      { ...policy, offlineOnly: true, mode: 'accurate' },
      { ...policy, uploadAllowed: false }
    ])
      await expect(readAuthorizedVisionFile(file, denied)).rejects.toMatchObject({ code: 'upload_denied' })
    await fs.writeFile(file, 'this is not a png')
    await expect(readAuthorizedVisionFile(file, policy)).rejects.toMatchObject({ code: 'invalid_file' })
  })

  it('requires a same-turn attachment receipt even inside an authorized workspace', async () => {
    const attachmentRoot = path.join(root, '.zen-ai', 'ui-attachments', 'current')
    await fs.mkdir(attachmentRoot, { recursive: true })
    const file = path.join(attachmentRoot, 'page.png')
    await fs.writeFile(file, png)
    const policy = { uploadAllowed: true, workspaceRoots: [root], attachmentRoot, broadRoots: [] }
    await expect(readAuthorizedVisionFile(file, policy)).rejects.toMatchObject({ code: 'upload_denied' })
    await recordVisionAttachment('current', file)
    expect(takeVisionAttachments('other', file).size).toBe(0)
    expect(takeVisionAttachments('current', 'no matching file').size).toBe(0)
    const turnAttachments = takeVisionAttachments('current', file)
    expect(takeVisionAttachments('current', file).size).toBe(0)
    expect(await readAuthorizedVisionFile(file, { ...policy, turnAttachments })).toMatchObject({ bytes: png })
    await fs.writeFile(file, Buffer.concat([png, png]))
    await expect(readAuthorizedVisionFile(file, { ...policy, turnAttachments })).rejects.toMatchObject({
      code: 'upload_denied'
    })
  })

  it('rejects directory links that escape the workspace', async () => {
    const workspace = path.join(root, 'work')
    const outside = path.join(root, 'outside')
    await fs.mkdir(workspace)
    await fs.mkdir(outside)
    await fs.writeFile(path.join(outside, 'page.png'), png)
    const link = path.join(workspace, 'linked')
    await fs.symlink(outside, link, process.platform === 'win32' ? 'junction' : 'dir')
    await expect(
      readAuthorizedVisionFile(path.join(link, 'page.png'), {
        uploadAllowed: true,
        workspaceRoots: [workspace],
        broadRoots: []
      })
    ).rejects.toMatchObject({ code: 'upload_denied' })
  })

  it('detects a file mutated after its descriptor has been read', async () => {
    const file = path.join(root, 'page.png')
    await fs.writeFile(file, png)
    const open = fs.open.bind(fs)
    const close = vi.fn()
    vi.spyOn(fs, 'open').mockImplementationOnce(async (...args) => {
      const fd = await open(...args)
      const read = fd.read.bind(fd)
      const release = fd.close.bind(fd)
      vi.spyOn(fd, 'read').mockImplementation(async (...params: [Buffer, number, number, number]) => {
        const result = await read(...params)
        await fs.appendFile(file, 'changed')
        return result
      })
      vi.spyOn(fd, 'close').mockImplementation(async () => {
        close()
        await release()
      })
      return fd
    })
    await expect(
      readAuthorizedVisionFile(file, { uploadAllowed: true, workspaceRoots: [root], broadRoots: [] })
    ).rejects.toMatchObject({ code: 'file_changed' })
    expect(close).toHaveBeenCalledOnce()
  })
})
