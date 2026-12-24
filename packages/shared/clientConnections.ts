export const CLIENT_CONNECTION_ORIGIN = 'https://zenai.925636.xyz'
export const PAIRING_REDEEM_PATH = '/api/client/pairing/redeem'
export const CLIENT_CONNECTION_PATH = '/api/client/connections'
export const CLIENT_CONNECTION_HEALTH = '/api/client/connection-health'

export interface ClientConnectionPolicy {
  schemaVersion: 1
  version: number
  mode: 'auto' | 'cloudflare'
  directOrigin: string
  secondaryDirectOrigin?: string
  fallbackOrigin: typeof CLIENT_CONNECTION_ORIGIN
  origins?: string[]
  deploymentId: string
  updatedAt: string
}

const TRUSTED_DIRECT_SUBDOMAIN_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.925636\.xyz$/

function isValidDirectPort(port: string): boolean {
  if (!port) return true
  const num = Number(port)
  return Number.isInteger(num) && num >= 1 && num <= 65535 && num !== 443 && String(num) === port
}

export function isPublicIPv4Origin(value: string): boolean {
  try {
    const url = new URL(value)
    if (url.origin !== value || url.protocol !== 'https:' || !isValidDirectPort(url.port)) return false
    const parts = url.hostname.split('.').map(Number)
    if (parts.length !== 4 || !parts.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) return false
    const [a, b, c] = parts
    return !(
      a === 0 ||
      a === 10 ||
      a === 127 ||
      a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0 && (c === 0 || c === 2)) ||
      (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
      (a === 203 && b === 0 && c === 113)
    )
  } catch {
    return false
  }
}

export function isTrustedDirectOrigin(value: string): boolean {
  if (isPublicIPv4Origin(value)) return true
  try {
    const url = new URL(value)
    if (url.origin !== value || url.protocol !== 'https:' || !isValidDirectPort(url.port)) return false
    const host = url.hostname
    if (host === 'zenai.925636.xyz' || host === 'download.925636.xyz') return false
    return host.length <= 253 && TRUSTED_DIRECT_SUBDOMAIN_RE.test(host)
  } catch {
    return false
  }
}

export function isValidClientRouteOrigin(value: string): boolean {
  return value === CLIENT_CONNECTION_ORIGIN || isTrustedDirectOrigin(value)
}

export function isClientConnectionPolicy(value: unknown): value is ClientConnectionPolicy {
  if (!value || typeof value !== 'object') return false
  const p = value as ClientConnectionPolicy
  return (
    p.schemaVersion === 1 &&
    Number.isSafeInteger(p.version) &&
    p.version > 0 &&
    (p.mode === 'auto' || p.mode === 'cloudflare') &&
    p.fallbackOrigin === CLIENT_CONNECTION_ORIGIN &&
    typeof p.directOrigin === 'string' &&
    (isTrustedDirectOrigin(p.directOrigin) || (p.mode === 'cloudflare' && p.directOrigin === '')) &&
    typeof p.deploymentId === 'string' &&
    /^[a-f0-9]{32}$/i.test(p.deploymentId) &&
    typeof p.updatedAt === 'string' &&
    Number.isFinite(Date.parse(p.updatedAt))
  )
}

/** Keep only known fields. Old clients validate the primary policy independently. */
export function parseClientConnectionPolicy(value: unknown): ClientConnectionPolicy | undefined {
  if (!isClientConnectionPolicy(value)) return
  const {
    schemaVersion,
    version,
    mode,
    directOrigin,
    fallbackOrigin,
    deploymentId,
    updatedAt,
    secondaryDirectOrigin,
    origins
  } = value
  const policy: ClientConnectionPolicy = {
    schemaVersion,
    version,
    mode,
    directOrigin,
    fallbackOrigin,
    deploymentId,
    updatedAt
  }
  if (
    typeof secondaryDirectOrigin === 'string' &&
    secondaryDirectOrigin !== directOrigin &&
    secondaryDirectOrigin !== fallbackOrigin &&
    isTrustedDirectOrigin(secondaryDirectOrigin)
  ) {
    policy.secondaryDirectOrigin = secondaryDirectOrigin
  }
  if (Array.isArray(origins) && origins.length > 0 && origins.length <= 3) {
    const cleaned: string[] = []
    for (const item of origins) {
      if (typeof item !== 'string' || !isValidClientRouteOrigin(item) || cleaned.includes(item)) {
        cleaned.length = 0
        break
      }
      cleaned.push(item)
    }
    if (cleaned.length > 0) policy.origins = cleaned
  }
  return policy
}

/** Only the owned API origin is eligible. Downloads and browser websites are excluded. */
export function isRoutableApiRequest(value: string, method = 'GET'): boolean {
  try {
    // URL normalizes dot segments before pathname validation.
    if (/(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)|\\/i.test(value.split(/[?#]/, 1)[0])) return false
    const u = new URL(value)
    if (u.origin !== CLIENT_CONNECTION_ORIGIN || u.username || u.password || u.hash) return false
    const verb = method.toUpperCase()
    if (u.pathname === PAIRING_REDEEM_PATH)
      return verb === 'POST' && value === CLIENT_CONNECTION_ORIGIN + PAIRING_REDEEM_PATH
    if (!['GET', 'HEAD', 'POST', 'DELETE'].includes(verb)) return false
    if (
      u.pathname === '/v1/web-search' ||
      u.pathname === '/v1/audio/transcribe' ||
      u.pathname === '/v1/audio/polish' ||
      u.pathname === '/v1/vision/elements' ||
      u.pathname === '/v1/vision/enhance-prompt'
    )
      return verb === 'POST'
    if (u.pathname === '/v1/audio/stream') return verb === 'GET'
    if (
      u.pathname === '/v1/skills/catalog' ||
      /^\/v1\/skills\/archives\/[a-z0-9][a-z0-9-]{0,63}\.zip$/i.test(u.pathname)
    )
      return ['GET', 'HEAD'].includes(verb)
    if (
      /^\/api\/image-studio\/(?:bootstrap|models|jobs(?:\/(?:by-submission\/)?[a-zA-Z0-9_-]+)?|assets(?:\/(?:[\da-fA-F]+|[\da-fA-F]{8}-(?:[\da-fA-F]{4}-){3}[\da-fA-F]{12}))?)\/?$/.test(
        u.pathname
      )
    )
      return true
    if (/^\/api\/usage\/token\/(?:statistics|model-daily(?:\/turn(?:\/state)?)?)\/?$/.test(u.pathname))
      return ['GET', 'HEAD', 'POST'].includes(verb)
    if (
      [
        '/api/status',
        '/api/client/models',
        '/api/client/model-performance',
        '/api/client/model-policy',
        '/api/client/model-capacity-catalog',
        '/api/client/request-diagnostic'
      ].includes(u.pathname)
    )
      return ['GET', 'HEAD'].includes(verb)
    return (
      ['GET', 'HEAD', 'POST'].includes(verb) &&
      /^\/(?:v1\/(?:chat\/completions|completions|responses(?:\/compact)?|messages(?:\/count_tokens)?|models(?:\/[^/]+)?|images\/(?:generations|edits)|videos(?:\/[^/]+(?:\/content)?)?)|v1beta\/models(?:\/[^/]+)?)\/?$/.test(
        u.pathname
      )
    )
  } catch {
    return false
  }
}
