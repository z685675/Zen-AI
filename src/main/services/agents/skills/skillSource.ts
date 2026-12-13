import { net } from 'electron'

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

export async function skillBytes(url: string, limit: number, signal: AbortSignal) {
  signal.throwIfAborted()
  const response = await net.fetch(url, {
    signal,
    credentials: 'omit',
    redirect: 'error',
    headers: { 'User-Agent': 'Zen-AI' }
  })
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
export async function skillJson(url: string, signal = AbortSignal.timeout(8000)): Promise<unknown> {
  return JSON.parse((await skillBytes(url, 4 * 1024 * 1024, signal)).toString('utf8'))
}

export async function downloadSkill(source: SkillSource, task?: AbortSignal) {
  const deadline = AbortSignal.timeout(60000)
  const signal = task ? AbortSignal.any([task, deadline]) : deadline
  const fetchZip = (url: string) => skillBytes(url, 64 * 1024 * 1024, signal)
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
