import { expect, it, vi } from 'vitest'

import { apiLogger, apiServerLogConfig } from '../logging'

const sink = vi.hoisted(() => vi.fn())
vi.mock('@main/services/LoggerService', () => ({
  loggerService: { withContext: () => ({ info: sink, warn: sink, debug: sink, error: sink }) }
}))

it('logs only API server binding and key presence, never even a prefix', () => {
  const config = { enabled: true, host: '127.0.0.1', port: 9000, apiKey: 'private-marker-1234' }
  const fields = apiServerLogConfig(config)
  expect(fields).toEqual({ enabled: true, host: config.host, port: 9000, hasApiKey: true })
  expect(JSON.stringify(fields)).not.toContain('private-marker')
  expect(apiServerLogConfig({ ...config, apiKey: '' }).hasApiKey).toBe(false)
})

it('keeps only safe metrics and error codes across the API log boundary', () => {
  const logger = apiLogger('ApiServer')
  const value = 'private-marker-1234'
  const error = Object.assign(new Error(value), { code: 'EADDRINUSE', config: { headers: { authorization: value } } })
  for (const level of ['info', 'warn', 'debug', 'error'] as const) {
    logger[level]('Request failed', {
      error,
      statusCode: 401,
      apiKey: value,
      token: value,
      body: { value },
      query: value,
      sessionId: value,
      contextId: value,
      apiHost: value
    })
    expect(sink).toHaveBeenLastCalledWith('Request failed', { statusCode: 401, code: 'EADDRINUSE' })
  }
  logger.error('Failure', error)
  expect(sink).toHaveBeenLastCalledWith('Failure', { code: 'EADDRINUSE' })
  expect(JSON.stringify(sink.mock.calls)).not.toContain('private-marker')
})
