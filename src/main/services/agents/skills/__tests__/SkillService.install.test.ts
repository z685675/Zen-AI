import fs from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'

import AdmZip from 'adm-zip'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { buildCuratedSkillCatalog } from '../../../../../../scripts/build-curated-skill-catalog'
import { installSkill, readBundle } from '../../../../mcpServers/assistantSkillTools'
import { curatedCatalogSchema } from '../skillCatalogSchema'
import { discoveryFor, skillDiscovery } from '../SkillDiscoveryService'
import { skillService } from '../SkillService'
import { parseSkillSource } from '../skillSource'

vi.unmock('node:fs/promises')
vi.unmock('node:fs')
vi.unmock('fs')
vi.unmock('node:os')
vi.unmock('node:path')
vi.unmock('path')
vi.unmock('crypto')
const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  approve: vi.fn(),
  notify: vi.fn(),
  list: vi.fn(),
  existing: vi.fn(),
  remove: vi.fn(),
  insert: vi.fn()
}))
let root: string
vi.mock('electron', () => ({
  app: { getPath: () => root },
  net: { fetch: mocks.fetch },
  session: { fromPartition: () => ({ setProxy: vi.fn(), fetch: mocks.fetch }) }
}))
vi.mock('@logger', () => ({
  loggerService: { withContext: () => ({ debug: vi.fn(), warn: vi.fn(), info: vi.fn(), error: vi.fn() }) }
}))
vi.mock('@main/utils', () => ({ getDataPath: (name: string) => path.join(root, name) }))
vi.mock('@main/utils/file', () => ({
  pathExists: (p: string) =>
    fs.stat(p).then(
      () => true,
      () => false
    )
}))
vi.mock('@main/utils/fileOperations', () => ({
  getDirectorySize: async () => 1,
  copyDirectoryRecursive: (a: string, b: string) => fs.cp(a, b, { recursive: true }),
  deleteDirectoryRecursive: (p: string) => fs.rm(p, { recursive: true, force: true })
}))
vi.mock('../skillWorkspaceSync', () => ({}))
vi.mock('../skillCompatibility', () => ({}))
vi.mock(import('../SkillDiscoveryService'), async (importOriginal) => {
  const actual = await importOriginal()
  const isCurated = actual.skillDiscovery.isCurated.bind(actual.skillDiscovery)
  actual.skillDiscovery.isCurated = (id) => id === 'curated:a/b/legal/skills/contracts' || isCurated(id)
  return actual
})
vi.mock('../../services/opencode/fileApproval', () => ({ confirmSkillInstall: mocks.approve }))
vi.mock('../../services/opencode/process', () => ({
  withOpenCodeSkillMutation: (fn: () => unknown) => fn(),
  invalidateOpenCodeSkillInventory: mocks.notify
}))
vi.mock('../SkillRepository', () => ({
  SkillRepository: {
    getInstance: () => ({
      list: mocks.list,
      getByFolderName: mocks.existing,
      insert: mocks.insert,
      delete: mocks.remove
    })
  }
}))
const source = 'official:anthropics/knowledge-work-plugins/legal'
const skill = (name: string) => '---\nname: ' + name + '\ndescription: testing\n---\nSome instructions'
function archive() {
  const zip = new AdmZip()
  for (const name of ['contracts', 'reports', 'xlsx']) {
    zip.addFile('repo-main/legal/skills/' + name + '/SKILL.md', Buffer.from(skill(name)))
  }
  zip.addFile('repo-main/legal/skills/invalid/file', Buffer.from('no manifest'))
  zip.addFile('repo-main/legal/skills/contracts/refs/terms.md', Buffer.from('reference'))
  for (const kind of ['templates', 'assets', 'references'])
    zip.addFile('repo-main/legal/' + kind + '/example.txt', Buffer.from('template'))
  zip.addFile('repo-main/legal/.mcp.json', Buffer.from('{"mcpServers":{"crm":{"command":"do-not-run"}}}'))
  return zip
}
const serve = (bytes: Buffer) =>
  mocks.fetch.mockImplementation(async (url: string) =>
    url.includes('api.github') ? Response.json({ default_branch: 'dev' }) : new Response(new Uint8Array(bytes))
  )
