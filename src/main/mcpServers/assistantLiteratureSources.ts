import { createHash } from 'node:crypto'

import { XMLParser, XMLValidator } from 'fast-xml-parser'

import { parsePublicWebUrl } from './publicWebNetwork'

export const literatureDatabases = ['openalex', 'crossref', 'arxiv'] as const
export type LiteratureDatabase = (typeof literatureDatabases)[number]

type Work = {
  doi: string | null
  arxiv_id: string | null
  title: string
  authors: string[]
  year: number | null
  venue: string
  publisher: string
  url: string
  abstract: string | null
  abstract_truncated: boolean
  cited_by_count: number | null
  open_access_pdf: string | null
  content_links: Array<{ url: string; content_type: string; access_verified: false }>
}

const list = <T>(value: T | T[] | undefined): T[] =>
  Array.isArray(value) ? value : value === undefined || value === null ? [] : [value]

function plain(value: unknown) {
  if (typeof value !== 'string') return ''
  const entities: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }
  return value
    .replace(/<[^>]*>/g, ' ')
    .replace(/&(amp|lt|gt|quot|apos);/g, (_, name: string) => entities[name])
    .replace(/\s+/g, ' ')
    .trim()
}

function doiId(value: unknown) {
  const doi = plainDoi(value)
  return /^10\.\d{4,9}\/\S{1,280}$/.test(doi) ? doi : null
}

function plainDoi(value: unknown) {
  return typeof value === 'string'
    ? value
        .trim()
        .replace(/^(?:https?:\/\/(?:dx\.)?doi\.org\/|doi:\s*)/i, '')
        .toLowerCase()
    : ''
}

