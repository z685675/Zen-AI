import fs from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import AdmZip from 'adm-zip'
import { expect, it, vi } from 'vitest'

import { download, treeHash, unpackSkill, validatePacks } from '../skill-packs'

it('validates the complete offline catalog', () => {
  validatePacks()
})

it('normalizes CRLF/LF text line endings without altering binary hashes', () => {
  const root = fs.mkdtempSync(path.join(tmpdir(), 'zen-skill-eol-'))
  try {
    const lfDir = path.join(root, 'lf')
    const crlfDir = path.join(root, 'crlf')
    const binA = path.join(root, 'bin-a')
    const binB = path.join(root, 'bin-b')
    for (const dir of [lfDir, crlfDir, binA, binB]) fs.mkdirSync(dir, { recursive: true })

    fs.writeFileSync(path.join(lfDir, 'script.py'), 'line1\nline2\n', 'utf8')
    fs.writeFileSync(path.join(crlfDir, 'script.py'), 'line1\r\nline2\r\n', 'utf8')
    expect(treeHash(crlfDir)).toBe(treeHash(lfDir))

    fs.writeFileSync(path.join(binA, 'font.bin'), Buffer.from([0x00, 0x0d, 0x0a, 0xff]))
    fs.writeFileSync(path.join(binB, 'font.bin'), Buffer.from([0x00, 0x0a, 0xff]))
    expect(treeHash(binA)).not.toBe(treeHash(binB))
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
it('keeps the whole selected directory and detects collisions, drift and malformed metadata', () => {
  const root = fs.mkdtempSync(path.join(tmpdir(), 'zen-skill-'))
  try {
    const rows = ['alpha', 'beta'].map((name) => {
      const zip = new AdmZip()
      zip.addFile(
        'root/pkg/SKILL.md',
        Buffer.from('---\nname: ' + name + '\ndescription: Generate a floor plan\n---\nBody')
      )
      zip.addFile('root/pkg/scripts/run.py', Buffer.from('test'))
      zip.addFile('root/other.txt', Buffer.from('outside'))
      const dest = path.join(root, name)
      unpackSkill(zip.toBuffer(), 'pkg', dest)
      expect(fs.readdirSync(dest).sort()).toEqual(['SKILL.md', 'scripts'].sort())
      return {
        name,
        repo: 'org/repo',
        revision: 'a'.repeat(40),
        source: 'pkg',
        local: false,
        dependencies: ['ezdxf'],
        tree: treeHash(dest)
      }
    })
    const locate = (item: { name: string }) => path.join(root, item.name)
    expect(() => validatePacks(rows, locate)).toThrow('Duplicate')
    expect(() => validatePacks([{ ...rows[0], dependencies: ['--flag'] }], locate)).toThrow()
    fs.appendFileSync(path.join(root, 'alpha/scripts/run.py'), 'tamper')
    expect(() => validatePacks([rows[0]], locate)).toThrow('hash')
    fs.writeFileSync(path.join(root, 'alpha/SKILL.md'), 'bad')
    expect(() => validatePacks([rows[0]], locate)).toThrow('body')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

it('restores the first swapped directory and original lock after a later rename fails', async () => {
  const root = fs.mkdtempSync(path.join(tmpdir(), 'pack-rollback-'))
  const lock = path.join(root, 'packages/shared/config/skill-packs.lock.json')
  const base = path.join(root, 'resources/office-skills')
  const rows = ['alpha', 'beta'].map((name) => ({
    name,
    source: name,
    repo: 'org/repo',
    revision: 'a'.repeat(40),
    tree: 'b'.repeat(64),
    local: false,
    dependencies: []
  }))
  const original = JSON.stringify(rows)
  const zip = new AdmZip()
  for (const row of rows) {
    const folder = path.join(base, row.name)
    fs.mkdirSync(folder, { recursive: true })
    fs.writeFileSync(path.join(folder, 'SKILL.md'), 'original')
    zip.addFile(
      'root/' + row.name + '/SKILL.md',
      Buffer.from('---\nname: ' + row.name + '\ndescription: Trigger for ' + row.name + '\n---\nBody')
    )
  }
  fs.mkdirSync(path.dirname(lock), { recursive: true })
  fs.writeFileSync(lock, original)
  vi.resetModules()
  vi.doMock('../skills-common', () => ({ ROOT_DIR: root }))
  vi.stubGlobal('fetch', async (url: string) =>
    url.includes('/commits/') ? Response.json({ sha: 'c'.repeat(40) }) : new Response(new Uint8Array(zip.toBuffer()))
  )
  const rename = fs.renameSync
  try {
    const { syncPacks } = await import('../skill-packs')
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (from === path.join(base, 'beta')) throw new Error('busy folder')
      rename(from, to)
    })
    await expect(syncPacks(true)).rejects.toThrow('busy folder')
    expect(fs.readFileSync(lock, 'utf8')).toBe(original)
    for (const row of rows) expect(fs.readFileSync(path.join(base, row.name, 'SKILL.md'), 'utf8')).toBe('original')
  } finally {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    vi.doUnmock('../skills-common')
    vi.resetModules()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

it('scopes authentication to the exact GitHub API origin', async () => {
  const request = vi
    .fn<(url: string, init: RequestInit) => Promise<Response>>()
    .mockImplementation(async () => new Response('ok'))
  vi.stubEnv('GITHUB_TOKEN', 'fixture')
  vi.stubGlobal('fetch', request)
  try {
    for (const url of [
      'https://api.github.com/repos',
      'https://codeload.github.com/zip',
      'https://api.github.com.example.org/',
      'https://api.github.com:444/',
      'http://api.github.com/'
    ]) {
      await download(url)
      const init = request.mock.lastCall![1]
      expect(init.redirect).toBe('error')
      const headers = new Headers(init.headers)
      expect(headers.get('User-Agent')).toBe('Zen-AI-Skill-Sync')
      const api = url === 'https://api.github.com/repos'
      expect(headers.get('Authorization')).toBe(api ? 'Bearer fixture' : null)
      expect(headers.get('Accept')).toBe(api ? 'application/vnd.github+json' : null)
    }
    vi.stubEnv('GITHUB_TOKEN', undefined)
    await download('https://api.github.com/repos')
    expect(new Headers(request.mock.lastCall![1].headers).has('Authorization')).toBe(false)
  } finally {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  }
})
