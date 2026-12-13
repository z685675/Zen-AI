import { createHash, randomUUID } from 'node:crypto'
import type { Stats } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'

import { assertSafeOutput } from '@main/mcpServers/assistantFileSafety'

const allowed = /\.(?:dxf|glb|ifc|pptx|xlsx|docx|pdf|html?|svg|csv|md|txt|png|jpe?g|webp)$/i
const skip =
  /^(?:[.~$]|node_modules$|__pycache__$|(?:tmp|temp|cache|inputs?|attachments?|backups?|_preview|ref-assets)$)|(?:[._~-](?:bak|part|temp|tmp|backup|partial|preview))\./i
type Candidate = { file: string; size: number; stamp: number; ino: number }
async function scan(root: string, limit: number) {
  const files = new Map<string, Candidate>()
  const deadline = Date.now() + limit
  let visited = 0
  async function walk(dir: string, depth: number) {
    if (depth > 5) return
    const handle = await fs.opendir(dir)
    for await (const entry of handle) {
      if (++visited > 3000 || Date.now() > deadline) throw new Error('Recovery scan limit')
      if (skip.test(entry.name) || entry.isSymbolicLink()) continue
      const file = path.join(dir, entry.name)
      if (entry.isDirectory()) await walk(file, depth + 1)
      if (!entry.isFile() || !allowed.test(entry.name)) continue
      const stat = await fs.lstat(file)
      if (stat.isFile() && stat.nlink === 1)
        files.set(file, { file, size: stat.size, stamp: stat.mtimeMs, ino: stat.ino })
    }
  }
  await walk(root, 0)
  return files
}

async function valid(item: Candidate, root: string) {
  const { file, size } = item
  if (size <= 0 || size > 32 * 1024 * 1024) return false
  await assertSafeOutput(file, [root])
  if (/\.(?:docx|pptx|xlsx|pdf|txt|csv|md)$/i.test(file)) {
    const { verifyPresentedOutput } = await import('@main/mcpServers/assistantDeliveryValidation')
    const result = await verifyPresentedOutput(file, size, { renderValidation: 'skip' })
    if (!result.verification?.passed) return false
  } else if (/\.(?:html?|svg)$/i.test(file)) {
    const content = await fs.readFile(file, 'utf8')
    if (/\.svg$/i.test(file)) {
      if (!/<svg\b/i.test(content) || !/<\/svg\s*>/i.test(content)) return false
    } else if (
      !/<(?:html|body|main|div|canvas|section)\b/i.test(content) ||
      !/<\/(?:html|body|main|div|canvas|section|script)\s*>\s*$/i.test(content)
    )
      return false
  } else if (/\.glb$/i.test(file)) {
    const b = await fs.readFile(file)
    if (
      size < 24 ||
      b.readUInt32LE(0) !== 0x46546c67 ||
      b.readUInt32LE(4) !== 2 ||
      b.readUInt32LE(8) !== size ||
      b.readUInt32LE(16) !== 0x4e4f534a
    )
      return false
    const len = b.readUInt32LE(12)
    if (!len || len % 4 || 20 + len > size || JSON.parse(b.toString('utf8', 20, 20 + len))?.asset?.version !== '2.0')
      return false
  } else if (/\.dxf$/i.test(file)) {
    const text = (await fs.readFile(file, 'latin1')).replace(/\r\n?/g, '\n').trim()
    if (!/(?:^|\n)[ \t]*0\s+SECTION\s+2\s+\w+/i.test(text) || !/\n[ \t]*0\s+ENDSEC\s+0\s+EOF$/i.test(text)) return false
  } else if (/\.ifc$/i.test(file)) {
    if (
      !/^\s*ISO-10303-21;\s*HEADER;[\s\S]+?ENDSEC;\s*DATA;[\s\S]+?ENDSEC;\s*END-ISO-10303-21;\s*$/i.test(
        await fs.readFile(file, 'latin1')
      )
    )
      return false
  } else {
    const sharp = (await import('sharp')).default
    await sharp(file, { limitInputPixels: 40000000 }).resize(16).toBuffer()
  }
  return unchanged(item, await fs.lstat(file))
}

function newestFirst(a: Candidate, b: Candidate) {
  return (
    b.stamp - a.stamp || path.basename(a.file).length - path.basename(b.file).length || a.file.localeCompare(b.file)
  )
}

