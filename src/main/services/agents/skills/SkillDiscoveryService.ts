import fs from 'node:fs/promises'
import path from 'node:path'

import { getDataPath } from '@main/utils'
import packs from '@shared/config/skill-packs.lock.json'
import * as z from 'zod'

import { curatedCatalogSchema, skillCatalogFields as fields, skillCatalogRows as rows } from './skillCatalogSchema'
import { SkillRepository } from './SkillRepository'
import {
  curatedArchiveUrl,
  curatedCatalogUrl,
  DEFAULT_CURATED_CATALOG_URL,
  type ManagedSkillGateway,
  officialRepos,
  parseSkillSource,
  type SkillFetchAuth,
  skillJson
} from './skillSource'

type Candidate = z.infer<typeof fields>
const cacheSchema = z.record(z.string(), z.object({ time: z.number(), items: rows }))
type Cache = z.infer<typeof cacheSchema>
export type SkillDiscoveryItem = Candidate & {
  source_tier: 'installed' | 'official' | 'curated' | 'community'
  provider_label: string
  repo_url: string | null
  installed: boolean
  enabled: boolean
}
const domains = [
  ['合同', '法务', '法務', '法律', 'legal', 'contract'],
  ['财务', '財務', '账目', '帳目', '会计', '會計', 'finance', 'accounting'],
  ['营销', '行銷', '推广', 'marketing', 'campaign'],
  ['销售', '銷售', 'sales'],
  ['客服', 'support'],
  ['数据', 'data', 'analytics'],
  ['地图', 'gis', 'maps'],
  ['表格', 'excel', 'xlsx'],
  ['演示', '幻灯片', 'pptx', 'slides'],
  ['文档', 'word', 'docx'],
  ['统计', 'statistics', 'biostatistics'],
  [
    '论文',
    '論文',
    '文献',
    '文獻',
    '科研',
    '学术',
    '學術',
    '润色',
    '潤色',
    '翻译',
    '翻譯',
    'paper',
    'academic',
    'polish',
    'translate'
  ],
  ['基金', '国自然', '國自然', '申报', '申報', '课题', '課題', 'grant', 'nsfc', 'proposal'],
  ['招标', '招標', '投标', '投標', '标书', '標書', 'bid', 'rfp']
]
function keywords(query: string) {
  const terms = new Set(query.toLowerCase().split(/\s+/))
  for (const group of domains)
    if (group.some((term) => query.toLowerCase().includes(term))) for (const term of group) terms.add(term)
  return [...terms]
}
export function publicKeywords(value: unknown) {
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    Array.from(value).length > 200 ||
    !/^[-\p{L}\p{N} +#_]+$/u.test(value) ||
    /sk-|gh[pousr]_|bearer|password|secret|api[_ -]?key|\d{7,}|[a-z0-9]{32}|\u5bc6\u7801|\u5bc6\u94a5/iu.test(value)
  )
    throw new Error('Use public domain keywords only. Never include private file content, identifiers or credentials.')
  return value.trim()
}
function external(item: Candidate, label: string): SkillDiscoveryItem {
  const source = parseSkillSource(item.install_source)
  return {
    ...item,
    source_tier: source.tier,
    provider_label: label,
    repo_url: source.kind === 'curated-archive' ? (item.archive_url ?? source.url) : source.url,
    installed: false,
    enabled: false
  }
}
function officialItem(repo: string, dir: string, name: string, description = '', sha?: string) {
  const install_source = 'official:' + repo + '/' + dir + (sha ? '@' + sha : '')
  try {
    parseSkillSource(install_source)
    return [fields.parse({ install_source, name, description: description.slice(0, 500) })]
  } catch {
    return []
  }
}
const pluginSchema = z.object({
  name: z.string(),
  description: z.string().optional(),
  source: z.union([z.string(), z.object({ path: z.string() })]).optional(),
  path: z.string().optional()
})
async function officialCatalog(repo: string) {
  const signal = AbortSignal.timeout(8000)
  if (repo === 'openai/plugins') {
    for (const file of ['marketplace.json', 'api_marketplace.json']) {
      try {
        const data = await skillJson(
          'https://raw.githubusercontent.com/' + repo + '/main/.agents/plugins/' + file,
          signal
        )
        const parsed = z.object({ plugins: z.array(z.unknown()) }).parse(data)
        const items = parsed.plugins.flatMap((row) => {
          const p = pluginSchema.safeParse(row)
          if (!p.success) return []
          const { name, source, description } = p.data
          const dir = typeof source === 'string' ? source : (source?.path ?? p.data.path ?? 'plugins/' + name)
          return officialItem(repo, dir.replace(/^\.\//, ''), name, description)
        })
        if (items.length) return items
      } catch {
        signal.throwIfAborted()
      }
    }
  }
  const tree = z
    .object({
      sha: z
        .string()
        .regex(/^[a-f0-9]{40}$/i)
        .optional(),
      tree: z.array(z.object({ path: z.string() }))
    })
    .parse(await skillJson('https://api.github.com/repos/' + repo + '/git/trees/HEAD?recursive=1', signal))
  const dirs = new Set<string>()
  for (const { path: file } of tree.tree) {
    const plugin = /^(.+)\/\.(?:claude|codex)-plugin\/plugin\.json$/.exec(file)
    if (plugin) dirs.add(plugin[1])
    if (file.endsWith('/SKILL.md')) {
      const dir = path.posix.dirname(file)
      const group = /^(.+)\/skills\/[^/]+$/.exec(dir)
      if (group) dirs.add(group[1])
      dirs.add(dir)
    }
  }
  return [...dirs].flatMap((dir) => officialItem(repo, dir, path.posix.basename(dir))).slice(0, 4000)
}

const markets = [
  ['skills.sh', 'https://skills.sh/api/search'],
  ['claude-plugins.dev', 'https://claude-plugins.dev/api/skills'],
  ['clawhub.ai', 'https://clawhub.ai/api/v1/search']
]
async function community([label, url]: string[], query: string) {
  const json = await skillJson(url + '?q=' + encodeURIComponent(query))
  const data = z
    .object({ results: z.array(z.unknown()).optional(), skills: z.array(z.unknown()).optional() })
    .parse(json)
  return (data.skills ?? data.results ?? []).slice(0, 30).flatMap((row) => {
    try {
      const s = z
        .object({
          id: z.string().optional(),
          name: z.string().optional(),
          description: z.string().nullish(),
          slug: z.string().optional(),
          displayName: z.string().optional(),
          summary: z.string().nullish(),
          metadata: z.object({ repoOwner: z.string(), repoName: z.string(), directoryPath: z.string() }).optional()
        })
        .parse(row)
      const m = s.metadata
      let source: string
      if (label === 'skills.sh' && s.id) source = 'skills.sh:' + s.id
      else if (label === 'clawhub.ai' && s.slug) source = 'clawhub:' + s.slug
      else if (label === 'claude-plugins.dev' && m)
        source = 'claude-plugins:' + m.repoOwner + '/' + m.repoName + '/' + m.directoryPath
      else return []
      return [
        external(
          fields.parse({
            name: s.name ?? s.displayName,
            description: (s.description ?? s.summary ?? '').slice(0, 500),
            install_source: source
          }),
          label
        )
      ]
    } catch {
      return []
    }
  })
}

export class SkillDiscoveryService {
  private catalog?: Cache
  private pending?: Promise<SkillDiscoveryItem[]>
  private retry = new Map<string, number>()
  private selection?: { until: number; items: Candidate[] }
  private loading?: Promise<Candidate[]>
  private async official() {
    const file = path.join(getDataPath('Cache'), 'official-skill-catalog.json')
    if (!this.catalog) {
      try {
        this.catalog = cacheSchema.parse(JSON.parse(await fs.readFile(file, 'utf8')))
      } catch {
        this.catalog = {}
      }
    }
    const cache = this.catalog
    let changed = false
    const results = await Promise.allSettled(
      [...officialRepos].map(async ([repo, label]) => {
        const now = Date.now()
        if ((!cache[repo] || now - cache[repo].time >= 6 * 3600_000) && (this.retry.get(repo) ?? 0) <= now) {
          try {
            const items = await officialCatalog(repo)
            if (!items.length) throw new Error('Empty catalog')
            cache[repo] = { time: now, items }
            changed = true
          } catch {
            this.retry.set(repo, now + 60_000)
          }
        }
        return (cache[repo]?.items ?? [])
          .filter((item) => item.install_source.startsWith('official:' + repo + '/'))
          .map((item) => external(item, label))
      })
    )
    if (changed) {
      const temp = file + '.tmp'
      try {
        await fs.writeFile(temp, JSON.stringify(cache))
        await fs.rename(temp, file)
      } catch {
        /* Cache is optional. */
      }
    }
    return results.flatMap((row) => (row.status === 'fulfilled' ? row.value : []))
  }
  private catalogAuth?: SkillFetchAuth
  constructor(private readonly gateway?: ManagedSkillGateway) {}
  private async curated() {
    const gateway = this.gateway
    if (this.selection && this.selection.until > Date.now()) return this.selection.items
    const explicit = process.env.ZEN_SKILL_CATALOG_URL?.trim()
    if (!explicit && gateway?.baseURL && gateway.apiKey) {
      try {
        const gatewayUrl = curatedCatalogUrl(new URL('/v1/skills/catalog', gateway.baseURL).href)
        const auth: SkillFetchAuth = { apiKey: gateway.apiKey }
        const items = curatedCatalogSchema(gatewayUrl).parse(await skillJson(gatewayUrl.href, undefined, false, auth))
        if (items.length > 0) {
          for (const item of items) {
            if (item.archive_url) item.archive_url = curatedArchiveUrl(item.archive_url, gatewayUrl)
          }
          this.catalogUrl = gatewayUrl
          this.catalogAuth = auth
          this.selection = { items, until: Date.now() + 300_000 }
          return items
        }
      } catch {
        // Fall through to the static fallback catalog.
      }
    }
    try {
      const url = curatedCatalogUrl(explicit || DEFAULT_CURATED_CATALOG_URL)
      const items = curatedCatalogSchema(url).parse(
        await skillJson(url.href, undefined, url.href === DEFAULT_CURATED_CATALOG_URL)
      )
      for (const item of items) {
        if (item.archive_url) item.archive_url = curatedArchiveUrl(item.archive_url, url)
      }
      this.catalogUrl = url
      this.catalogAuth = undefined
      this.selection = { items, until: Date.now() + 1800_000 }
      return items
    } catch {
      this.selection = { items: [], until: Date.now() + 60_000 }
      this.catalogAuth = undefined
      return []
    }
  }
  private catalogUrl?: URL
  curatedArchive(id: string) {
    if (!this.catalogUrl || !this.isCurated(id)) return undefined
    const url = this.selection?.items.find((item) => item.install_source === id)?.archive_url
    return url ? { url, catalog: this.catalogUrl, auth: this.catalogAuth } : undefined
  }
  isCurated(id: string) {
    return Boolean(
      this.selection && this.selection.until > Date.now() && this.selection.items.some((s) => s.install_source === id)
    )
  }
  async search(raw: unknown, limit: unknown = 8) {
    const query = publicKeywords(raw)
    if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 10)
      throw new Error('Limit must be 1-10')
    const terms = keywords(query)
    const found: SkillDiscoveryItem[] = []
    const seen = new Set<string>()
    const add = (item: SkillDiscoveryItem) => {
      const key = item.name.toLowerCase().replace(/^zen-/, '').trim()
      if (seen.has(key) || found.length >= limit) return
      const text = [key, item.description, ...item.tags].join(' ').toLowerCase()
      if (item.source_tier !== 'community' && !terms.some((term) => text.includes(term))) return
      seen.add(key)
      found.push(item)
    }
    for (const skill of await SkillRepository.getInstance()
      .list()
      .catch(() => [])) {
      add({
        name: skill.name,
        description: skill.description?.slice(0, 500) ?? '',
        install_source: 'installed:' + skill.folderName,
        source_tier: 'installed',
        provider_label: 'Installed',
        repo_url: null,
        installed: true,
        enabled: skill.isEnabled,
        tags: skill.tags
      })
    }
    for (const pack of packs)
      add({
        name: pack.name,
        description: 'Built-in ' + pack.name,
        install_source: 'installed:' + pack.name,
        source_tier: 'installed',
        provider_label: 'Zen AI',
        repo_url: null,
        installed: true,
        enabled: true,
        tags: []
      })
    if (found.length === limit) return found
    this.pending ??= this.official().finally(() => {
      this.pending = undefined
    })
    this.loading ??= this.curated().finally(() => {
      this.loading = undefined
    })
    const [official, selected] = await Promise.allSettled([this.pending, this.loading] as const)
    if (official.status === 'fulfilled') official.value.forEach(add)
    if (selected.status === 'fulfilled') selected.value.forEach((item) => add(external(item, 'Zen AI Curated')))
    if (found.length < limit) {
      const results = await Promise.allSettled(markets.map((m) => community(m, query)))
      for (const row of results) if (row.status === 'fulfilled') row.value.forEach(add)
    }
    return found
  }
}
export const skillDiscovery = new SkillDiscoveryService()

// Each runtime owns its managedSearch object. Never share a verified listing across runtimes.
const sessions = new WeakMap<ManagedSkillGateway, SkillDiscoveryService>()
export function discoveryFor(gateway?: ManagedSkillGateway) {
  if (!gateway) return skillDiscovery
  let service = sessions.get(gateway)
  if (!service) {
    service = new SkillDiscoveryService(gateway)
    sessions.set(gateway, service)
  }
  return service
}
