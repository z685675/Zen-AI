import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'

import { loggerService } from '@logger'
import * as z from 'zod'

import { writeAssistantOutput } from './assistantFileSafety'
import type { AssistantProductOptions } from './assistantProductTools'

const logger = loggerService.withContext('AssistantVisualReview')
const MARKER = '.zen-verify-meta.json'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const PROTECTED = 30 * 60_000
const RETENTION = 7 * 24 * 60 * 60_000
const MAX_GROUPS = 20
const MAX_BYTES = 50 * 1024 * 1024
const PAGE = /^page-[a-zA-Z0-9_-]{1,48}(?: \(\d+\))?\.png$/
const manifest = z
  .object({
    schemaVersion: z.literal(1),
    id: z.string().regex(UUID),
    createdAt: z.number().int().positive(),
    artifact: z.string().min(1).max(4096).nullable(),
    pages: z
      .array(z.object({ name: z.string().regex(PAGE), sha256: z.string().regex(/^[a-f0-9]{64}$/) }).strict())
      .max(4)
  })
  .strict()
type Metadata = z.infer<typeof manifest>

// The MCP context retains product across turns. Never expire a live context's
// previews on a timer, even after finish() returns paths to the model.
const active = new Set<string>()
const owners = new WeakMap<object, Set<string>>()
const retired = new FinalizationRegistry<Set<string>>((ids) => {
  for (const id of ids) active.delete(id)
})
function protect(product: AssistantProductOptions, id: string) {
  let ids = owners.get(product)
  if (!ids) {
    ids = new Set()
    owners.set(product, ids)
    retired.register(product, ids)
  }
  ids.add(id)
  active.add(id)
}

function digest(data: Buffer) {
  return createHash('sha256').update(data).digest('hex')
}

function relativeArtifact(workspace: string, file: string) {
  const relative = path.relative(workspace, path.resolve(workspace, file))
  if (!relative || path.isAbsolute(relative) || relative.length > 4096) return null
  const parts = relative.split(path.sep)
  if (parts.some((part) => !part || part.trimEnd().endsWith('.') || part.includes('\0') || /[:\\]/.test(part)))
    return null
  return parts.join('/')
}

function warn(error: unknown) {
  const code = (error as NodeJS.ErrnoException)?.code
  logger.warn('Skipped visual preview maintenance', { code: code ?? 'invalid-entry' })
}

async function directory(folder: string) {
  const stat = await fs.lstat(folder)
  if (!stat.isDirectory() || stat.isSymbolicLink() || (await fs.realpath(folder)) !== folder)
    throw new Error('Unsafe preview directory')
}

async function rootOf(workspace: string, create = false) {
  const base = await fs.lstat(workspace)
  if (!base.isDirectory() || base.isSymbolicLink()) throw new Error('Unsafe preview workspace')
  const root = path.join(await fs.realpath(workspace), '.zen-verify')
  if (create)
    await fs.mkdir(root, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error
    })
  await directory(root)
  return root
}

async function regular(file: string, limit: number) {
  const stat = await fs.lstat(file)
  if (
    !stat.isFile() ||
    stat.isSymbolicLink() ||
    stat.nlink !== 1 ||
    stat.size > limit ||
    (await fs.realpath(file)) !== file
  )
    throw new Error('Unsafe preview file')
  return stat
}

export function visualPreviewStore(product: AssistantProductOptions, file: string) {
  const workspace = path.resolve(product.workspace)
  const id = randomUUID()
  let folder: string | undefined
  const meta: Metadata = {
    schemaVersion: 1,
    id,
    createdAt: Date.now(),
    artifact: relativeArtifact(workspace, file),
    pages: []
  }
  let previous: string
  async function update() {
    if (!folder) return
    await directory(folder)
    const marker = path.join(folder, MARKER)
    const before = await regular(marker, 32 * 1024)
    const handle = await fs.open(marker, 'r+')
    try {
      const current = await handle.stat()
      if (
        before.dev !== current.dev ||
        before.ino !== current.ino ||
        current.nlink !== 1 ||
        (await handle.readFile('utf8')) !== previous
      )
        throw new Error('Preview marker changed')
      const data = Buffer.from(JSON.stringify(meta))
      const { bytesWritten } = await handle.write(data, 0, data.length, 0)
      if (bytesWritten !== data.length) throw new Error('Incomplete preview marker')
      await handle.truncate(data.length)
      previous = data.toString()
    } finally {
      await handle.close()
    }
  }
  async function save(page: number | string, data: Buffer, signal?: AbortSignal) {
    const name = 'page-' + page + '.png'
    if (!PAGE.test(name)) throw new Error('Invalid preview page')
    if (!folder) {
      protect(product, id)
      // A sweep may remove the empty root just before mkdir. Once the child
      // exists, non-recursive rmdir can no longer remove its parent.
      const create = async () => {
        const target = path.join(await rootOf(workspace, true), id)
        await fs.mkdir(target, { mode: 0o700 })
        return target
      }
      const target = await create().catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error
        return create()
      })
      await directory(target)
      meta.createdAt = Date.now()
      previous = JSON.stringify(meta)
      await fs.writeFile(path.join(target, MARKER), previous, { flag: 'wx', mode: 0o600 })
      folder = target
    }
    if (path.dirname(folder) !== (await rootOf(workspace))) throw new Error('Preview workspace changed')
    await directory(folder)
    const saved = await writeAssistantOutput(path.join(folder, name), data, [workspace], { signal })
    meta.pages.push({ name: path.basename(saved.path), sha256: digest(data) })
    await update()
    return saved
  }
  async function bindArtifact(saved: string) {
    meta.artifact = relativeArtifact(workspace, saved)
    await update().catch(warn)
  }
  return { save, bindArtifact }
}

