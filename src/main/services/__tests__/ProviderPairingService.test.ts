import { afterEach, expect, it, vi } from 'vitest'

import { redeemPairing } from '../ProviderPairingService'
const send = vi.hoisted(() => vi.fn())
vi.mock('../modelTransport/apiFetch', () => ({ managedApiFetch: send }))
const code = 'ZEN-ABCD-EFGH-JKMN'
afterEach(() => {
  vi.restoreAllMocks()
  send.mockReset()
})
it('submits once using fixed origin without auth, redirects, query or cache', async () => {
  const data = {
    id: 'new-api-token-3',
    type: 'new-api',
    source: 'new-api',
    baseUrl: 'https://zenai.925636.xyz',
    apiKey: 'sk-' + 'a'.repeat(48),
    name: 'sample'
  }
  send.mockResolvedValue(Response.json({ success: true, data }))
  expect(await redeemPairing(code)).toEqual({ ok: true, provider: data })
  expect(send).toHaveBeenCalledExactlyOnceWith(
    data.baseUrl + '/api/client/pairing/redeem',
    expect.objectContaining({
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      redirect: 'error',
      credentials: 'omit',
      cache: 'no-store',
      body: JSON.stringify({ pairingCode: code })
    })
  )
})
it('bounds response size, never forwards parser or transport details, does not replay', async () => {
  const spy = vi.spyOn(console, 'error')
  send
    .mockRejectedValueOnce(new Error(code))
    .mockResolvedValueOnce(new Response(code))
    .mockResolvedValueOnce(new Response('x'.repeat(16385)))
  for (let i = 0; i < 3; i++) expect(await redeemPairing(code)).toEqual({ ok: false, error: 'uncertain' })
  expect(send).toHaveBeenCalledTimes(3)
  expect(spy).not.toHaveBeenCalled()
})
it.each([
  [400, 'invalid'],
  [429, 'busy'],
  [503, 'unavailable']
] as const)('maps status %i', async (status, error) => {
  send.mockResolvedValue(new Response(code, { status }))
  expect(await redeemPairing(code)).toEqual({ ok: false, error })
})