function unchanged(row: Candidate, stat: Stats) {
  return (
    stat.isFile() && stat.nlink === 1 && stat.ino === row.ino && stat.size === row.size && stat.mtimeMs === row.stamp
  )
}

async function digestIfUnchanged(row: Candidate) {
  const handle = await fs.open(row.file, 'r')
  try {
    if (!unchanged(row, await handle.stat())) return
    const hash = createHash('sha256')
    for await (const chunk of handle.createReadStream({ end: row.size - 1, autoClose: false })) hash.update(chunk)
    return unchanged(row, await fs.lstat(row.file)) ? hash.digest('hex') : undefined
  } finally {
    await handle.close()
  }
}

// Only read files with a possible twin. Never trust a digest from a previous recovery.
async function uniqueOutputs(rows: Candidate[]) {
  const group = (row: Candidate) => path.extname(row.file).toLowerCase() + ':' + row.size
  const counts = new Map<string, number>()
  for (const row of rows) counts.set(group(row), (counts.get(group(row)) ?? 0) + 1)
  const seen = new Set<string>()
  const result: Candidate[] = []
  for (const row of rows.sort(newestFirst)) {
    const key = group(row)
    if (counts.get(key) !== 1) {
      const digest = await digestIfUnchanged(row).catch(() => undefined)
      if (!digest || seen.has(key + ':' + digest)) continue
      seen.add(key + ':' + digest)
    }
    result.push(row)
  }
  return result.map((row) => row.file)
}

function manifest(directory: string, session: string) {
  return path.join(directory, createHash('sha256').update(session).digest('hex'), 'recovered.json')
}

export async function readRecovered(directory: string, session: string, root: string): Promise<string[]> {
  const rows: Candidate[] = await fs
    .readFile(manifest(directory, session), 'utf8')
    .then((text) => JSON.parse(text))
    .catch(() => [])
  const found: Candidate[] = []
  for (const row of rows.slice(0, 40)) {
    try {
      await assertSafeOutput(row.file, [root])
      const stat = await fs.lstat(row.file)
      if (row.size > 0 && row.size <= 32 * 1024 * 1024 && unchanged(row, stat)) found.push(row)
    } catch {
      /* stale or no longer authorized */
    }
  }
  return uniqueOutputs(found)
}

// A partial baseline cannot prove that a file was created this turn. Fail closed.
export async function beginRecovery(root: string, prompt: string) {
  const before = await scan(root, 500).catch(() => undefined)
  if (!before) return
  const started = Date.now()
  const inputs = new Set<string>()
  return {
    markRead(input: unknown) {
      const args = input as Record<string, unknown> | undefined
      const file = args?.filePath ?? args?.file_path ?? args?.path
      if (typeof file === 'string') inputs.add(path.resolve(root, file).toLowerCase())
    },
    async finish(directory: string, session: string) {
      const after = await scan(root, 2000)
      const changed = [...after.values()]
        .filter((item) => {
          const old = before.get(item.file)
          if (item.stamp < started - 2) return false
          if (!old) return true
          if (
            inputs.has(item.file.toLowerCase()) ||
            prompt.toLowerCase().includes(path.basename(item.file).toLowerCase())
          )
            return false
          return old.size !== item.size || old.stamp !== item.stamp || old.ino !== item.ino
        })
        .sort(newestFirst)
      const rows: Candidate[] = []
      let bytes = 0
      for (const item of changed.slice(0, 24)) {
        if (item.size > 32 * 1024 * 1024 || bytes + item.size > 64 * 1024 * 1024) continue
        bytes += item.size
        if (await valid(item, root).catch(() => false)) rows.push(item)
      }
      if (!rows.length) return []
      const file = manifest(directory, session)
      const previous: Candidate[] = await fs
        .readFile(file, 'utf8')
        .then((text) => JSON.parse(text))
        .catch(() => [])
      const all = [...rows, ...previous.filter((p) => !rows.some((row) => row.file === p.file))].slice(0, 40)
      await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
      const stage = file + '.' + randomUUID()
      await fs.writeFile(stage, JSON.stringify(all), { flag: 'wx', mode: 0o600 })
      await fs.rename(stage, file)
      return uniqueOutputs(rows)
    }
  }
}