async function inspect(root: string, id: string) {
  const folder = path.join(root, id)
  await directory(folder)
  const marker = path.join(folder, MARKER)
  const stat = await regular(marker, 32 * 1024)
  const text = await fs.readFile(marker, 'utf8')
  const meta = manifest.parse(JSON.parse(text))
  if (meta.id !== id || (meta.artifact && relativeArtifact(path.dirname(root), meta.artifact) !== meta.artifact))
    throw new Error('Invalid preview marker')
  const entries = await fs.readdir(folder)
  const expected = new Set([MARKER, ...meta.pages.map((p) => p.name)])
  if (
    expected.size !== meta.pages.length + 1 ||
    !entries.includes(MARKER) ||
    entries.some((name) => !expected.has(name))
  )
    throw new Error('Unexpected preview contents')
  // A previous unlink may have stopped on a busy file. Only account for
  // surviving entries and never infer ownership of newly added files.
  const pages = meta.pages.filter((page) => entries.includes(page.name))
  let bytes = stat.size
  for (const page of pages) bytes += (await regular(path.join(folder, page.name), 1536 * 1024)).size
  return { folder, meta, pages, bytes, text }
}
type Group = Awaited<ReturnType<typeof inspect>>

async function orphaned(workspace: string, artifact: string | null) {
  if (!artifact) return false
  let target = workspace
  const parts = artifact.split('/')
  try {
    for (const [index, part] of parts.entries()) {
      target = path.join(target, part)
      if (index === parts.length - 1) await fs.lstat(target)
      else await directory(target)
    }
    return false
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
  }
}

async function removeGroup(root: string, group: Group) {
  const { meta, folder } = group
  await directory(root)
  const latest = await inspect(root, meta.id)
  if (active.has(meta.id) || latest.text !== group.text || latest.pages.length !== group.pages.length) return false
  // Never recursively delete a workspace directory. Refuse the whole group
  // before unlinking anything if even one preview was edited or replaced.
  const files: Array<{ file: string; stat: Awaited<ReturnType<typeof regular>> }> = []
  for (const page of group.pages) {
    const file = path.join(folder, page.name)
    const stat = await regular(file, 1536 * 1024)
    if (digest(await fs.readFile(file)) !== page.sha256) return false
    files.push({ file, stat })
  }
  const marker = path.join(folder, MARKER)
  files.push({ file: marker, stat: await regular(marker, 32 * 1024) })
  if ((await fs.readFile(marker, 'utf8')) !== group.text) return false
  for (const { file, stat } of files) {
    await directory(root)
    await directory(folder)
    const current = await regular(file, stat.size)
    if (
      current.dev !== stat.dev ||
      current.ino !== stat.ino ||
      current.ctimeMs !== stat.ctimeMs ||
      current.size !== stat.size
    )
      return false
    await fs.unlink(file)
  }
  await directory(root)
  await directory(folder)
  await fs.rmdir(folder)
  return true
}

async function sweep(workspace: string) {
  const root = await rootOf(workspace)
  const now = Date.now()
  const groups: Group[] = []
  for (const id of await fs.readdir(root)) {
    if (!UUID.test(id)) continue
    try {
      groups.push(await inspect(root, id))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') warn(error)
    }
  }
  let count = groups.length
  let bytes = groups.reduce((sum, g) => sum + g.bytes, 0)
  const eligible = groups
    .filter(({ meta }) => !active.has(meta.id) && now - meta.createdAt >= PROTECTED)
    .sort((a, b) => a.meta.createdAt - b.meta.createdAt)
  const keep: Group[] = []
  async function discard(group: Group) {
    if (await removeGroup(root, group).catch(warn)) {
      count--
      bytes -= group.bytes
    }
  }
  for (const group of eligible) {
    if (await orphaned(path.dirname(root), group.meta.artifact)) await discard(group)
    else keep.push(group)
  }
  for (const group of keep) {
    if (now - group.meta.createdAt < RETENTION && count <= MAX_GROUPS && bytes <= MAX_BYTES) break
    await discard(group)
  }
  if (groups.length && !count) {
    await directory(root)
    await fs.rmdir(root)
  }
}

// Merge overlapping finishes into one trailing pass per workspace. The scan
// runs outside the delivery path, and never races another scan of this root.
const pending = new Map<string, { again: boolean; task: Promise<void> }>()
export function cleanupVisualReviews(workspace: string) {
  const resolved = path.resolve(workspace)
  const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved
  const current = pending.get(key)
  if (current) {
    current.again = true
    return current.task
  }
  const entry = { again: false, task: Promise.resolve() }
  pending.set(key, entry)
  entry.task = (async () => {
    try {
      do {
        entry.again = false
        await sweep(resolved).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT' && error.code !== 'ENOTEMPTY') warn(error)
        })
      } while (entry.again)
    } finally {
      pending.delete(key)
    }
  })()
  return entry.task
}
