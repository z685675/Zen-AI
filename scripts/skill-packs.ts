import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import AdmZip from 'adm-zip'
import { parse } from 'yaml'
import * as z from 'zod'

import { ROOT_DIR } from './skills-common'

const name = z
  .string()
  .max(64)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
const pack = z
  .object({
    name,
    repo: z.string().regex(/^[\w-]+\/[\w.-]+$/),
    source: z
      .string()
      .regex(/^[\w-]+(?:\/[\w.-]+)*$/)
      .refine((s) => !s.split('/').some((p) => p.startsWith('.'))),
    revision: z
      .string()
      .regex(/^[0-9a-f]{40}$/)
      .nullable(),
    local: z.boolean(),
    dependencies: z.array(z.string().regex(/^[a-z0-9]+(?:[-_.][a-z0-9]+)*(?:==\d+(?:\.\d+)*)?$/)).max(32),
    tree: z.string().regex(/^[a-f0-9]{64}$/)
  })
  .strict()
type Pack = z.infer<typeof pack>
const lock = path.join(ROOT_DIR, 'packages/shared/config/skill-packs.lock.json')
const folder = (item: Pack) => path.join(ROOT_DIR, item.local ? item.source : 'resources/office-skills/' + item.name)
const read = () => JSON.parse(fs.readFileSync(lock, 'utf8')) as Pack[]
const save = (rows: Pack[]) => fs.writeFileSync(lock, JSON.stringify(rows, null, 2) + '\n')
const limit = 64 * 1024 * 1024
function safe(file: string) {
  if (
    file.length > 200 ||
    file
      .split('/')
      .some(
        (s) =>
          !s ||
          s.startsWith('.') ||
          Array.from(s).some((c) => c.charCodeAt(0) < 32) ||
          /[\\:*?"<>|]|[ .]$/.test(s) ||
          /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(s)
      )
  )
    throw new Error('Unsafe pack entry ' + file)
}
function normalizeTextEol(raw: Buffer): Buffer {
  if (raw.includes(0) || !raw.includes(0x0d)) return raw
  const text = raw.toString('utf8')
  if (!Buffer.from(text, 'utf8').equals(raw)) return raw
  const normalized = text.replace(/\r\n/g, '\n')
  return normalized === text ? raw : Buffer.from(normalized, 'utf8')
}

export function treeHash(root: string) {
  const hash = createHash('sha256')
  let bytes = 0,
    count = 0
  function walk(relative: string) {
    const full = path.join(root, relative)
    const stat = fs.lstatSync(full)
    if (stat.isSymbolicLink() || ++count > 3000) throw new Error('Invalid skill tree ' + full)
    if (stat.isDirectory()) {
      for (const child of fs.readdirSync(full).sort()) {
        if (child === '__pycache__') continue
        walk(relative ? relative + '/' + child : child)
      }
    } else {
      if (!stat.isFile() || (bytes += stat.size) > limit) throw new Error('Invalid skill file ' + full)
      const data = normalizeTextEol(fs.readFileSync(full))
      hash.update(relative + '\0' + data.byteLength + '\0').update(data)
    }
  }
  walk('')
  return hash.digest('hex')
}
export function validatePacks(rows: Pack[] = read(), locate = folder) {
  const seen = new Set<string>()
  for (const item of z.array(pack).min(1).parse(rows)) {
    if (
      item.local
        ? !['resources/skills/' + item.name, 'resources/office-skills/' + item.name].includes(item.source)
        : !item.revision
    )
      throw new Error('Missing pinned source ' + item.name)
    if (new Set(item.dependencies.map((s) => s.split('==')[0])).size !== item.dependencies.length)
      throw new Error('Conflicting dependencies')
    const root = locate(item)
    const text = fs.readFileSync(path.join(root, 'SKILL.md'), 'utf8').replace(/\r\n/g, '\n')
    const front = text.match(/^---\n([\s\S]+?)\n---\n([\s\S]+)$/)
    if (!front?.[2].trim()) throw new Error('Missing body ' + item.name)
    const meta = z
      .object({
        name,
        description: z.string().trim().min(10).max(1024),
        compatibility: z.string().max(500).optional(),
        license: z.string().optional(),
        metadata: z.record(z.string(), z.string()).optional(),
        'argument-hint': z.string().optional(),
        'allowed-tools': z.string().optional()
      })
      .strict()
      .parse(parse(front[1], { maxAliasCount: 0 }))
    if (meta.name !== item.name) throw new Error('Directory/name mismatch ' + item.name)
    for (const id of [
      meta.name,
      meta.description
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, ' ')
        .trim()
    ]) {
      if (seen.has(id)) throw new Error('Duplicate skill name or trigger ' + item.name)
      seen.add(id)
    }
    if (treeHash(root) !== item.tree) throw new Error('Skill tree hash mismatch ' + item.name)
  }
  return rows.length
}

