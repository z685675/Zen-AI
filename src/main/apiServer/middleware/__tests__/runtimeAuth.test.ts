import { expect, it } from 'vitest'

import { captureScope, invalidateScope } from '../../../services/accountScope'
import { issueRuntimeCapabilities, requireRuntimeAuth } from '../runtimeAuth'
it('refuses cross-purpose, cross-context, retired and switched leases', async () => {
  const scope = await captureScope({})
  const caps = issueRuntimeCapabilities({ scope, runtimeId: 'r', contextId: 's' }, ['assistant', 'browser'])
  const probe = (token: string, contextId = 's') => {
    let status = 0
    requireRuntimeAuth('assistant')(
      {
        params: { contextId },
        socket: { remoteAddress: '127.0.0.1' },
        get: (k: string) => (k.toLowerCase() === 'authorization' ? 'Bearer ' + token : undefined)
      } as never,
      {
        status: (n: number) => {
          status = n
          return { end: () => {} }
        }
      } as never,
      () => {
        status = 200
      }
    )
    return status
  }
  const a = caps.bearer('assistant')
  expect(probe(a)).toBe(200)
  expect(probe(a, 'x')).toBe(401)
  expect(probe(caps.bearer('browser'))).toBe(401)
  invalidateScope({ reason: 'logout' })
  expect(probe(a)).toBe(401)
  caps.revoke()
  expect(probe(a)).toBe(401)
})
