import { afterEach, expect, it, vi } from 'vitest'

import { OpenCodeClient } from '../../src/main/services/agents/services/opencode/client'

afterEach(() => vi.unstubAllGlobals())

it('sets durable instructions only on the targeted session and entry', async () => {
  const fetch = vi.fn(async () => new Response(null, { status: 204 }))
  vi.stubGlobal('fetch', fetch)
  const client = new OpenCodeClient('http://127.0.0.1:7', 'fixture', 'workspace')
  await client.setInstructions('ses_parent', 'zen-session', 'Private parent instructions')
  expect(fetch).toHaveBeenCalledExactlyOnceWith(
    'http://127.0.0.1:7/api/experimental/session/ses_parent/instructions/entries/zen-session',
    expect.objectContaining({
      method: 'PUT',
      body: JSON.stringify({ value: 'Private parent instructions' })
    })
  )
})

it('does not resend session instructions during a native synthetic continuation', async () => {
  const fetch = vi.fn(async () => Response.json({ data: { id: 'msg_resume' } }))
  vi.stubGlobal('fetch', fetch)
  const client = new OpenCodeClient('http://127.0.0.1:7', 'fixture', 'workspace')
  await client.synthetic('ses_parent', { id: 'msg_resume', text: 'Resume from existing context' })
  expect(fetch).toHaveBeenCalledExactlyOnceWith(
    'http://127.0.0.1:7/api/session/ses_parent/synthetic',
    expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ id: 'msg_resume', text: 'Resume from existing context' })
    })
  )
})
