import { loggerService } from '@main/services/LoggerService'
import type { ApiServerConfig } from '@types'

export function apiServerLogConfig(config: ApiServerConfig) {
  return { enabled: config.enabled, host: config.host, port: config.port, hasApiKey: Boolean(config.apiKey) }
}

// Request bodies, headers, provider URLs, MCP session identifiers and exception
// messages can all contain credentials. Only forward explicitly safe scalars.
const metrics = new Set([
  'port',
  'status',
  'statusCode',
  'durationMs',
  'count',
  'messageCount',
  'issueCount',
  'total',
  'offset',
  'returned',
  'limit',
  'document_count',
  'stream',
  'hasApiKey',
  'hasApiHost',
  'enabled'
])

export function apiLogFields(data: unknown) {
  const fields: Record<string, string | number | boolean> = {}
  if (!data || typeof data !== 'object') return fields
  const record = data as Record<string, unknown>
  for (const key of Object.keys(record)) {
    if (!metrics.has(key)) continue
    const value = record[key]
    if (typeof value === 'number' || typeof value === 'boolean') fields[key] = value
  }
  if (typeof record.method === 'string' && /^(GET|PUT|PATCH|POST|DELETE|OPTIONS|HEAD)$/.test(record.method))
    fields.method = record.method
  // Express route template, never the original URL.
  if (typeof record.route === 'string' && /^\/[a-zA-Z0-9_:/.-]*$/.test(record.route)) fields.route = record.route
  const error = record.error ?? data
  if (typeof error === 'object' && error !== null) {
    if ('status' in error && typeof error.status === 'number') fields.status = error.status
    if (
      'code' in error &&
      typeof error.code === 'string' &&
      /^(EADDRINUSE|EACCES|ENOENT|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EPIPE|EADDRNOTAVAIL)$/.test(error.code)
    )
      fields.code = error.code
  }
  return fields
}

export function apiLogger(module: string) {
  const logger = loggerService.withContext(module)
  const log = (level: 'info' | 'warn' | 'debug' | 'error') => (message: string, data?: unknown) => {
    const fields = apiLogFields(data)
    if (Object.keys(fields).length) logger[level](message, fields)
    else logger[level](message)
  }
  return { info: log('info'), warn: log('warn'), debug: log('debug'), error: log('error') }
}
