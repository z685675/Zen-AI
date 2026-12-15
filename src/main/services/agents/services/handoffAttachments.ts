import fs from 'node:fs/promises'
import path from 'node:path'

export type HandoffAttachmentInput = {
  path: string
  name?: string
}

export type CopiedHandoffAttachment = {
  name: string
  relativePath: string
  workspacePath: string
}

export type HandoffAttachmentCopyResult = {
  copied: CopiedHandoffAttachment[]
  failed: Array<{ name: string; reason: string }>
}

const MAX_FILES = 20
const MAX_FILE_BYTES = 100 * 1024 * 1024
const SUBDIR = 'handoff-attachments'

function sanitizeFileName(raw: string | undefined, sourcePath: string): string {
  const fallback = path.basename(sourcePath) || 'attachment'
  const normalized = (raw || fallback).trim().replace(/\\/g, '/')
  const base = path.posix.basename(normalized)
  const cleaned = base
    .replace(/[\p{Cc}\p{Cf}:*?"<>|]/gu, '_')
    .replace(/^\.+/, '')
    .trim()
  if (!cleaned || /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(cleaned)) {
    const ext = path
      .extname(fallback)
      .replace(/[^\w.-]/g, '')
      .slice(0, 16)
    return `attachment${ext}`
  }
  return cleaned.slice(0, 180)
}

const MAX_TOTAL_BYTES = 300 * 1024 * 1024
function inside(root: string, file: string) {
  const relative = path.relative(root, file)
  return relative !== '' && !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep)
}
async function verifiedTarget(root: string) {
  const target = path.join(root, SUBDIR)
  const stat = await fs.lstat(target)
  if (stat.isSymbolicLink() || !stat.isDirectory() || (await fs.realpath(target)) !== target)
    throw new Error('Unsafe handoff directory')
  return target
}
async function copyUnique(root: string, source: string, fileName: string, size: number) {
  const ext = path.extname(fileName)
  const stem = fileName.slice(0, fileName.length - ext.length)
  for (let i = 1; i <= 999; i++) {
    const name = i === 1 ? fileName : stem + '-' + i + ext
    const fullPath = path.join(await verifiedTarget(root), name)
    try {
      await fs.copyFile(source, fullPath, fs.constants.COPYFILE_EXCL)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue
      throw error
    }
    try {
      await verifiedTarget(root)
      const stat = await fs.lstat(fullPath)
      if (!stat.isFile() || stat.size !== size) throw new Error('Attachment changed during copy')
      return { name, fullPath }
    } catch (error) {
      await verifiedTarget(root)
      await fs.unlink(fullPath).catch(() => undefined)
      throw error
    }
  }
  throw new Error('Too many conflicting attachments')
}

export function validateHandoffAttachmentsInput(input: unknown): HandoffAttachmentInput[] | undefined {
  if (!Array.isArray(input) || input.length === 0 || input.length > MAX_FILES) return undefined
  const result: HandoffAttachmentInput[] = []
  for (const entry of input) {
    if (!entry || typeof entry !== 'object' || !('path' in entry)) return undefined
    const filePath = (entry as { path: unknown }).path
    const name = (entry as { name?: unknown }).name
    if (typeof filePath !== 'string' || !filePath.trim() || filePath.length > 4096) return undefined
    if (name !== undefined && (typeof name !== 'string' || name.length > 512)) return undefined
    result.push({ path: filePath, name })
  }
  return result
}

export async function copyHandoffAttachmentsToWorkspace(
  workspaceRoot: string,
  items: HandoffAttachmentInput[],
  managedDirectory: string
): Promise<HandoffAttachmentCopyResult> {
  const result: HandoffAttachmentCopyResult = { copied: [], failed: [] }
  if (!workspaceRoot || !items.length) return result

  let root: string
  let managed: string
  let totalBytes = 0
  try {
    root = await fs.realpath(workspaceRoot)
    managed = await fs.realpath(managedDirectory)
    await fs.mkdir(path.join(root, SUBDIR), { recursive: true })
    await verifiedTarget(root)
  } catch {
    return {
      copied: [],
      failed: items.map((item) => ({ name: sanitizeFileName(item.name, item.path), reason: 'unsafe_directory' }))
    }
  }

  for (const item of items.slice(0, MAX_FILES)) {
    const displayName = sanitizeFileName(item.name, item.path)
    try {
      if (
        !path.isAbsolute(item.path) ||
        /^[\\/]{2}/.test(item.path) ||
        !inside(path.resolve(managedDirectory), path.resolve(item.path))
      ) {
        result.failed.push({ name: displayName, reason: 'invalid_path' })
        continue
      }
      const realSource = await fs.realpath(item.path)
      const stat = await fs.lstat(item.path)
      if (!inside(managed, realSource) || stat.isSymbolicLink() || stat.nlink > 1) {
        result.failed.push({ name: displayName, reason: 'invalid_path' })
        continue
      }
      if (!stat.isFile()) {
        result.failed.push({ name: displayName, reason: 'not_a_file' })
        continue
      }
      if (stat.size > MAX_FILE_BYTES || totalBytes + stat.size > MAX_TOTAL_BYTES) {
        result.failed.push({ name: displayName, reason: 'too_large' })
        continue
      }
      const allocated = await copyUnique(root, realSource, displayName, stat.size)
      totalBytes += stat.size
      result.copied.push({
        name: allocated.name,
        relativePath: `${SUBDIR}/${allocated.name}`,
        workspacePath: allocated.fullPath
      })
    } catch {
      result.failed.push({ name: displayName, reason: 'copy_failed' })
    }
  }

  return result
}
