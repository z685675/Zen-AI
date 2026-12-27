import { randomBytes } from 'node:crypto'
import type { IncomingMessage } from 'node:http'

import type { CapabilitySet, Purpose } from '../../../../apiServer/middleware/runtimeAuth'
import type { ScopeLease } from '../../../accountScope'
import { OPENCODE_PROVIDER_ID, type OpenCodeConfig } from './config'

export type Protocol = 'openai-compatible' | 'openai' | 'anthropic' | 'google'
export type GatewayBinding = Readonly<{
  baseURL: string
  protocol: Protocol
  model: string
  scope: ScopeLease
  auth: 'bearer' | 'x-api-key' | 'x-goog-api-key' | 'none'
  apiKey?: string
  extraHeaders: Readonly<Record<string, string>>
}>
export function takeBinding(config: OpenCodeConfig, scope: ScopeLease): GatewayBinding {
  const { settings, headers, package: pkg } = config.providers[OPENCODE_PROVIDER_ID]
  const protocol = pkg.split('/').at(-1) as Protocol
  if (!['openai-compatible', 'openai', 'anthropic', 'google'].includes(protocol)) throw Error('Unknown model protocol')
  return createBinding(settings.baseURL, protocol, config.model.model, scope, settings.apiKey, headers)
}
export function createBinding(
  baseURL: string,
  protocol: Protocol,
  model: string,
  scope: ScopeLease,
  apiKey: string | undefined,
  headers: Record<string, string>
): GatewayBinding {
  const extraHeaders: Record<string, string> = {}
  let customAuth = false
  for (const [name, value] of Object.entries(headers)) {
    if (/^(host|connection|transfer-encoding|content-length|proxy-authorization|x-zen-.*)$/i.test(name)) continue
    if (/^(authorization|x-api-key|x-goog-api-key)$/i.test(name)) {
      if (apiKey || customAuth) throw Error('Conflicting provider authentication headers')
      customAuth = true
    }
    extraHeaders[name] = value
  }
  return Object.freeze({
    baseURL,
    protocol,
    model,
    scope,
    apiKey,
    extraHeaders: Object.freeze(extraHeaders),
    auth: !apiKey
      ? 'none'
      : protocol === 'anthropic'
        ? 'x-api-key'
        : protocol === 'google'
          ? 'x-goog-api-key'
          : 'bearer'
  })
}
export function makeWireConfig(
  config: OpenCodeConfig,
  gateway: { baseURL: string; token: string },
  caps: CapabilitySet
): OpenCodeConfig {
  const wire = structuredClone(config)
  const provider = wire.providers[OPENCODE_PROVIDER_ID]
  provider.settings.apiKey = 'zen-proxy-' + randomBytes(24).toString('hex')
  provider.settings.baseURL = gateway.baseURL
  provider.headers = { 'x-zen-runtime-token': gateway.token }
  for (const server of Object.values(wire.mcp?.servers ?? {})) {
    const url = new URL(server.url)
    if (
      url.protocol !== 'http:' ||
      !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      throw Error('Expected local tool endpoint')
    const match = /^\/v1\/(assistant|browser|desktop)\/[^/]+(?:\/integrations\/([^/]+))?\/mcp$/.exec(url.pathname)
    if (!match) throw Error('Unknown tool route')
    const purpose: Purpose = match[2] ? { integrationId: decodeURIComponent(match[2]) } : (match[1] as Purpose)
    server.headers.Authorization = 'Bearer ' + caps.bearer(purpose)
  }
  return wire
}
export function matchEndpoint(binding: GatewayBinding, target: URL, upstream: URL) {
  if (target.origin !== upstream.origin || upstream.username || upstream.password || upstream.hash) return false
  const prefix = target.pathname.replace(/\/$/, '')
  const endpoint =
    binding.protocol === 'openai' ? '/responses' : binding.protocol === 'anthropic' ? '/messages' : '/chat/completions'
  const stream = upstream.searchParams.get('alt') === 'sse'
  upstream.search = ''
  if (binding.protocol !== 'google') return upstream.pathname === prefix + endpoint
  if (stream) upstream.search = '?alt=sse'
  const path = prefix + '/models/' + binding.model
  return [':streamGenerateContent', ':generateContent'].some(
    (method) =>
      upstream.pathname === path + method ||
      upstream.pathname === prefix + '/models/' + encodeURIComponent(binding.model) + method
  )
}
export function upstreamHeaders(binding: GatewayBinding, req: IncomingMessage, refreshed?: string) {
  const headers = new Headers()
  for (const name of [
    'accept',
    'content-type',
    'anthropic-version',
    'anthropic-beta',
    'openai-beta',
    'x-goog-api-client'
  ]) {
    const value = req.headers[name]
    if (typeof value === 'string') headers.set(name, value)
  }
  for (const [name, value] of Object.entries(binding.extraHeaders)) headers.set(name, value)
  const key = refreshed || binding.apiKey
  if (binding.auth !== 'none' && key) {
    if (binding.auth === 'bearer') headers.set('Authorization', 'Bearer ' + key)
    else headers.set(binding.auth, key)
  }
  return headers
}
