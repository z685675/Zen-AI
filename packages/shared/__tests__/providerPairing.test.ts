import { expect, it } from 'vitest'

import { CLIENT_CONNECTION_ORIGIN, isRoutableApiRequest, PAIRING_REDEEM_PATH } from '../clientConnections'
import { sanitizeDiagnostic } from '../diagnostics'
import { formatPairingCode, parsePairingProvider } from '../providerPairing'
const code = 'ZEN-ABCD-EFGH-JKMN'
it('normalizes optional prefix, disallows ambiguous symbols and extra segments', () => {
  expect(formatPairingCode(' abcd efgH-jkmn ')).toBe(code)
  expect(formatPairingCode(code.toLowerCase())).toBe(code)
  for (const value of ['', 'ABCD-EFGH-JKM0', 'ZEN-ABCD-EFGH-JKML', code + '2'])
    expect(formatPairingCode(value)).toBe('')
})
it('permits only the exact canonical POST without query', () => {
  const url = CLIENT_CONNECTION_ORIGIN + PAIRING_REDEEM_PATH
  expect(isRoutableApiRequest(url, 'POST')).toBe(true)
  for (const suffix of ['?', '?x', '/', '#test']) expect(isRoutableApiRequest(url + suffix, 'POST')).toBe(false)
  expect(isRoutableApiRequest(url)).toBe(false)
})
it('redacts structured and freeform pairing data', () => {
  const text = JSON.stringify(
    sanitizeDiagnostic({ pairingCode: 'private-one', pairing_code: 'private-two', detail: 'text ' + code })
  )
  expect(text).not.toContain('private-')
  expect(text).not.toContain(code)
})
it('rejects altered destinations, key lists and custom provider types', () => {
  const data = {
    id: 'new-api-token-1',
    name: 'test',
    type: 'new-api',
    apiKey: 'sk-' + 'x'.repeat(48),
    source: 'new-api',
    baseUrl: CLIENT_CONNECTION_ORIGIN
  }
  expect(parsePairingProvider({ ...data, extra_headers: {} })).toEqual(data)
  for (const patch of [
    { type: 'custom' },
    { baseUrl: data.baseUrl + '/v1' },
    { id: 'new-api' },
    { apiKey: data.apiKey + ',' + data.apiKey }
  ])
    expect(parsePairingProvider({ ...data, ...patch })).toBeUndefined()
})

it('leaves diagnostic operation ids intact for isolation across requests', () => {
  const id = 'zen-diag-12345678-1234-1234-1234-123456789abc'
  expect(sanitizeDiagnostic(id)).toBe(id)
})
