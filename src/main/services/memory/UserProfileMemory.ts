import { randomUUID } from 'node:crypto'
import { renameSync } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'

import { getDataPath } from '@main/utils'

import { assertCurrent, onScopeInvalidated, type ScopeLease } from '../accountScope'
import { notifyProfile, profileDirectory, profileRevision } from './profileRevision'

const profileFile = (lease: ScopeLease) => path.join(profileDirectory(lease), 'USER_PROFILE.md')
const sections = ['role', 'style', 'rules']
const normalize = (text: string) => text.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase()
const entry = (line: string) => normalize(line.replace(/^\s*[-*+]\s+/u, ''))
const sensitive =
  /(?:(?<![A-Za-z0-9])(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|bearer\s+|AKIA[A-Z0-9]{16}|-----BEGIN [\w ]*PRIVATE KEY)|(?:password|passwd|api[ _-]?key|access[ _-]?token|secret|\u5bc6\u7801|\u5bc6\u94a5|\u91d1\u9470|\u5bc6\u78bc)\s*[:=]\s*\S)/iu

function validate(content: unknown): asserts content is string {
  if (typeof content !== 'string' || Buffer.byteLength(content) > 3072)
    throw new Error('Profile exceeds 3072 UTF-8 bytes. Shorten old preferences first.')
  if (content.includes('\0') || sensitive.test(content.normalize('NFKC')))
    throw new Error('Remove credentials or private data from the profile.')
}

export function readProfile(lease: ScopeLease) {
  return load(lease, profileFile(lease))
}
async function load(lease: ScopeLease, file: string) {
  assertCurrent(lease)
  try {
    const stat = await fs.lstat(file)
    if (!stat.isFile() || stat.size > 3072) throw new Error('Invalid or oversized profile')
    const text = await fs.readFile(file, 'utf8')
    validate(text)
    assertCurrent(lease)
    return text
  } catch (e) {
    assertCurrent(lease)
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return ''
    throw e
  }
}

// Serialize read-modify-write across all assistant sessions and settings.
let queue = Promise.resolve()
function mutate<T>(lease: ScopeLease, operation: () => Promise<T>) {
  const result = queue.then(() => {
    assertCurrent(lease)
    return operation()
  })
  queue = result.then(
    () => undefined,
    () => undefined
  )
  return result
}
async function save(lease: ScopeLease, content: string) {
  validate(content)
  const file = profileFile(lease)
  const dir = path.dirname(file)
  await fs.mkdir(dir, { recursive: true, mode: 0o700 })
  const revision = randomUUID()
  const temp = file + '.' + revision + '.tmp'
  const rev = temp + '.rev'
  try {
    await fs.writeFile(temp, content, { flag: 'wx', mode: 0o600, flush: true })
    await fs.writeFile(rev, revision, { flag: 'wx', mode: 0o600, flush: true })
    assertCurrent(lease)
    // No await between the final authorization check and the two local renames.
    renameSync(rev, path.join(dir, 'revision'))
    renameSync(temp, file)
    notifyProfile(lease)
  } finally {
    await Promise.allSettled([fs.rm(temp, { force: true }), fs.rm(rev, { force: true })])
  }
}
const tickets = new Map<string, { lease: ScopeLease; revision: string; content: string }>()
onScopeInvalidated(() => tickets.clear())
async function checkRevision(lease: ScopeLease, expected?: string) {
  assertCurrent(lease)
  if (expected === undefined) return
  const ticket = tickets.get(expected)
  tickets.delete(expected)
  if (
    !ticket ||
    ticket.lease.ownerKey !== lease.ownerKey ||
    ticket.lease.generation !== lease.generation ||
    ticket.lease.revision !== lease.revision ||
    ticket.revision !== (await profileRevision(lease)) ||
    ticket.content !== (await readProfile(lease))
  )
    throw Error('Profile changed. Reload before saving.')
  assertCurrent(ticket.lease)
}
export function readProfileTicket(lease: ScopeLease, legacy = false) {
  return mutate(lease, async () => {
    const content = await readProfile(lease)
    const revision = await profileRevision(lease)
    const file = path.join(getDataPath('Memory'), 'USER_PROFILE.md')
    const hasLegacy = await fs.lstat(file).then(
      (s) => s.isFile(),
      () => false
    )
    const display = legacy ? await load(lease, file) : content
    assertCurrent(lease)
    const ticket = randomUUID()
    if (tickets.size >= 128) tickets.delete(tickets.keys().next().value!)
    tickets.set(ticket, { lease, revision, content })
    return { ticket, content: display, saved: content, hasLegacy }
  })
}
export function writeProfile(lease: ScopeLease, content: string, expected?: string) {
  return mutate(lease, async () => {
    await checkRevision(lease, expected)
    await save(lease, content)
  })
}
export function clearProfile(lease: ScopeLease, expected?: string) {
  return writeProfile(lease, '', expected)
}

