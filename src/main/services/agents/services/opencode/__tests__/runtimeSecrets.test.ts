import { expect, it } from 'vitest'

import { captureScope } from '../../../../accountScope'
import { buildOpenCodeConfig } from '../config'
import { createBinding, makeWireConfig, upstreamHeaders } from '../runtimeSecrets'
it('removes application and provider credentials before serialization', () => {
  const config = buildOpenCodeConfig({
    session: { id: 's', configuration: {}, accessible_paths: ['.'] },
    provider: {
      id: 'p',
      type: 'new-api',
      apiHost: 'https://example.invalid',
      apiKey: 'fake-key',
      models: [],
      extra_headers: { Cookie: 'fake-cookie' }
    },
    modelId: 'm',
    skillPaths: [],
    api: { host: '127.0.0.1', port: 1, apiKey: 'fake-app' }
  } as Parameters<typeof buildOpenCodeConfig>[0])
  const wire = makeWireConfig(
    config,
    { baseURL: 'http://127.0.0.1:2', token: 'local' },
    { bearer: () => 'scoped', revoke: () => {} }
  )
  expect(JSON.stringify(wire)).not.toContain('fake-')
  expect(JSON.stringify(config)).toContain('fake-key')
})

it('supports keyless providers without forwarding placeholders and rejects ambiguous auth', async () => {
  const scope = await captureScope({})
  const url = 'http://127.0.0.1:1'
  const binding = createBinding(url, 'openai', 'test', scope, undefined, {})
  const headers = upstreamHeaders(binding, {
    headers: { authorization: 'Bearer placeholder', 'x-api-key': 'fake', cookie: 'fake' }
  } as never)
  expect(binding.auth).toBe('none')
  expect([...headers]).toEqual([])
  expect(() => createBinding(url, 'openai', 'test', scope, 'dummy', { Authorization: 'Bearer fake' })).toThrow(
    /Conflicting/
  )
})
