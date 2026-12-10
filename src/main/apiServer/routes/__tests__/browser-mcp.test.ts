import { createServer } from 'node:http'

import { browserLiveService } from '@main/services/BrowserLiveService'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { listenOnLoopback } from '@shared/utils/loopbackServer'
import express from 'express'
import { expect, it, vi } from 'vitest'

import { browserMcpRoutes, cleanupBrowserMcpContext, registerBrowserMcpContext } from '../browser-mcp'

vi.mock('@main/mcpServers/browser/server', async () => {
  const { McpServer } = await import('@modelcontextprotocol/sdk/server/mcp.js')
  return {
    default: class {
      mcpServer = new McpServer({ name: 'browser-test', version: '1.0.0' })
      liveController = {
        setLiveHostAvailable: () => {},
        setLiveSubscribed: () => {},
        observeLive: () => () => {},
        getLiveWindows: () => [
          { tabId: 'current-tab', privateMode: false, viewport: { width: 1280, height: 800 }, tabs: [] }
        ]
      }
      close() {
        return this.mcpServer.close()
      }
    }
  }
})

it('publishes only opted-in MCP sessions and unregisters them on transport or context close', async () => {
  const app = express()
  app.use(express.json())
  app.use('/browser', browserMcpRoutes)
  const server = createServer(app)
  const base = `http://127.0.0.1:${await listenOnLoopback(server)}`
  const sessions = ['legacy-browser', 'official-browser', 'official-browser-cleanup']
  const clients: Client[] = []
  try {
    for (const sessionId of sessions) {
      const live = sessionId !== 'legacy-browser'
      registerBrowserMcpContext(sessionId, undefined, { live })
      const client = new Client({ name: 'browser-test', version: '1.0.0' })
      clients.push(client)
      const transport = new StreamableHTTPClientTransport(new URL(`/browser/${sessionId}/mcp`, base))
      await client.connect(transport)
      expect(browserLiveService.getState(sessionId).activeTabId).toBe(live ? 'current-tab' : null)
      if (sessionId === 'official-browser') await transport.terminateSession()
      if (sessionId === 'official-browser-cleanup') cleanupBrowserMcpContext(sessionId)
      expect(browserLiveService.getState(sessionId).activeTabId).toBeNull()
    }
  } finally {
    for (const sessionId of sessions) cleanupBrowserMcpContext(sessionId)
    await Promise.all(clients.map((client) => client.close()))
    await new Promise<void>((resolve) => {
      server.close(() => resolve())
      server.closeAllConnections()
    })
  }
})