beforeEach(async () => {
  vi.clearAllMocks()
  root = await fs.mkdtemp(path.join(tmpdir(), 'zen-install-'))
  mocks.list.mockResolvedValue([])
  mocks.existing.mockResolvedValue(undefined)
  mocks.insert.mockImplementation(async (row) => ({
    name: row.name,
    folderName: row.folder_name,
    isEnabled: row.is_enabled
  }))
  mocks.approve.mockResolvedValue(true)
  serve(archive().toBuffer())
})
afterEach(async () => {
  vi.unstubAllEnvs()
  await fs.rm(root, { recursive: true, force: true })
})

it('searches and hot-installs the six verified ZIPs over loopback and rejects modified bytes before install', async () => {
  const { catalog, artifacts } = await buildCuratedSkillCatalog()
  expect((await buildCuratedSkillCatalog()).catalog).toEqual(catalog)
  const files = new Map(artifacts.map(({ listing, bytes }) => ['/' + listing.archive_url, bytes]))
  const first = artifacts[0].listing
  let tamper = true
  const server = createServer((request, response) => {
    if (request.url === '/skill-catalog.json') {
      response.setHeader('Content-Type', 'application/json')
      response.end(JSON.stringify(catalog))
      return
    }
    const archive = request.url && files.get(request.url)
    if (!archive) response.writeHead(404).end()
    else
      response.end(
        tamper && request.url === '/' + first.archive_url ? Buffer.concat([archive, Buffer.from('!')]) : archive
      )
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Expected loopback server')
    const origin = 'http://127.0.0.1:' + address.port
    vi.stubEnv('ZEN_SKILL_CATALOG_URL', origin + '/skill-catalog.json')
    mocks.fetch.mockImplementation((url: string, init: RequestInit) =>
      new URL(url).origin === origin ? fetch(url, init) : Promise.resolve(new Response(null, { status: 404 }))
    )
    const matches = await skillDiscovery.search('論文 基金 財務 合同 招標', 10)
    expect(matches.filter((row) => row.source_tier === 'curated').map((row) => row.name)).toEqual(
      catalog.skills.map((listing) => listing.name)
    )
    mocks.approve.mockResolvedValueOnce(false)
    await expect(installSkill({ install_source: first.install_source, reason: 'fixture' }, new Map())).rejects.toThrow(
      'declined'
    )
    expect(mocks.fetch.mock.calls.some(([url]) => url.endsWith('.zip'))).toBe(false)
    await expect(installSkill({ install_source: first.install_source, reason: 'fixture' }, new Map())).rejects.toThrow(
      'SHA-256'
    )
    expect(mocks.insert).not.toHaveBeenCalled()
    tamper = false
    for (const { listing } of artifacts) {
      const access = new Map()
      const result = await installSkill({ install_source: listing.install_source, reason: 'fixture' }, access)
      expect(result.installed_skills[0]).toMatchObject({
        folder_name: listing.name,
        bundled_files: expect.arrayContaining(['SKILL.md', 'references/review.md'])
      })
      expect(await readBundle({ folder_name: listing.name, path: 'references/review.md' }, access)).toHaveProperty(
        'content'
      )
      expect((await fs.lstat(path.join(root, '.agents/skills', listing.name))).isSymbolicLink()).toBe(true)
    }
    expect(mocks.insert).toHaveBeenCalledTimes(catalog.skills.length)
    expect(mocks.notify).toHaveBeenCalled()
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
  }
}, 15_000)
it('installs a plugin without Git, skips connectors and conflicts, and immediately returns scoped references', async () => {
  const access = new Map()
  const result = await installSkill({ install_source: source, reason: 'review' }, access)
  expect(result.installed_skills.map((i) => i.folder_name)).toEqual(['contracts', 'reports'])
  expect(result.skipped_mcp_connectors).toEqual(['crm'])
  expect(result.skipped_skills).toHaveLength(2)
  expect(result.installed_skills[0].skill_md).toContain('instructions')
  for (const item of result.installed_skills)
    for (const kind of ['templates', 'assets', 'references']) {
      const file = 'plugin/' + kind + '/example.txt'
      expect(item.bundled_files).toContain(file)
      expect(await readBundle({ folder_name: item.folder_name, path: file }, access)).toMatchObject({
        content: 'template'
      })
    }
  expect(await readBundle({ folder_name: 'contracts', path: 'refs/terms.md' }, access)).toMatchObject({
    content: 'reference'
  })
  await expect(readBundle({ folder_name: 'contracts', path: '../reports/SKILL.md' }, access)).rejects.toThrow()
  expect(mocks.fetch.mock.calls[1][0]).toContain('/zip/refs/heads/dev')
  expect(mocks.notify).toHaveBeenCalled()
  expect((await fs.lstat(path.join(root, '.agents/skills/contracts'))).isSymbolicLink()).toBe(true)
  expect(JSON.stringify(result)).not.toContain('do-not-run')
})
it.each([
  'curated:a/b/legal/skills/contracts',
  'claude-plugins:a/b/legal/skills/contracts',
  'skills.sh:a/b/contracts',
  source + '/skills/contracts'
])('installs a single %s disabled by default', async (installSource) => {
  expect(await skillService.install({ installSource })).toMatchObject({ folderName: 'contracts', isEnabled: false })
  expect(mocks.insert).toHaveBeenCalledOnce()
})
it('pins a SHA, disallows forged origins, protects built-ins and never fetches after denial', async () => {
  for (const id of [
    'official:other/repo/path',
    'curated:a/b/../c',
    'skills.sh:a/b/.hidden',
    'clawhub:../a',
    'official:openai/plugins/a@main',
    'skills.sh:a/b/c\n'
  ])
    expect(() => parseSkillSource(id)).toThrow()
  mocks.approve.mockResolvedValueOnce(false)
  await expect(installSkill({ install_source: source, reason: 'demo' }, new Map())).rejects.toThrow('declined')
  await expect(installSkill({ install_source: 'curated:a/b/x', reason: 'demo' }, new Map())).rejects.toThrow('verified')
  expect(mocks.fetch).not.toHaveBeenCalled()
  mocks.existing.mockResolvedValue({ source: 'builtin' })
  const sha = 'a'.repeat(40)
  await expect(skillService.install({ installSource: source + '/skills/contracts@' + sha })).rejects.toThrow('built-in')
  expect(mocks.fetch).toHaveBeenCalledOnce()
  expect(mocks.fetch.mock.calls[0][0]).toContain('zip/' + sha)
  expect(mocks.insert).not.toHaveBeenCalled()
})
it.each(['link', 'size', 'traversal', 'count', 'download'])(
  'rejects unsafe archives before install: %s',
  async (type) => {
    const zip = archive()
    if (type === 'count') for (let i = 0; i < 1001; i++) zip.addFile('repo-main/legal/' + i, Buffer.alloc(1))
    const bytes = zip.toBuffer()
    const central = bytes.indexOf(Buffer.from('504b0102', 'hex'))
    if (type === 'link') bytes.writeUInt32LE(0xa1ff0000, central + 38)
    if (type === 'size') bytes.writeUInt32LE(101 * 1024 * 1024, central + 24)
    if (type === 'traversal') bytes.write('../', central + 46)
    serve(bytes)
    if (type === 'download')
      mocks.fetch.mockImplementation(async () => new Response('x', { headers: { 'content-length': '67108865' } }))
    await expect(skillService.install({ installSource: source })).rejects.toThrow()
    expect(mocks.insert).not.toHaveBeenCalled()
  }
)

it('rolls back an interrupted batch, removing new links, files and records only', async () => {
  const task = new AbortController()
  mocks.insert.mockImplementationOnce(async (row) => {
    task.abort()
    return { folderName: row.folder_name, id: 'new' }
  })
  await expect(
    skillService.install({ installSource: source, enableImmediately: true, signal: task.signal })
  ).rejects.toThrow()
  expect(mocks.remove).toHaveBeenCalledWith('new')
  for (const base of ['Skills', '.agents/skills', '.claude/skills'])
    expect(await fs.readdir(path.join(root, base))).toEqual([])
})
it('falls back from missing metadata through main to master and enforces a bounded hot response', async () => {
  const zip = archive()
  zip.updateFile('repo-main/legal/skills/contracts/SKILL.md', Buffer.from(skill('contracts') + '\u4e00'.repeat(12000)))
  serve(zip.toBuffer())
  mocks.fetch
    .mockResolvedValueOnce(new Response('', { status: 403 }))
    .mockResolvedValueOnce(new Response('', { status: 404 }))
  const out = await installSkill({ install_source: source + '/skills/contracts', reason: 'help' }, new Map())
  expect(mocks.fetch.mock.calls[2][0]).toContain('/zip/refs/heads/master')
  expect(Buffer.byteLength(out.installed_skills[0].skill_md)).toBeLessThanOrEqual(32768)
  expect(out.installed_skills[0].skill_md_next_offset).toBeGreaterThan(32000)
})
it('requires consent before Clawhub and keeps the default installation inert', async () => {
  mocks.approve.mockResolvedValueOnce(false)
  await expect(skillService.install({ installSource: 'clawhub:letters' })).rejects.toThrow('declined')
  expect(mocks.fetch).not.toHaveBeenCalled()
  const zip = new AdmZip()
  zip.addFile('SKILL.md', Buffer.from(skill('letters')))
  serve(zip.toBuffer())
  expect((await skillService.install({ installSource: 'clawhub:letters' })).isEnabled).toBe(false)
  expect(mocks.fetch.mock.calls[0][0]).toContain('api.clawhub.ai/api/v1/skills/letters/download')
})

it('extracts only three matching files from a large official repository', async () => {
  const zip = new AdmZip()
  for (let i = 0; i < 1801; i++) zip.addFile('repo-main/legal-other/' + i, Buffer.from('unused'))
  for (const name of ['SKILL.md', 'a.md', 'b.md']) zip.addFile('repo-main/legal/' + name, Buffer.from(skill('legal')))
  const file = path.join(root, 'official.zip')
  const dest = path.join(root, 'extracted')
  await fs.writeFile(file, zip.toBuffer())
  await skillService['extractZip'](file, dest, 'legal')
  expect(await fs.readdir(path.join(dest, 'repo-main'))).toEqual(['legal'])
  expect((await fs.readdir(path.join(dest, 'repo-main/legal'))).sort()).toEqual(['SKILL.md', 'a.md', 'b.md'])
})

it('consumes the Zen-API TestDesktopCatalogContract wire response and scopes authorization per session', async () => {
  vi.stubEnv('ZEN_SKILL_CATALOG_URL', '')
  const gateway = { baseURL: 'https://managed.example', apiKey: 'first' }
  const catalogURL = new URL('/v1/skills/catalog', gateway.baseURL)
  // Serialized by Zen-API service.TestDesktopCatalogContract.
  const wire =
    process.env.ZEN_TEST_GATEWAY_CATALOG ??
    '{"version":1,"skills":[{"name":"academic-polish","display_name":"Academic","description":"polish","category":"research","version":"1.0.0","tags":["academic","paper"],"install_source":"curated-archive:academic-polish@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","archive_url":"archives/academic-polish.zip","sha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}]}'
  expect(curatedCatalogSchema(catalogURL).parse(JSON.parse(wire))[0].display_name).toBe('Academic')
  const zip = new AdmZip()
  zip.addFile('academic-polish/SKILL.md', Buffer.from(skill('academic-polish')))
  const bytes = zip.toBuffer()
  const digest = (await import('node:crypto')).createHash('sha256').update(bytes).digest('hex')
  const catalog = JSON.parse(wire.replaceAll('a'.repeat(64), digest))
  const listing = catalog.skills[0]
  const id = listing.install_source
  mocks.fetch.mockImplementation(async (url: string) =>
    url.endsWith('.zip')
      ? new Response(new Uint8Array(bytes))
      : url.endsWith('/catalog')
        ? Response.json(catalog)
        : new Response(null, { status: 404 })
  )
  await discoveryFor(gateway).search('academic')
  expect(discoveryFor(gateway).isCurated(id)).toBe(true)
  expect(discoveryFor({ ...gateway, apiKey: 'second' }).isCurated(id)).toBe(false)
  expect(discoveryFor().isCurated(id)).toBe(false)
  const result = await installSkill({ install_source: id, reason: 'fixture' }, new Map(), undefined, gateway)
  expect(result.installed_skills[0].folder_name).toBe('academic-polish')
  expect(mocks.fetch.mock.calls.find(([url]) => url.endsWith('.zip'))?.[1].headers.Authorization).toBe('Bearer first')
  listing.archive_url = 'https://download.925636.xyz/zen-ai/skills/demo.zip'
  const other = { ...gateway, apiKey: 'second' }
  await discoveryFor(other).search('academic')
  const { downloadSkill } = await import('../skillSource')
  await downloadSkill(parseSkillSource(id), undefined, discoveryFor(other).curatedArchive(id))
  const request = mocks.fetch.mock.calls.find(([url]) => url === listing.archive_url)
  expect(request).toBeDefined()
  expect(request?.[1].headers.Authorization).toBeUndefined()
})
