import { type BigIntStats, constants } from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { VisionOcrError } from './visionOcrError'
import { getVisionOcrAccountGeneration } from './visionOcrLifecycle'

export type VisionUploadPolicy = {
  offlineOnly?: boolean
  uploadAllowed: boolean
  workspaceRoots: readonly string[]
  rootIdentities?: ReadonlyMap<string, string>
  attachmentRoot?: string
  turnAttachments?: ReadonlyMap<string, string>
  broadRoots?: readonly string[]
}

const MAX_FILE_BYTES = 100 * 1024 * 1024
const pending = new Map<string, { session: string; accountGen: number; identity: string; expires: number }>()

function isInside(root: string, file: string) {
  const relative = path.relative(root, file)
  return relative !== '' && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)
}

function identity(stat: BigIntStats) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs, stat.nlink].join(':')
}

export async function recordVisionAttachment(session: string, file: string) {
  const accountGen = getVisionOcrAccountGeneration()
  const stat = await fs.lstat(file, { bigint: true })
  if (!stat.isFile() || stat.nlink !== 1n) return
  for (const [name, receipt] of pending) if (receipt.expires <= Date.now()) pending.delete(name)
  if (pending.size >= 2000) pending.delete(pending.keys().next().value!)
  pending.set(path.resolve(file), { session, accountGen, identity: identity(stat), expires: Date.now() + 30 * 60_000 })
}

export function takeVisionAttachments(session: string, userPrompt: string) {
  const files = new Map<string, string>()
  const references = new Set(userPrompt.split(/\r?\n/).map((line) => line.replace(/^- /, '').trim()))
  for (const [file, receipt] of pending) {
    if (receipt.expires <= Date.now() || receipt.accountGen !== getVisionOcrAccountGeneration()) pending.delete(file)
    else if (receipt.session === session && references.has(file)) {
      files.set(file, receipt.identity)
      pending.delete(file)
    }
  }
  return files
}

export function clearPendingVisionAttachments(session?: string) {
  for (const [file, receipt] of pending) if (!session || receipt.session === session) pending.delete(file)
}

export function visionFileFormat(bytes: Buffer) {
  if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'png'
  if (bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))) return 'jpeg'
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'webp'
  if (bytes.toString('ascii', 0, 5) === '%PDF-') return 'pdf'
  if (['II*\0', 'MM\0*'].includes(bytes.toString('latin1', 0, 4))) return 'tiff'
  if (['GIF87a', 'GIF89a'].includes(bytes.toString('ascii', 0, 6))) return 'gif'
  return undefined
}

async function canonical(root: string) {
  return fs.realpath(root).catch(() => path.resolve(root))
}

async function authorize(file: string, real: string, stat: BigIntStats, policy: VisionUploadPolicy) {
  const attachments = policy.attachmentRoot && path.resolve(policy.attachmentRoot)
  if (attachments && (isInside(attachments, file) || policy.turnAttachments?.has(file))) {
    if (
      isInside(attachments, file) &&
      policy.turnAttachments?.get(file) === identity(stat) &&
      isInside(await fs.realpath(attachments), real)
    )
      return
    throw new VisionOcrError('upload_denied')
  }
  const broad = policy.broadRoots ?? [
    os.homedir(),
    os.tmpdir(),
    ...['Desktop', 'Documents', 'Downloads'].map((dir) => path.join(os.homedir(), dir))
  ]
  const blocked = await Promise.all(broad.map(canonical))
  for (const root of policy.workspaceRoots) {
    const local = path.resolve(root)
    if (!isInside(local, file)) continue
    const resolved = await fs.realpath(local)
    if (policy.rootIdentities && path.relative(policy.rootIdentities.get(local) || '.', resolved) !== '') continue
    if (!isInside(resolved, real) || resolved === path.parse(resolved).root) continue
    if (blocked.some((dir) => path.relative(dir, resolved) === '' || (isInside(resolved, dir) && isInside(dir, real))))
      continue
    if (
      path
        .relative(resolved, real)
        .split(path.sep)
        .some((part) => part.toLowerCase() === '.zen-ai')
    )
      continue
    return
  }
  throw new VisionOcrError('upload_denied')
}

/** Read and check the same open descriptor even if a path component changes. */
export async function readAuthorizedVisionFile(
  file: string,
  policy: VisionUploadPolicy,
  signal?: AbortSignal,
  options?: { readContent?: boolean; maxBytes?: number; rejectLinks?: boolean }
) {
  signal?.throwIfAborted()
  if (!policy.uploadAllowed || policy.offlineOnly) throw new VisionOcrError('upload_denied')
  if (typeof file !== 'string' || !path.isAbsolute(file) || file.includes('\0'))
    throw new VisionOcrError('invalid_file')
  const requested = path.resolve(file)
  if (
    !policy.turnAttachments?.has(requested) &&
    !policy.workspaceRoots.some((root) => isInside(path.resolve(root), requested))
  )
    throw new VisionOcrError('upload_denied')
  try {
    const checkParents = async () => {
      if (!options?.rejectLinks) return
      for (let dir = path.dirname(requested); dir !== path.dirname(dir); dir = path.dirname(dir)) {
        if ((await fs.lstat(dir)).isSymbolicLink()) throw new VisionOcrError('upload_denied')
      }
    }
    await checkParents()
    const before = await fs.lstat(requested, { bigint: true })
    if (!before.isFile() || before.nlink !== 1n) throw new VisionOcrError('upload_denied')
    const fd = await fs.open(requested, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    try {
      const opened = await fd.stat({ bigint: true })
      const real = await fs.realpath(requested)
      const validate = async () => {
        await checkParents()
        if (
          identity(before) !== identity(await fd.stat({ bigint: true })) ||
          identity(before) !== identity(await fs.lstat(requested, { bigint: true })) ||
          identity(before) !== identity(await fs.stat(real, { bigint: true })) ||
          real !== (await fs.realpath(requested))
        )
          throw new VisionOcrError('file_changed')
      }
      if (!opened.isFile() || identity(opened) !== identity(before)) throw new VisionOcrError('file_changed')
      await authorize(requested, real, opened, policy)
      if (opened.size > BigInt(Math.min(options?.maxBytes ?? MAX_FILE_BYTES, MAX_FILE_BYTES)))
        throw new VisionOcrError('payload_too_large')
      if (opened.size < 12n) throw new VisionOcrError('invalid_file')
      await validate()
      const header = Buffer.alloc(12)
      await fd.read(header, 0, header.length, 0)
      const format = visionFileFormat(header)
      if (!format) throw new VisionOcrError('invalid_file')
      if (options?.readContent === false) {
        await validate()
        signal?.throwIfAborted()
        return { bytes: Buffer.alloc(0), format }
      }
      const bytes = Buffer.alloc(Number(opened.size))
      for (let offset = 0; offset < bytes.length; ) {
        signal?.throwIfAborted()
        const { bytesRead } = await fd.read(bytes, offset, Math.min(bytes.length - offset, 1024 * 1024), offset)
        if (!bytesRead) throw new VisionOcrError('file_changed')
        offset += bytesRead
      }
      await validate()
      if (visionFileFormat(bytes) !== format) throw new VisionOcrError('file_changed')
      signal?.throwIfAborted()
      return options?.rejectLinks ? { bytes, format, identity: identity(opened) } : { bytes, format }
    } finally {
      await fd.close()
    }
  } catch (error) {
    signal?.throwIfAborted()
    if (error instanceof VisionOcrError) throw error
    throw new VisionOcrError('invalid_file')
  }
}