function arxivId(value: string) {
  const id = value
    .trim()
    .replace(/^https?:\/\/(?:www\.)?arxiv\.org\/(?:abs|pdf)\//i, '')
    .replace(/\.pdf$/i, '')
  const match = /^(\d{4}\.\d{4,5}|[a-z.-]+\/\d{7})(?:v\d+)?$/i.exec(id)
  return match?.[1].toLowerCase() ?? null
}

function publicHttps(value: unknown) {
  if (typeof value !== 'string' || value.length > 4096) return null
  try {
    const url = parsePublicWebUrl(value, ['https:'])
    return url.port ? null : url.href
  } catch {
    return null
  }
}

function normalizeWork(value: Partial<Work> & { title: string; abstract?: string | null }): Work {
  const doi = doiId(value.doi)
  const authors = (value.authors ?? [])
    .map((author) => plain(author).slice(0, 120))
    .filter(Boolean)
    .slice(0, 5)
  const abstract = plain(value.abstract)
  return {
    doi,
    arxiv_id: value.arxiv_id ?? (doi?.startsWith('10.48550/arxiv.') ? arxivId(doi.slice(15)) : null),
    title: plain(value.title).slice(0, 400),
    authors,
    year: typeof value.year === 'number' && Number.isInteger(value.year) ? value.year : null,
    venue: plain(value.venue).slice(0, 160),
    publisher: plain(value.publisher).slice(0, 160),
    url: doi ? 'https://doi.org/' + doi.split('/').map(encodeURIComponent).join('/') : (publicHttps(value.url) ?? ''),
    abstract: abstract.slice(0, 1600) || null,
    abstract_truncated: abstract.length > 1600,
    cited_by_count:
      typeof value.cited_by_count === 'number' &&
      Number.isSafeInteger(value.cited_by_count) &&
      value.cited_by_count >= 0
        ? value.cited_by_count
        : null,
    open_access_pdf: value.open_access_pdf ?? null,
    content_links: value.content_links ?? []
  }
}

type CrossrefItem = {
  DOI?: string
  title?: string[]
  author?: Array<{ given?: string; family?: string }>
  published?: { 'date-parts'?: number[][] }
  'container-title'?: string[]
  publisher?: string
  URL?: string
  abstract?: string
  link?: Array<{ URL?: string; 'content-type'?: string }>
  'is-referenced-by-count'?: number
}

function crossref(data: string) {
  const items: CrossrefItem[] = JSON.parse(data)?.message?.items
  if (!Array.isArray(items)) throw new Error('Invalid Crossref response')
  return items
    .filter((item) => item && doiId(item.DOI))
    .map((item) =>
      normalizeWork({
        doi: item.DOI,
        title: item.title?.[0] ?? '',
        authors: list(item.author)
          .filter(Boolean)
          .map((author) => [author.given, author.family].filter(Boolean).join(' ')),
        year: item.published?.['date-parts']?.[0]?.[0],
        venue: item['container-title']?.[0],
        publisher: item.publisher,
        url: item.URL,
        abstract: item.abstract,
        cited_by_count: item['is-referenced-by-count'],
        content_links: list(item.link)
          .slice(0, 2)
          .flatMap((link) => {
            const url = publicHttps(link?.URL)
            return url ? [{ url, content_type: plain(link['content-type']).slice(0, 80), access_verified: false }] : []
          })
      })
    )
}

function restoreOpenAlexAbstract(index: unknown) {
  if (!index || typeof index !== 'object' || Array.isArray(index)) return ''
  const words: string[] = []
  for (const [word, positions] of Object.entries(index)) {
    if (!Array.isArray(positions)) continue
    for (const position of positions)
      if (Number.isInteger(position) && position >= 0 && position < 1601) words[position] = word.slice(0, 1601)
  }
  return words.filter(Boolean).join(' ').slice(0, 1601)
}

type OpenAlexItem = {
  id?: string
  doi?: string
  display_name?: string
  title?: string
  authorships?: Array<{ author?: { display_name?: string } }>
  publication_year?: number
  primary_location?: { source?: { display_name?: string; host_organization_name?: string } }
  best_oa_location?: { pdf_url?: string }
  open_access?: { is_oa?: boolean; oa_url?: string }
  cited_by_count?: number
  abstract_inverted_index?: unknown
}

function openAlex(data: string) {
  const items: OpenAlexItem[] = JSON.parse(data)?.results
  if (!Array.isArray(items)) throw new Error('Invalid OpenAlex response')
  return items.filter(Boolean).map((item) => {
    const source = item.primary_location?.source
    const fallback = item.open_access?.is_oa !== false && publicHttps(item.open_access?.oa_url)
    return normalizeWork({
      doi: item.doi,
      title: item.title || item.display_name || '',
      url: item.id,
      authors: list(item.authorships).map((entry) => entry?.author?.display_name ?? ''),
      year: item.publication_year,
      venue: source?.display_name,
      publisher: source?.host_organization_name,
      abstract: restoreOpenAlexAbstract(item.abstract_inverted_index),
      cited_by_count: item.cited_by_count,
      open_access_pdf:
        publicHttps(item.best_oa_location?.pdf_url) ??
        (fallback && /\.pdf(?:[?#]|$)|\/pdf(?:[/?#]|$)/i.test(fallback) ? fallback : null)
    })
  })
}

function arxiv(data: string) {
  if (/<!DOCTYPE|<!ENTITY/i.test(data) || XMLValidator.validate(data) !== true)
    throw new Error('Invalid arXiv Atom response')
  type Entry = {
    id?: string
    title?: string
    summary?: string
    published?: string
    doi?: string
    journal_ref?: string
    author?: { name?: string } | Array<{ name?: string }>
  }
  const feed = new XMLParser({ removeNSPrefix: true, parseTagValue: false }).parse(data)?.feed as
    | { entry?: Entry | Entry[] }
    | undefined
  if (feed === undefined) throw new Error('Invalid arXiv Atom feed')
  return list(feed.entry).flatMap((entry) => {
    if (typeof entry?.id !== 'string') return []
    const id = arxivId(entry.id)
    if (!id) return []
    const year = /^\d{4}(?=-)/.exec(entry.published ?? '')
    return [
      normalizeWork({
        doi: entry.doi,
        arxiv_id: id,
        title: entry.title ?? '',
        authors: list(entry.author).map((author) => author?.name ?? ''),
        year: year ? Number(year[0]) : null,
        venue: entry.journal_ref || 'arXiv',
        url: 'https://arxiv.org/abs/' + id,
        abstract: entry.summary,
        open_access_pdf: 'https://arxiv.org/pdf/' + id + '.pdf'
      })
    ]
  })
}

export const literatureParsers = { crossref, openalex: openAlex, arxiv }

type RankedWork = Work & { source_databases: LiteratureDatabase[]; rank: number }

function keys(work: Work) {
  const title = work.title
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\p{P}\p{S}\s]+/gu, '')
  return [work.doi && 'doi:' + work.doi, work.arxiv_id && 'arxiv:' + work.arxiv_id, title && 'title:' + title].filter(
    (key): key is string => Boolean(key)
  )
}

function consolidate(primary: RankedWork, other: RankedWork) {
  const abstract = primary.abstract || other.abstract
  const publisher = primary.publisher || other.publisher
  const venue = primary.venue && primary.venue !== 'arXiv' ? primary.venue : other.venue || primary.venue
  return {
    ...primary,
    title: primary.title || other.title,
    doi: primary.doi || other.doi,
    arxiv_id: primary.arxiv_id || other.arxiv_id,
    authors: primary.authors.length ? primary.authors : other.authors,
    year: primary.year ?? other.year,
    venue,
    publisher,
    url: !primary.doi && other.doi ? other.url : primary.url || other.url,
    abstract,
    abstract_truncated: primary.abstract ? primary.abstract_truncated : other.abstract_truncated,
    cited_by_count: primary.cited_by_count ?? other.cited_by_count,
    open_access_pdf: primary.open_access_pdf || other.open_access_pdf,
    content_links: [
      ...new Map([...primary.content_links, ...other.content_links].map((link) => [link.url, link])).values()
    ].slice(0, 2),
    rank: Math.min(primary.rank, other.rank),
    source_databases: [...new Set([...primary.source_databases, ...other.source_databases])]
  }
}

export function mergeLiteratureWorks(results: Array<{ database: LiteratureDatabase; works: Work[] }>) {
  const groups = new Set<RankedWork>()
  const aliases = new Map<string, RankedWork>()
  const groupKeys = new Map<RankedWork, string[]>()
  for (const { database, works } of results) {
    for (const [rank, work] of works.entries()) {
      const own = keys(work)
      if (!own.length) continue
      const matches = [...new Set(own.flatMap((key) => aliases.get(key) ?? []))]
      let combined: RankedWork = { ...work, rank, source_databases: [database] }
      const allKeys = new Set(own)
      for (const match of matches) {
        combined = consolidate(match, combined)
        for (const key of groupKeys.get(match) ?? []) allKeys.add(key)
        groups.delete(match)
        groupKeys.delete(match)
      }
      groups.add(combined)
      groupKeys.set(combined, [...allKeys])
      for (const key of allKeys) aliases.set(key, combined)
    }
  }
  return [...groups].map(({ rank, ...work }) => ({ rank, work }))
}

function escapeBibTeX(value: string) {
  const escapes: Record<string, string> = {
    '\\': '\\textbackslash{}',
    '{': '\\{',
    '}': '\\}',
    '%': '\\%',
    '&': '\\&',
    _: '\\_',
    '#': '\\#',
    $: '\\$',
    '~': '\\textasciitilde{}',
    '^': '\\textasciicircum{}'
  }
  return value.replace(/[\\{}%&_#$~^]/g, (character) => escapes[character]).replace(/[\r\n]/g, ' ')
}

export function workBibTeX(work: Work) {
  const identifier = work.doi ?? work.arxiv_id ?? work.title.toLowerCase()
  const token = identifier
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 64)
  const suffix = createHash('sha256').update(identifier).digest('hex').slice(0, 12)
  const fields = {
    title: work.title,
    author: work.authors.map((author) => '{' + escapeBibTeX(author) + '}').join(' and '),
    year: work.year,
    journal: work.venue,
    publisher: work.publisher,
    doi: work.doi,
    eprint: work.arxiv_id,
    archivePrefix: work.arxiv_id && 'arXiv',
    url: work.url
  }
  const entries = Object.entries(fields).flatMap(([key, value]) =>
    value ? ['  ' + key + ' = {' + (key === 'author' ? value : escapeBibTeX(String(value))) + '}'] : []
  )
  return (
    '@' +
    (work.venue && work.venue !== 'arXiv' ? 'article' : 'misc') +
    '{zen-' +
    (token ? token + '-' : '') +
    suffix +
    ',\n' +
    entries.join(',\n') +
    '\n}'
  )
}
