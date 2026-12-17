import { CLIENT_CONNECTION_ORIGIN } from './clientConnections'
export type PairingProvider = {
  id: string
  baseUrl: typeof CLIENT_CONNECTION_ORIGIN
  apiKey: string
  type: 'new-api'
  name: string
  source: 'new-api'
}
export type PairingReply =
  | { ok: true; provider: PairingProvider }
  | { ok: false; error: 'invalid' | 'busy' | 'unavailable' | 'uncertain' }
export function formatPairingCode(value: string) {
  const clean = value.replace(/[\s-]/g, '').toUpperCase()
  const body = clean.length === 15 && clean.startsWith('ZEN') ? clean.slice(3) : clean
  if (!/^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{12}$/.test(body)) return ''
  return ['ZEN', body.slice(0, 4), body.slice(4, 8), body.slice(8)].join('-')
}
export function extractPairingCode(value: string) {
  const direct = formatPairingCode(value)
  if (direct) return direct
  const match = value
    .toUpperCase()
    .match(
      /(?:^|[^A-Z0-9])(ZEN[\s-]?[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}[\s-]?[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}[\s-]?[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4})(?:$|[^A-Z0-9])/
    )
  return match ? formatPairingCode(match[1]) : ''
}
export function parsePairingProvider(data: unknown): PairingProvider | undefined {
  if (!data || typeof data !== 'object') return
  const { id, baseUrl, type, apiKey, name, source } = data as Record<string, unknown>
  if (
    typeof id !== 'string' ||
    !/^new-api-token-[1-9]\d{0,18}$/.test(id) ||
    baseUrl !== CLIENT_CONNECTION_ORIGIN ||
    type !== 'new-api' ||
    source !== 'new-api' ||
    typeof name !== 'string' ||
    name.length > 256 ||
    /[\p{Cc}]/u.test(name) ||
    typeof apiKey !== 'string' ||
    !/^sk-(?!sk-)[A-Za-z0-9_-]{16,128}$/.test(apiKey)
  )
    return
  return { id, baseUrl, type, apiKey, name, source }
}
