import fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { curatedCatalogSchema } from '../skillCatalogSchema'
import { SkillDiscoveryService } from '../SkillDiscoveryService'
import { DEFAULT_CURATED_CATALOG_URL, parseSkillSource } from '../skillSource'

vi.unmock('node:fs/promises')
vi.unmock('node:os')
vi.unmock('node:path')
const mocks = vi.hoisted(() => ({ fetch: vi.fn(), directFetch: vi.fn(), setProxy: vi.fn(), list: vi.fn() }))
let root: string
vi.mock('electron', () => ({
  net: { fetch: mocks.fetch },
  session: { fromPartition: () => ({ fetch: mocks.directFetch, setProxy: mocks.setProxy }) }
}))
vi.mock('@main/utils', () => ({ getDataPath: () => root }))
vi.mock('../SkillRepository', () => ({ SkillRepository: { getInstance: () => ({ list: mocks.list }) } }))
const selected = { name: 'legal checklist', install_source: 'curated:team/repo/legal', tags: ['contract'] }

it('validates hosted catalogs against the catalog origin and the exact HTTPS skills allowlist', () => {
  const sha256 = 'a'.repeat(64)
  const row = { name: 'fixture', install_source: 'curated-archive:fixture@sha256:' + sha256, sha256 }
  expect(parseSkillSource(row.install_source)).toMatchObject({ tier: 'curated', slug: 'fixture', digest: sha256 })
  const catalog = curatedCatalogSchema(new URL('https://catalog.test/catalog.json'))
  for (const archive_url of ['skills/review.zip', 'https://download.925636.xyz/zen-ai/skills/review.zip'])
    expect(catalog.parse([selected, { ...row, archive_url }])).toHaveLength(2)
  for (const archive_url of [
    'https://spoof.test/review.zip',
    'https://download.925636.xyz/zen-ai/extra/review.zip',
    'https://download.925636.xyz/zen-ai/skills/%252e%252e/review.zip',
    'http://localhost/review.zip',
    'https://user@catalog.test/review.zip'
  ])
    expect(catalog.safeParse([{ ...row, archive_url }]).success).toBe(false)
  expect(catalog.safeParse([{ ...row, archive_url: 'fixture.zip', sha256: 'b'.repeat(64) }]).success).toBe(false)
})
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(tmpdir(), 'zen-catalog-'))
  vi.stubEnv('ZEN_SKILL_CATALOG_URL', 'https://catalog.test/list')
  mocks.list.mockResolvedValue([{ name: 'legal local', folderName: 'local', tags: [], isEnabled: false }])
  mocks.fetch.mockReset().mockImplementation(async (url: string) => {
    if (url.includes('catalog.test')) return Response.json({ skills: [selected] })
    if (url.includes('raw.githubusercontent'))
      return Response.json({ plugins: [{ name: 'contracts', source: { path: './plugins/contracts' } }] })
    if (url.includes('api.github')) return Response.json({ tree: [{ path: 'legal/skills/contract-review/SKILL.md' }] })
    if (url.includes('skills.sh'))
      return Response.json({
        skills: [
          { name: 'legal local', id: 'team/repo/local' },
          { name: 'other', id: 'team/repo/other' }
        ]
      })
    if (url.includes('claude-plugins.dev'))
      return Response.json({
        skills: [{ name: 'community', metadata: { repoOwner: 'team', repoName: 'plugins', directoryPath: 'test' } }]
      })
    return Response.json({ results: [{ displayName: 'final', slug: 'legal-claw' }] })
  })
})
afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  await fs.rm(root, { recursive: true, force: true })
})

it('uses a dedicated direct session for the default hosted catalog without following redirects', async () => {
  vi.stubEnv('ZEN_SKILL_CATALOG_URL', '')
  mocks.directFetch.mockResolvedValueOnce(Response.json({ skills: [selected] }))
  const result = await new SkillDiscoveryService().search('contract')
  expect(result.find((row) => row.source_tier === 'curated')).toMatchObject({ name: selected.name })
  expect(mocks.setProxy).toHaveBeenCalledWith({ mode: 'direct' })
  expect(mocks.directFetch).toHaveBeenCalledWith(
    DEFAULT_CURATED_CATALOG_URL,
    expect.objectContaining({
      credentials: 'omit',
      redirect: 'error'
    })
  )
  expect(mocks.fetch.mock.calls.some(([url]) => url === DEFAULT_CURATED_CATALOG_URL)).toBe(false)
})
it('ranks installed, official, curated and all community registries with normalized deduplication', async () => {
  const service = new SkillDiscoveryService()
  const out = await service.search('\u5408\u540c')
  expect(out.map((i) => i.source_tier)).toEqual([
    'installed',
    'official',
    'official',
    'official',
    'curated',
    'community',
    'community',
    'community'
  ])
  expect(out[0]).toMatchObject({ installed: true, enabled: false })
  expect(out.find((i) => i.name === 'contracts')?.install_source).toBe('official:openai/plugins/plugins/contracts')
  expect(service.isCurated(selected.install_source)).toBe(true)
  expect((await service.search('xlsx', 1))[0]).toMatchObject({ installed: true, enabled: true })
})
it('uses disk across instances, refreshes by tier and falls back to stale official data on rate limits', async () => {
  const now = Date.now()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  const service = new SkillDiscoveryService()
  await service.search('contract')
  const count = (s: string) => mocks.fetch.mock.calls.filter(([url]) => url.includes(s)).length
  expect(count('api.github')).toBe(3)
  await service.search('legal')
  expect(count('catalog.test')).toBe(1)
  clock.mockReturnValue(now + 31 * 60_000)
  await service.search('legal')
  expect(count('catalog.test')).toBe(2)
  await new SkillDiscoveryService().search('legal')
  expect(count('api.github')).toBe(3)
  clock.mockReturnValue(now + 7 * 3600_000)
  mocks.fetch.mockImplementation(async (url: string) => {
    if (url.includes('github')) return new Response('', { status: 429 })
    if (url.includes('catalog.test')) return new Response('', { status: 404 })
    throw new Error('timeout')
  })
  const stale = await service.search('contract')
  expect(count('api.github')).toBeGreaterThan(3)
  expect(stale.some((i) => i.source_tier === 'official')).toBe(true)
  expect(stale.some((i) => i.source_tier === 'curated')).toBe(false)
})
it('rejects private queries before network access and rejects untrusted catalog data', async () => {
  const service = new SkillDiscoveryService()
  for (const q of ['a@company.test', 'sk-demo', 'c:\\test', 'abc\nxyz', 'a'.repeat(201)])
    await expect(service.search(q)).rejects.toThrow()
  await expect(service.search('legal', 11)).rejects.toThrow()
  expect(mocks.fetch).not.toHaveBeenCalled()
  mocks.fetch.mockImplementation(async () => Response.json([{ ...selected, url: 'https://untrusted.test' }]))
  mocks.list.mockResolvedValue([])
  expect(await service.search('contract')).toEqual([])
  expect(service.isCurated(selected.install_source)).toBe(false)
})
