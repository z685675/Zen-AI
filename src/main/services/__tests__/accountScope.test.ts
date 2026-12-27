import { expect, it } from 'vitest'

import { assertCurrent, captureScope, invalidateScope } from '../accountScope'
import {
  handleVisionOcrStoreAction,
  invalidateVisionOcrSession,
  rememberRuntimeProvider
} from '../vision/visionOcrLifecycle'
it('rejects stale work even after A to B to A', async () => {
  const a = await captureScope({ workspaceRoot: process.cwd(), credential: 'fake-A' })
  invalidateScope({ reason: 'account-switch' })
  const b = await captureScope({ workspaceRoot: process.cwd(), credential: 'fake-B' })
  invalidateScope({ reason: 'logout' })
  expect(b.ownerKey).not.toBe(a.ownerKey)
  expect((await captureScope({ workspaceRoot: process.cwd(), credential: 'fake-A' })).ownerKey).toBe(a.ownerKey)
  expect(() => assertCurrent(a)).toThrow()
})

it('revokes only the updated workspace, ignores model refresh and detects changed credentials', async () => {
  const a = await captureScope({ sessionId: 'one' })
  const b = await captureScope({ sessionId: 'two' })
  invalidateVisionOcrSession('one')
  expect(() => assertCurrent(a)).toThrow()
  const provider = { id: 'text-only', apiKey: 'mock' }
  rememberRuntimeProvider(provider)
  const sync = (apiKey: string) =>
    handleVisionOcrStoreAction({ type: 'llm/updateProviders', payload: [{ ...provider, apiKey, models: [] }] })
  sync('mock')
  assertCurrent(b)
  sync('replacement')
  expect(() => assertCurrent(b)).toThrow()
})