function singleLine(value: unknown) {
  validate(value)
  if (!value.trim() || /[\r\n\u2028\u2029]/u.test(value) || Array.from(value).length > 200)
    throw new Error('Use one non-empty line of at most 200 characters.')
  return value.trim()
}
export function rememberPreference(lease: ScopeLease, section: unknown, content: unknown) {
  return mutate(lease, async () => {
    if (typeof section !== 'string' || !sections.includes(section)) throw new Error('Choose role, style or rules.')
    const text = singleLine(content)
    const lines = (await readProfile(lease)).trimEnd().split(/\r?\n/)
    if (lines.some((line) => entry(line) === normalize(text))) return false
    const heading = '## ' + section
    const start = lines.findIndex((line) => normalize(line) === heading)
    if (start === -1) {
      if (lines[0]) lines.push('')
      lines.push(heading, '- ' + text)
    } else {
      let end = start + 1
      while (end < lines.length && !/^#{1,6}\s/u.test(lines[end])) end++
      while (end > start + 1 && !lines[end - 1].trim()) end--
      lines.splice(end, 0, '- ' + text)
    }
    await save(lease, lines.join('\n').trimStart() + '\n')
    return true
  })
}
export function forgetPreference(lease: ScopeLease, keyword: unknown) {
  return mutate(lease, async () => {
    const key = normalize(singleLine(keyword))
    const lines = (await readProfile(lease)).split(/\r?\n/)
    const split = (s: string) =>
      s
        .split(/[、，,;；]+/u)
        .map(normalize)
        .filter(Boolean)
    const target = split(key)
    if (!target.length) return 0
    const candidates: string[] = []
    const kept: string[] = []
    let removed = 0
    for (const line of lines) {
      if (/^\s*#/u.test(line)) {
        kept.push(line)
        continue
      }
      const prefix = line.match(/^\s*[-*+]\s+/u)?.[0] ?? ''
      const body = line.slice(prefix.length).trim()
      const parts = body.split(/([、，,;；]+)/u)
      const clauses = parts.filter((_, i) => i % 2 === 0).map(normalize)
      const hits = clauses.flatMap((text, i) =>
        target.length === 1
          ? text.includes(target[0])
            ? [i]
            : []
          : target.every((part, j) => clauses[i + j] === part)
            ? [i]
            : []
      )
      if (!hits.length) {
        if (entry(line).includes(key)) candidates.push(body)
        kept.push(line)
        continue
      }
      candidates.push(body)
      if (hits.length !== 1) continue
      const first = hits[0] * 2
      parts.splice(first, target.length * 2)
      if (parts.length % 2 === 0) parts.pop()
      const remainder = parts.join('').trim()
      if (remainder) kept.push(prefix + remainder)
      removed++
    }
    if (candidates.length > 1 || candidates.length !== removed) return { removed: 0, candidates }
    if (removed) {
      const text = kept
        .join('\n')
        .replace(/^## (?:role|style|rules)\s*(?=^## |(?![\s\S]))/gm, '')
        .trimEnd()
      await save(lease, text ? text + '\n' : '')
    }
    return removed
  })
}
