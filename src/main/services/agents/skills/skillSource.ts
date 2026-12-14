import { createHash } from 'node:crypto'

import { managedApiFetch } from '@main/services/modelTransport/apiFetch'

export const DEFAULT_CURATED_CATALOG_URL = 'https://download.925636.xyz/zen-ai/skill-catalog.json'
const trustedArchiveOrigin = new URL(DEFAULT_CURATED_CATALOG_URL).origin
const isLoopback = (url: URL) => url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname)

export function curatedCatalogUrl(value: string) {
  const url = new URL(value)
  if (url.username || url.password || url.hash || !(url.protocol === 'https:' || isLoopback(url)))
    throw new Error('Invalid catalog URL')
  return url
}

export function curatedArchiveUrl(value: string, catalog: URL) {
  const url = new URL(value, catalog)
  const trusted = url.origin === trustedArchiveOrigin && url.pathname.startsWith('/zen-ai/skills/')
  if (
    url.username ||
    url.password ||
    url.hash ||
    /%(?:25|2e|2f|5c)/i.test(url.pathname) ||
    !url.pathname.endsWith('.zip') ||
    (url.origin !== catalog.origin && !trusted) ||
    !(url.protocol === 'https:' || isLoopback(url))
  )
    throw new Error('Invalid curated ZIP URL')
  return url.href
}

export const officialRepos = new Map([
  ['anthropics/knowledge-work-plugins', 'Anthropic Official'],
  ['anthropics/skills', 'Anthropic Official'],
  ['openai/plugins', 'OpenAI Official'],
  ['google/skills', 'Google Official']
])

export function validSegment(value: string) {
  return (
    /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,99}$/.test(value) &&
    !value.includes('..') &&
    !value.endsWith('.') &&
    !/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(value)
  )
}
export function parseSkillSource(id: string) {
  const fail = () => {
    throw new Error('Invalid skill source or repository path')
  }
  if (typeof id !== 'string' || id.length > 512) return fail()
  const archive = /^curated-archive:([a-z0-9][a-z0-9-]{0,63})@sha256:([a-f0-9]{64})$/.exec(id)
  if (archive && validSegment(archive[1])) {
    const [, slug, digest] = archive
    return {
      id,
      tier: 'curated',
      kind: 'curated-archive',
      slug,
      digest,
      dir: '',
      url: DEFAULT_CURATED_CATALOG_URL
    } as const
  }
  const match = /^(official|curated|skills\.sh|claude-plugins|clawhub):([^@]+)(?:@([a-f0-9]{40}))?$/i.exec(id)
  if (!match) return fail()
  const [, kind, body, sha] = match
  const parts = body.split('/')
  if (!parts.every(validSegment)) return fail()
  const [owner, repo, ...dirs] = parts
  const tier = kind === 'official' ? 'official' : kind === 'curated' ? 'curated' : 'community'
  if (kind === 'clawhub') {
    if (parts.length !== 1 || sha) return fail()
    return {
      id,
      tier: 'community' as const,
      kind,
      repo: owner,
      slug: owner,
      dir: '',
      sha: undefined,
      url: 'https://clawhub.ai/skills/' + owner
    }
  }
  if (
    !repo ||
    !/^[a-z0-9][a-z0-9-]{0,38}$/i.test(owner) ||
    (!dirs.length && kind !== 'skills.sh') ||
    (kind === 'skills.sh' && dirs.length > 1)
  )
    return fail()
  const slug = owner + '/' + repo
  if (kind === 'official' && !officialRepos.has(slug)) return fail()
  if (!['official', 'curated', 'claude-plugins', 'skills.sh'].includes(kind)) return fail()
  const dir = dirs.join('/')
  return {
    id,
    tier,
    kind,
    repo,
    slug,
    dir,
    sha,
    url: 'https://github.com/' + slug + (dir ? '/tree/' + (sha ?? 'HEAD') + '/' + dir : '')
  } as const
}
export type SkillSource = ReturnType<typeof parseSkillSource>

let directSkillSession: Promise<Electron.Session> | undefined

export type SkillFetchAuth = { apiKey: string }
export type ManagedSkillGateway = { baseURL: string; apiKey: string }

let activeManagedSkillGateway: ManagedSkillGateway | undefined
let activeManagedSkillGatewayVersion = 0

