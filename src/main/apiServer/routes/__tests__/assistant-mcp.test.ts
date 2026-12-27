import { createServer } from 'node:http'

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { listenOnLoopback } from '@shared/utils/loopbackServer'
import express from 'express'
import { expect, it, vi } from 'vitest'

import { captureScope, invalidateScope } from '../../../services/accountScope'
import { issueRuntimeCapabilities, requireRuntimeAuth } from '../../middleware/runtimeAuth'
import { assistantMcpRoutes, cleanupAssistantMcpContext, registerAssistantMcpContext } from '../assistant-mcp'

it('authenticates file, integration and assistant requests independently over loopback', async () => {
  const app = express()
  const scope = await captureScope({ sessionId: 's' })
  const integration = { integrationId: 'one' }
  const caps = issueRuntimeCapabilities({ scope, runtimeId: 'instance', contextId: 's' }, [
    'assistant',
    'file-change',
    integration
  ])
  for (const [path, purpose] of [
    ['mcp', 'assistant'],
    ['file-changes', 'file-change'],
    ['integrations/one/mcp', integration]
  ] as const) {
    app.all('/assistant/:contextId/' + path, requireRuntimeAuth(purpose), (_req, res) => {
      res.sendStatus(204)
    })
  }
  const server = createServer(app)
  const port = await listenOnLoopback(server)
  const probe = async (path: string, token: string, extra = {}, method = 'POST') =>
    (
      await fetch('http://127.0.0.1:' + port + '/assistant/s/' + path, {
        method,
        headers: { authorization: 'Bearer ' + token, ...extra }
      })
    ).status
  try {
    const a = caps.bearer('assistant')
    expect(await probe('mcp', a)).toBe(204)
    expect(await probe('mcp', a, {}, 'DELETE')).toBe(204)
    expect(await probe('file-changes', a)).toBe(401)
    expect(await probe('mcp', a, { 'x-api-key': 'fake-app' })).toBe(401)
    expect(await probe('file-changes', caps.bearer('file-change'))).toBe(204)
    expect(await probe('integrations/one/mcp', caps.bearer('file-change'))).toBe(401)
    expect(await probe('integrations/one/mcp', caps.bearer(integration))).toBe(204)
    invalidateScope({ reason: 'root-revoked', sessionId: 's' })
    expect(await probe('mcp', a)).toBe(401)
    const issue = async (runtimeId: string) =>
      issueRuntimeCapabilities(
        { scope: await captureScope({ sessionId: 's', credential: runtimeId }), runtimeId, contextId: 's' },
        ['assistant']
      )
    const before = await issue('before')
    const old = before.bearer('assistant')
    expect(await probe('mcp', old)).toBe(204)
    invalidateScope({ reason: 'account-switch' })
    const after = await issue('after')
    try {
      before.revoke()
      expect(await probe('mcp', old)).toBe(401)
      expect(await probe('mcp', after.bearer('assistant'))).toBe(204)
    } finally {
      after.revoke()
    }
  } finally {
    caps.revoke()
    server.closeAllConnections()
    server.close()
  }
})

const state = vi.hoisted(() => ({ fail: false, close: vi.fn() }))
vi.mock('@main/mcpServers/assistantFileSafety', () => ({ authorizeNativeFileChange: vi.fn() }))
vi.mock('@main/mcpServers/assistant', async () => {
  const { McpServer } = await import('@modelcontextprotocol/sdk/server/mcp.js')
  return {
    default: class {
      mcpServer = state.fail
        ? {
            connect: async () => {
              throw Error('test failure')
            },
            close: state.close
          }
        : new McpServer({ name: 'local-assistant', version: '1' })
    }
  }
})
it('connects the SDK, reuses its session, terminates it and closes a failed initialization', async () => {
  const scope = await captureScope({ sessionId: 'sdk' })
  const caps = issueRuntimeCapabilities({ scope, contextId: 'sdk', runtimeId: 'sdk' }, ['assistant'])
  const app = express()
  app.use(express.json())
  app.all('/assistant/:contextId/mcp', requireRuntimeAuth('assistant'))
  app.use('/assistant', assistantMcpRoutes)
  const server = createServer(app)
  const url = new URL('http://127.0.0.1:' + (await listenOnLoopback(server)) + '/assistant/sdk/mcp')
  registerAssistantMcpContext('sdk', [])
  const headers = { authorization: 'Bearer ' + caps.bearer('assistant') }
  const client = new Client({ name: 'test', version: '1' })
  const transport = new StreamableHTTPClientTransport(url, { requestInit: { headers } })
  try {
    await client.connect(transport)
    const id = transport.sessionId
    expect(id).toBeTruthy()
    await client.ping()
    expect(transport.sessionId).toBe(id)
    await transport.terminateSession()
    expect((await fetch(url, { method: 'DELETE', headers: { ...headers, 'mcp-session-id': String(id) } })).status).toBe(
      404
    )
    state.fail = true
    const response = await fetch(url, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } }
      })
    })
    expect(response.status).toBe(500)
    expect(state.close).toHaveBeenCalledOnce()
  } finally {
    state.fail = false
    await client.close()
    caps.revoke()
    cleanupAssistantMcpContext('sdk')
    server.closeAllConnections()
    server.close()
  }
})
