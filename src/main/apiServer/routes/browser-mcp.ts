import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'

import { apiLogger } from '@main/apiServer/logging'
import BrowserServer from '@main/mcpServers/browser/server'
import { browserLiveService } from '@main/services/BrowserLiveService'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp'
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types'
import { isInitializeRequest, isJSONRPCRequest, JSONRPCMessageSchema } from '@modelcontextprotocol/sdk/types'
import type { Request, Response } from 'express'
import express from 'express'

const logger = apiLogger('BrowserMCPRoute')
const CONTEXT_TTL_MS = 60 * 60 * 1000
const SESSION_INIT_TIMEOUT_MS = 30_000

type BrowserContext = {
  updatedAt: number
  live: boolean
  observeArguments?: (name: string, input: unknown, requestId: string) => void
}

type SessionEntry = {
  contextId: string
  server: BrowserServer
  transport: StreamableHTTPServerTransport
  closed: boolean
  unregisterLive?: () => void
}

const contexts = new Map<string, BrowserContext>()
const sessions = new Map<string, SessionEntry>()

function closeSessionEntry(entry: SessionEntry): void {
  if (entry.closed) return
  entry.closed = true
  entry.unregisterLive?.()
  void entry.server.close().catch((error) => {
    logger.warn('Failed to close Browser MCP session', { error })
  })
}

export function registerBrowserMcpContext(
  contextId: string,
  observeArguments?: BrowserContext['observeArguments'],
  options?: { live: boolean }
): void {
  cleanupBrowserMcpContext(contextId)
  contexts.set(contextId, { updatedAt: Date.now(), observeArguments, live: options?.live === true })
}

export function cleanupBrowserMcpContext(contextId: string): void {
  contexts.delete(contextId)
  for (const [sessionId, entry] of sessions) {
    if (entry.contextId !== contextId) continue
    sessions.delete(sessionId)
    closeSessionEntry(entry)
    void entry.transport.close?.()
  }
}

export function touchBrowserMcpContext(contextId: string): boolean {
  const context = contexts.get(contextId)
  if (context) context.updatedAt = Date.now()
  return Boolean(context)
}

function cleanupExpiredContexts(): void {
  const cutoff = Date.now() - CONTEXT_TTL_MS
  for (const [contextId, context] of contexts) {
    if (context.updatedAt < cutoff) cleanupBrowserMcpContext(contextId)
  }
}

function createSessionEntry(contextId: string, context: BrowserContext): SessionEntry {
  const server = new BrowserServer()
  const pendingId = `pending:${randomUUID()}`
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: () => randomUUID(),
    onsessioninitialized: (newSessionId) => {
      if (entry.closed) return
      if (sessions.get(pendingId) !== entry || contexts.get(contextId) !== context) return
      clearTimeout(timer)
      sessions.delete(pendingId)
      sessions.set(newSessionId, entry)
      if (context.live) entry.unregisterLive = browserLiveService.register(contextId, server.liveController)
    }
  })
  const entry: SessionEntry = { contextId, server, transport, closed: false }

  sessions.set(pendingId, entry)
  const timer = setTimeout(() => {
    if (sessions.get(pendingId) !== entry) return
    sessions.delete(pendingId)
    closeSessionEntry(entry)
    void transport.close?.()
  }, SESSION_INIT_TIMEOUT_MS).unref()

  transport.onclose = () => {
    clearTimeout(timer)
    sessions.delete(pendingId)
    if (transport.sessionId) sessions.delete(transport.sessionId)
    closeSessionEntry(entry)
  }

  return entry
}

const router: express.Router = express.Router({ mergeParams: true })

router.all('/:contextId/mcp', async (req: Request, res: Response): Promise<void> => {
  cleanupExpiredContexts()
  const contextId = req.params.contextId
  const context = contexts.get(contextId)
  if (!context) {
    res.status(404).json({ error: 'Browser MCP context not found or expired' })
    return
  }
  context.updatedAt = Date.now()

  const sessionId = req.headers['mcp-session-id'] as string | undefined
  let entry = sessionId ? sessions.get(sessionId) : undefined

  if (sessionId && (sessionId.startsWith('pending:') || entry?.contextId !== contextId)) {
    res.sendStatus(404)
    return
  }
  if (!entry) {
    if (req.method !== 'POST' || !isInitializeRequest(req.body)) {
      res.sendStatus(400)
      return
    }
    entry = createSessionEntry(contextId, context)
    try {
      await entry.server.mcpServer.connect(entry.transport)
      if (contexts.get(contextId) !== context) throw Error('Expired context')
    } catch {
      closeSessionEntry(entry)
      await entry.transport.close().catch(() => {})
      res.sendStatus(contexts.get(contextId) === context ? 500 : 401)
      return
    }
  }

  if (req.method === 'POST') {
    const jsonPayload = req.body
    const messages: JSONRPCMessage[] = []
    if (Array.isArray(jsonPayload)) {
      for (const payload of jsonPayload) messages.push(JSONRPCMessageSchema.parse(payload))
    } else {
      messages.push(JSONRPCMessageSchema.parse(jsonPayload))
    }

    for (const message of messages) {
      if (!isJSONRPCRequest(message)) continue
      if (message.method === 'tools/call' && typeof message.params?.name === 'string') {
        try {
          context.observeArguments?.(message.params.name, message.params.arguments, String(message.id).slice(0, 200))
        } catch {
          /* Metadata collection cannot block a tool. */
        }
      }
      message.params ??= {}
      message.params._meta ??= {}
      message.params._meta.browserContextId = contextId
    }

    logger.debug('Dispatching Browser MCP POST request', {
      messageCount: messages.length
    })
    await entry.transport.handleRequest(req as IncomingMessage, res as ServerResponse, messages)
    return
  }

  await entry.transport.handleRequest(req as IncomingMessage, res as ServerResponse)
})

export { router as browserMcpRoutes }