export function setManagedSkillGateway(gateway?: ManagedSkillGateway) {
  if (
    activeManagedSkillGateway?.baseURL === gateway?.baseURL &&
    activeManagedSkillGateway?.apiKey === gateway?.apiKey
  ) {
    return
  }
  activeManagedSkillGateway = gateway
  activeManagedSkillGatewayVersion++
}

export function getManagedSkillGateway() {
  return { gateway: activeManagedSkillGateway, version: activeManagedSkillGatewayVersion }
}

export async function skillBytes(
  url: string,
  limit: number,
  signal: AbortSignal,
  direct = false,
  auth?: SkillFetchAuth
) {
  signal.throwIfAborted()
  const headers: Record<string, string> = { 'User-Agent': 'Zen-AI' }
  if (auth?.apiKey) headers.Authorization = 'Bearer ' + auth.apiKey
  let response: Response
  if (auth?.apiKey) {
    response = await managedApiFetch(url, {
      signal,
      credentials: 'omit',
      redirect: 'error',
      headers
    })
  } else {
    const electron = await import('electron')
    const needsDirectSession = direct && new URL(url).protocol === 'https:'
    if (needsDirectSession) {
      directSkillSession ??= (async () => {
        const isolated = electron.session.fromPartition('zen-curated-public')
        await isolated.setProxy({ mode: 'direct' })
        return isolated
      })().catch((error) => {
        directSkillSession = undefined
        throw error
      })
    }
    const network = needsDirectSession ? await directSkillSession! : electron.net
    response = await network.fetch(url, {
      signal,
      credentials: 'omit',
      redirect: 'error',
      headers
    })
  }
  if (!response.ok || !response.body || response.redirected || Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel()
    throw new Error('Skill download rejected (HTTP ' + response.status + ')')
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let bytes = 0
  try {
    while (true) {
      signal.throwIfAborted()
      const { value, done } = await reader.read()
      if (done) break
      if ((bytes += value.byteLength) > limit) throw new Error('Skill download too large')
      chunks.push(value)
    }
    return Buffer.concat(chunks, bytes)
  } finally {
    await reader.cancel().catch(() => undefined)
  }
}
export async function skillJson(
  url: string,
  signal = AbortSignal.timeout(8000),
  direct = false,
  auth?: SkillFetchAuth
): Promise<unknown> {
  return JSON.parse((await skillBytes(url, 4 * 1024 * 1024, signal, direct, auth)).toString('utf8'))
}

export async function downloadSkill(
  source: SkillSource,
  task?: AbortSignal,
  listing?: { url: string; catalog: URL; auth?: SkillFetchAuth }
) {
  const deadline = AbortSignal.timeout(60000)
  const signal = task ? AbortSignal.any([task, deadline]) : deadline
  const fetchZip = (url: string) => skillBytes(url, 64 * 1024 * 1024, signal)
  if (source.kind === 'curated-archive') {
    if (!listing) throw new Error('Unverified curated listing')
    const bytes = await skillBytes(
      curatedArchiveUrl(listing.url, listing.catalog),
      64 * 1024 * 1024,
      signal,
      !listing.auth,
      listing.auth
    )
    if (createHash('sha256').update(bytes).digest('hex') !== source.digest)
      throw new Error('Curated ZIP SHA-256 verification failed')
    return bytes
  }
  if (source.kind === 'clawhub') return fetchZip('https://api.clawhub.ai/api/v1/skills/' + source.slug + '/download')
  const base = 'https://codeload.github.com/' + source.slug + '/zip/'
  if (source.sha) return fetchZip(base + source.sha)
  let branch = ''
  try {
    const meta = (await skillJson('https://api.github.com/repos/' + source.slug, signal)) as {
      default_branch?: unknown
    }
    if (typeof meta.default_branch === 'string' && meta.default_branch.split('/').every(validSegment))
      branch = meta.default_branch
  } catch {
    signal.throwIfAborted()
  }
  for (const ref of new Set([branch, 'main', 'master'])) {
    if (!ref) continue
    try {
      return await fetchZip(base + 'refs/heads/' + ref)
    } catch (e) {
      signal.throwIfAborted()
      if (!(e instanceof Error) || !e.message.includes('HTTP 404')) throw e
    }
  }
  throw new Error('No downloadable skill branch')
}
