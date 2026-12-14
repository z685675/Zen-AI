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

async function allocateUniquePath(dir: string, fileName: string): Promise<{ name: string; fullPath: string }> {
  const ext = path.extname(fileName)
  const stem = ext ? fileName.slice(0, -ext.length) : fileName
  for (let i = 1; i <= 999; i++) {
    const candidateName = i === 1 ? fileName : `${stem}-${i}${ext}`
    const fullPath = path.join(dir, candidateName)
    try {
      await fs.access(fullPath)
    } catch {
      return { name: candidateName, fullPath }
    }
  }
  const uniqueName = `${stem}-${Date.now()}${ext}`
  return { name: uniqueName, fullPath: path.join(dir, uniqueName) }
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
  items: HandoffAttachmentInput[]
): Promise<HandoffAttachmentCopyResult> {
  const result: HandoffAttachmentCopyResult = { copied: [], failed: [] }
  if (!workspaceRoot || !items.length) return result

  const targetDir = path.join(path.resolve(workspaceRoot), SUBDIR)
  await fs.mkdir(targetDir, { recursive: true })

  for (const item of items.slice(0, MAX_FILES)) {
    const displayName = sanitizeFileName(item.name, item.path)
    try {
      if (!path.isAbsolute(item.path)) {
        result.failed.push({ name: displayName, reason: 'invalid_path' })
        continue
      }
      const realSource = await fs.realpath(item.path)
      const stat = await fs.stat(realSource)
      if (!stat.isFile()) {
        result.failed.push({ name: displayName, reason: 'not_a_file' })
        continue
      }
      if (stat.size > MAX_FILE_BYTES) {
        result.failed.push({ name: displayName, reason: 'too_large' })
        continue
      }
      const allocated = await allocateUniquePath(targetDir, displayName)
      await fs.copyFile(realSource, allocated.fullPath)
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
