import { CLIENT_CONNECTION_ORIGIN, PAIRING_REDEEM_PATH } from '@shared/clientConnections'
import { formatPairingCode, type PairingReply, parsePairingProvider } from '@shared/providerPairing'

import { managedApiFetch } from './modelTransport/apiFetch'
const maxBytes = 16384
export async function redeemPairing(input: unknown): Promise<PairingReply> {
  const pairingCode = typeof input === 'string' && input.length <= 64 ? formatPairingCode(input) : ''
  if (!pairingCode) return { ok: false, error: 'invalid' }
  try {
    const response = await managedApiFetch(CLIENT_CONNECTION_ORIGIN + PAIRING_REDEEM_PATH, {
      method: 'POST',
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(15000),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pairingCode })
    })
    if (response.status !== 200 || !response.body || Number(response.headers.get('content-length')) > maxBytes) {
      void response.body?.cancel().catch(() => {})
      return {
        ok: false,
        error:
          response.status === 400
            ? 'invalid'
            : response.status === 429
              ? 'busy'
              : response.status === 503
                ? 'unavailable'
                : 'uncertain'
      }
    }
    const reader = response.body.getReader()
    const decoder = new TextDecoder('utf-8', { fatal: true })
    let raw = ''
    let length = 0
    try {
      while (true) {
        const item = await reader.read()
        if (item.done) break
        length += item.value.byteLength
        if (length > maxBytes) return { ok: false, error: 'uncertain' }
        raw += decoder.decode(item.value, { stream: true })
      }
      const result = JSON.parse(raw + decoder.decode())
      const provider = result?.success === true ? parsePairingProvider(result.data) : undefined
      if (provider) return { ok: true, provider }
    } finally {
      void reader.cancel().catch(() => {})
      reader.releaseLock()
    }
  } catch {
    // Never propagate transport details, JSON fragments or credentials across IPC.
  }
  return { ok: false, error: 'uncertain' }
}
