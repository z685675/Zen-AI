import type { Server } from 'node:http'

import { DEFAULT_DSH_AGENT_ID } from '@shared/config/agents'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({ ensureOpenCode: vi.fn(), history: vi.fn() }))
vi.mock('@main/services/agents/services/SessionService', () => ({
  sessionService: { getDshHistorySession: state.history }
}))
vi.mock('@main/services/agents/services/opencode/builtin', () => ({ ensureOpenCodeAgent: state.ensureOpenCode }))
vi.mock('@main/services/LoggerService', () => ({
  loggerService: { withContext: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) }
}))
vi.mock('../middleware/auth', () => ({ authMiddleware: (_req: unknown, _res: unknown, next: () => void) => next() }))
vi.mock('../middleware/openapi', () => ({ setupOpenAPIDocumentation: vi.fn() }))

// Exercise the real application mounts and workspace middleware without
// creating sessions, preparing runtimes or sending any model requests.
vi.mock('../routes/agents', async () => {
  const { Router } = await import('express')
  const router = Router()
  router.use((req, res) => res.json({ workspace: res.locals.agentWorkspace ?? 'legacy', path: req.path }))
  return { agentsRoutes: router }
})
vi.mock('../routes/assistant-mcp', async () => ({ assistantMcpRoutes: (await import('express')).Router() }))
vi.mock('../routes/browser-mcp', async () => ({ browserMcpRoutes: (await import('express')).Router() }))
vi.mock('../routes/channels', async () => ({ channelsRouter: (await import('express')).Router() }))
vi.mock('../routes/chat', async () => ({ chatRoutes: (await import('express')).Router() }))
vi.mock('../routes/claw-mcp', async () => ({ clawMcpRoutes: (await import('express')).Router() }))
vi.mock('../routes/knowledge', async () => ({ knowledgeRoutes: (await import('express')).Router() }))
vi.mock('../routes/mcp', async () => ({ mcpRoutes: (await import('express')).Router() }))
vi.mock('../routes/messages', async () => {
  const { Router } = await import('express')
  return { messagesRoutes: Router(), messagesProviderRoutes: Router() }
})
vi.mock('../routes/models', async () => ({ modelsRoutes: (await import('express')).Router() }))
vi.mock('../routes/tasks', async () => ({ tasksRouter: (await import('express')).Router() }))

import { app } from '../app'

let server: Server
let baseUrl: string
beforeAll(async () => {
  server = await new Promise<Server>((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening))
  })
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`
})
afterAll(async () => {
  await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
})

describe('retired DSH API isolation', () => {
  it.each(['GET', 'POST'])('does not mount any %s preview route', async (method) => {
    for (const suffix of ['', '/' + DEFAULT_DSH_AGENT_ID, '/' + DEFAULT_DSH_AGENT_ID + '/sessions/s/messages']) {
      const response = await fetch(baseUrl + '/dsh-preview/agents' + suffix, { method })
      expect(response.status).toBe(404)
    }
    expect(state.ensureOpenCode).not.toHaveBeenCalled()
  })
  it.each(['/agents/', '/new-assistant/agents/'])('keeps reserved IDs out of %s', async (prefix) => {
    for (const id of [DEFAULT_DSH_AGENT_ID, '%7Aen-dsh-preview-default']) {
      const response = await fetch(baseUrl + prefix + id + '/sessions/session-dsh/messages')
      expect(response.status).toBe(404)
      expect(await response.json()).toMatchObject({ error: { code: 'workspace_mismatch' } })
    }
  })
})

it('serves only a stored legacy preview, never an executable workspace', async () => {
  const url = baseUrl + '/agents/' + DEFAULT_DSH_AGENT_ID + '/sessions/s'
  state.history.mockResolvedValueOnce({ id: 's', agent_id: DEFAULT_DSH_AGENT_ID })
  expect(await (await fetch(url)).json()).toMatchObject({ id: 's', agent_id: DEFAULT_DSH_AGENT_ID })
  expect((await fetch(url)).status).toBe(404)
  for (const method of ['POST', 'PATCH', 'DELETE']) expect((await fetch(url, { method })).status).toBe(404)
  expect((await fetch(baseUrl + '/new-assistant/agents/' + DEFAULT_DSH_AGENT_ID + '/sessions/s')).status).toBe(404)
  expect(state.history).toHaveBeenCalledTimes(2)
})
