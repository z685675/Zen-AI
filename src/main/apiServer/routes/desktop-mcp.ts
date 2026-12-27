import { randomUUID, timingSafeEqual } from 'node:crypto'

import { apiLogger } from '@main/apiServer/logging'
import { DESKTOP_CONTEXT_HEADER, desktopContextKey } from '@main/mcpServers/desktop/contextKey'
import { createDesktopMcpServer } from '@main/mcpServers/desktop/server'
import { DESKTOP_APPROVAL_TOOLS } from '@main/mcpServers/desktop/toolFilter'
import { cuaDriverService } from '@main/services/CuaDriverService'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js'
import express, { type Request, type Response } from 'express'

const logger = apiLogger('DesktopMCPRoute')
const CONTEXT_TTL_MS = 60 * 60_000
const SESSION_INIT_TIMEOUT_MS = 30_000

type Turn = {
  controller: AbortController
  owner?: SessionEntry
  approvals: Map<string, Set<symbol>>
  foregroundAuthorized: boolean
  finished?: Promise<void>
}

type DesktopContext = { updatedAt: number; turn?: Turn; sessions: Map<string, SessionEntry> }
type SessionEntry = { transport: StreamableHTTPServerTransport; close: () => void }
const contexts = new Map<string, DesktopContext>()

export function registerDesktopMcpContext(contextId: string) {
  cleanupDesktopMcpContext(contextId)
  contexts.set(contextId, { updatedAt: Date.now(), sessions: new Map() })
}

export function touchDesktopMcpContext(contextId: string): boolean {
  const context = contexts.get(contextId)
  if (context) context.updatedAt = Date.now()
  return Boolean(context)
}

function finishTurn(contextId: string, context: DesktopContext, turn: Turn) {
  if (turn.finished) return turn.finished
  if (context.turn !== turn) return Promise.resolve()
  turn.controller.abort()
  turn.approvals.clear()
  context.turn = undefined
  turn.finished = cuaDriverService.releaseLease(contextId)
  return turn.finished
}

export function beginDesktopMcpTurn(contextId: string, signal: AbortSignal) {
  const context = contexts.get(contextId)
  if (!context || context.turn || !cuaDriverService.isEnabled() || signal.aborted) return undefined
  const turn: Turn = { controller: new AbortController(), approvals: new Map(), foregroundAuthorized: false }
  context.turn = turn
  const finish = () => finishTurn(contextId, context, turn)
  const abort = () => void finish().catch(() => logger.warn('Desktop MCP turn cleanup failed'))
  signal.addEventListener('abort', abort, { once: true })
  return {
    approve(name: string) {
      if (context.turn !== turn || turn.controller.signal.aborted || !DESKTOP_APPROVAL_TOOLS.includes(name)) return
      const grants = turn.approvals.get(name) ?? new Set<symbol>()
      turn.approvals.set(name, grants)
      const grant = Symbol()
      grants.add(grant)
      return () => grants.delete(grant)
    },
    finish() {
      signal.removeEventListener('abort', abort)
      return finish()
    }
  }
}

export function cleanupDesktopMcpContext(contextId: string) {
  const context = contexts.get(contextId)
  if (!context) return
  contexts.delete(contextId)
  if (context.turn) {
    void finishTurn(contextId, context, context.turn).catch(() => logger.warn('Desktop MCP context cleanup failed'))
  }
  for (const session of context.sessions.values()) session.close()
}

setInterval(() => {
  const cutoff = Date.now() - CONTEXT_TTL_MS
  for (const [contextId, context] of contexts) {
    if (context.updatedAt < cutoff) cleanupDesktopMcpContext(contextId)
  }
}, 60_000).unref()

function createSessionEntry(contextId: string, context: DesktopContext) {
  let sessionId = `pending:${randomUUID()}`
  let closed = false
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: () => randomUUID(),
    onsessioninitialized: (id) => {
      if (closed) return
      clearTimeout(timer)
      context.sessions.delete(sessionId)
      sessionId = id
      context.sessions.set(id, entry)
    }
  })
  const server = createDesktopMcpServer(contextId, () => {
    const turn = context.turn
    if (!turn || (turn.owner && turn.owner !== entry)) return undefined
    return {
      signal: turn.controller.signal,
      revoke: () => turn.controller.abort(),
      foregroundAuthorized: turn.foregroundAuthorized,
      authorizeForeground: () => {
        if (!turn.controller.signal.aborted) turn.foregroundAuthorized = true
      },
      consumeApproval: (name) => {
        const grants = turn.approvals.get(name)
        const grant = grants?.values().next().value
        return grant !== undefined && grants!.delete(grant)
      },
      claim: () => {
        turn.owner = entry
      }
    }
  })
  const close = () => {
    if (closed) return
    closed = true
    clearTimeout(timer)
    context.sessions.delete(sessionId)
    const turn = context.turn
    if (turn?.owner === entry) {
      void finishTurn(contextId, context, turn).catch(() => logger.warn('Desktop MCP session cleanup failed'))
    }
    void server.close().catch(() => logger.warn('Failed to close Desktop MCP transport'))
  }
  const entry = { transport, close }
  const timer = setTimeout(close, SESSION_INIT_TIMEOUT_MS)
  timer.unref()
  transport.onclose = close
  context.sessions.set(sessionId, entry)
  return { entry, connect: () => server.connect(transport) }
}

function hasContextKey(req: Request, contextId: string) {
  const actual = Buffer.from(req.header(DESKTOP_CONTEXT_HEADER) ?? '')
  const expected = Buffer.from(desktopContextKey(contextId))
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

const router: express.Router = express.Router({ mergeParams: true })

router.all('/:contextId/mcp', async (req: Request, res: Response) => {
  const { contextId } = req.params
  const context = contexts.get(contextId)
  const local = /^(?:::ffff:)?127(?:\.\d{1,3}){3}$|^::1$/i.test(req.socket.remoteAddress ?? '')
  if (!local || !context || !hasContextKey(req, contextId)) {
    res.status(404).json({ error: 'Desktop MCP context not found or expired' })
    return
  }
  if (!cuaDriverService.isEnabled()) {
    res.status(403).json({ error: 'Desktop control is disabled' })
    return
  }
  touchDesktopMcpContext(contextId)
  const sessionId = req.header('mcp-session-id')
  let entry = sessionId ? context.sessions.get(sessionId) : undefined
  if (sessionId && (!entry || sessionId.startsWith('pending:'))) {
    res.status(404).json({ error: 'Desktop MCP session not found' })
    return
  }
  try {
    if (!entry) {
      if (req.method !== 'POST' || !isInitializeRequest(req.body)) {
        res.status(400).json({ error: 'Desktop MCP session initialization required' })
        return
      }
      const pending = createSessionEntry(contextId, context)
      entry = pending.entry
      await pending.connect()
      if (contexts.get(contextId) !== context) {
        entry.close()
        res.sendStatus(401)
        return
      }
    }
    await entry.transport.handleRequest(req, res, req.method === 'POST' ? req.body : undefined)
  } catch {
    entry?.close()
    if (!res.headersSent) res.status(500).json({ error: 'Desktop MCP transport failed' })
  }
})

export { router as desktopMcpRoutes }