export function unpackSkill(bytes: Buffer, source: string, root: string) {
  const entries = new AdmZip(bytes).getEntries()
  let total = 0
  const names = new Set<string>()
  for (const entry of entries) {
    const relative = entry.entryName.slice(entry.entryName.indexOf('/') + 1)
    if (entry.isDirectory || !relative.startsWith(source + '/')) continue
    const file = relative.slice(source.length + 1)
    safe(file)
    const key = file.toLowerCase()
    if (
      names.has(key) ||
      names.size >= 3000 ||
      (total += entry.header.size) > limit ||
      ((entry.header.attr >>> 16) & 0xf000) === 0xa000
    )
      throw new Error('Unsafe archive')
    names.add(key)
    const target = path.join(root, file)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, entry.getData(), { flag: 'wx' })
  }
  if (!names.has('skill.md')) throw new Error('Upstream directory missing')
}

export async function download(url: string) {
  const headers = new Headers({ 'User-Agent': 'Zen-AI-Skill-Sync' })
  if (new URL(url).origin === 'https://api.github.com' && process.env.GITHUB_TOKEN) {
    headers.set('Authorization', 'Bearer ' + process.env.GITHUB_TOKEN)
    headers.set('Accept', 'application/vnd.github+json')
  }
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(60000), redirect: 'error' })
  if (!response.ok || !response.body) throw new Error('Download failed ' + response.status)
  const chunks: Buffer[] = []
  let n = 0
  const reader = response.body.getReader()
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    if ((n += value.byteLength) > limit) {
      await reader.cancel()
      throw new Error('Archive too large')
    }
    chunks.push(Buffer.from(value))
  }
  return Buffer.concat(chunks)
}

export async function syncPacks(update: boolean) {
  const rows = z.array(pack).min(1).parse(read())
  if (new Set(rows.map((r) => r.name)).size !== rows.length) throw new Error('Duplicate pack name')
  const stage = fs.mkdtempSync(path.join(ROOT_DIR, '.skill-stage-'))
  const original = fs.readFileSync(lock)
  let keepStage = false
  const rollback: Array<() => void> = []
  try {
    for (const item of rows) {
      if (item.local) continue
      if (!item.revision) throw new Error('Missing revision')
      if (update) {
        const info = JSON.parse(
          (await download('https://api.github.com/repos/' + item.repo + '/commits/HEAD')).toString()
        )
        item.revision = z
          .string()
          .regex(/^[0-9a-f]{40}$/)
          .parse(info.sha)
      }
      const next = path.join(stage, item.name)
      unpackSkill(
        await download('https://codeload.github.com/' + item.repo + '/zip/' + item.revision),
        item.source,
        next
      )
      if (update) item.tree = treeHash(next)
    }
    validatePacks(rows, (item) => (item.local ? folder(item) : path.join(stage, item.name)))
    for (const item of rows.filter((item) => !item.local)) {
      const target = folder(item)
      fs.mkdirSync(path.dirname(target), { recursive: true })
      const backup = path.join(stage, randomUUID())
      if (fs.existsSync(target)) {
        fs.renameSync(target, backup)
        rollback.unshift(() => fs.renameSync(backup, target))
      }
      fs.renameSync(path.join(stage, item.name), target)
      rollback.unshift(() => fs.renameSync(target, path.join(stage, item.name)))
    }
    if (update) save(rows)
    validatePacks()
  } catch (error) {
    keepStage = true
    for (const undo of rollback) undo()
    fs.writeFileSync(lock, original)
    keepStage = false
    throw error
  } finally {
    if (!keepStage) fs.rmSync(stage, { recursive: true, force: true })
  }
}
