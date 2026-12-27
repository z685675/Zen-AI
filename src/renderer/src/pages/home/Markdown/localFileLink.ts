import type { MarkdownFileLinkContextValue } from './MarkdownFileLinkContext'

/** Only local, absolute paths may use the file IPC. Never pass URL schemes or shares to the shell. */
export function localFilePath(href: string): string | undefined {
  // oxlint-disable-next-line no-control-regex -- Reject null bytes before URL decoding.
  if (!href || /[\0\r\n]/.test(href)) return
  let value = href
  try {
    if (/^file:/i.test(value)) {
      const url = new URL(value)
      if (url.hostname && url.hostname !== 'localhost') return
      if (url.username || url.password || url.port || url.search || url.hash) return
      value = url.pathname
      if (/^\/[a-z]:\//i.test(value)) value = value.slice(1)
    }
    value = decodeURIComponent(value)
  } catch {
    return
  }
  // oxlint-disable-next-line no-control-regex -- A URL can contain percent-encoded control characters.
  if (/[\0\r\n]/.test(value) || (value.includes('\\') && !/^[a-z]:[\\/]/i.test(value))) return
  if (/^[a-z]:[\\/]/i.test(value)) return value.replace(/\\/g, '/')
  if (value.startsWith('/') && !value.startsWith('//')) return value
  return
}

const normalizeAbsolutePath = (input: string) => input.replace(/\\/g, '/').replace(/\/+$/, '')

/**
 * Resolve a relative Markdown file link (e.g. `report.html`, `./assets/a.png`)
 * against registered session deliverables or the active assistant workspace root.
 * Rejects URI schemes, anchors, protocol-relative URLs, and parent-directory traversal.
 */
export function resolveRelativeLocalFilePath(
  href: string,
  context: MarkdownFileLinkContextValue
): string | undefined {
  // oxlint-disable-next-line no-control-regex -- Reject control characters before decoding.
  if (!href || /[\0\r\n]/.test(href)) return
  const trimmed = href.trim()
  if (
    !trimmed ||
    trimmed.startsWith('#') ||
    trimmed.startsWith('//') ||
    /^[a-z][a-z0-9+.-]*:/i.test(trimmed)
  ) {
    return
  }
  const withoutHashOrQuery = trimmed.split('#')[0].split('?')[0]
  if (!withoutHashOrQuery) return

  let decoded: string
  try {
    decoded = decodeURIComponent(withoutHashOrQuery)
  } catch {
    return
  }
  // oxlint-disable-next-line no-control-regex -- Reject decoded control characters.
  if (!decoded || /[\0\r\n]/.test(decoded) || /^[a-z]:/i.test(decoded)) return

  const rawSegments = decoded.replace(/\\/g, '/').split('/')
  if (rawSegments[0] === '') return
  const segments: string[] = []
  for (const seg of rawSegments) {
    if (!seg || seg === '.') continue
    if (seg === '..') return
    segments.push(seg)
  }
  if (!segments.length) return
  const relative = segments.join('/')

  // 1. Prefer exact suffix match among registered session deliverables (handles subfolders too)
  if (context.artifactPaths?.length) {
    const matchTarget = '/' + relative.toLowerCase()
    for (const candidate of context.artifactPaths) {
      const normalized = normalizeAbsolutePath(candidate)
      if (!localFilePath(normalized)) continue
      const comparable = normalized.toLowerCase()
      if (comparable.endsWith(matchTarget)) {
        return normalized
      }
    }
  }

  // 2. Fallback to resolving strictly inside the active assistant workspace root
  const root = context.workspaceRoots?.[0]
  if (!root) return
  const normalizedRoot = localFilePath(normalizeAbsolutePath(root))
  if (!normalizedRoot) return
  return `${normalizedRoot.replace(/\/+$/, '')}/${relative}`
}
