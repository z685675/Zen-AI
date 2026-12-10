import { ensureOpenCodeAgent } from '@main/services/agents/services/opencode/builtin'
import { assertDshPreviewUnlocked } from '@main/services/dshPreview/access'
import { ensureDshPreviewAgent } from '@main/services/dshPreview/builtin'
import { loggerService } from '@main/services/LoggerService'
import { DEFAULT_DSH_AGENT_ID, DEFAULT_OPENCODE_AGENT_ID } from '@shared/config/agents'
import cors from 'cors'
import express from 'express'
import { v4 as uuidv4 } from 'uuid'

import { LONG_POLL_TIMEOUT_MS } from './config/timeouts'
import { authMiddleware } from './middleware/auth'
import { errorHandler } from './middleware/error'
import { setupOpenAPIDocumentation } from './middleware/openapi'
import { agentsRoutes } from './routes/agents'
import { assistantMcpRoutes } from './routes/assistant-mcp'
import { browserMcpRoutes } from './routes/browser-mcp'
import { channelsRouter } from './routes/channels'
import { chatRoutes } from './routes/chat'
import { clawMcpRoutes } from './routes/claw-mcp'
import { desktopMcpRoutes } from './routes/desktop-mcp'
import { knowledgeRoutes } from './routes/knowledge'
import { mcpRoutes } from './routes/mcp'
import { messagesProviderRoutes, messagesRoutes } from './routes/messages'
import { modelsRoutes } from './routes/models'
import { tasksRouter } from './routes/tasks'

const logger = loggerService.withContext('ApiServer')

const extendMessagesTimeout: express.RequestHandler = (req, res, next) => {
  req.setTimeout(LONG_POLL_TIMEOUT_MS)
  res.setTimeout(LONG_POLL_TIMEOUT_MS)
  next()
}

const app: express.Express = express()
app.use(
  express.json({
    limit: '50mb'
  })
)

// Global middleware
app.use((req, res, next) => {
  const start = Date.now()
  res.on('finish', () => {
    const duration = Date.now() - start
    logger.info('API request completed', {
      method: req.method,
      path: req.path.replace(/^\/v1\/desktop\/[^/]+\/mcp$/, '/v1/desktop/:contextId/mcp'),
      statusCode: res.statusCode,
      durationMs: duration
    })
  })
  next()
})

app.use((_req, res, next) => {
  res.setHeader('X-Request-ID', uuidv4())
  next()
})

app.use(
  cors({
    origin: (origin, done) => {
      // Electron's packaged file renderer has an opaque origin. Browser
      // clients are otherwise limited to local origins and still need an API key.
      const local = origin === 'null' || /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(origin ?? '')
      done(null, local)
    },
    allowedHeaders: [
      'Content-Type',
      'Authorization',
      'X-API-Key',
      'Mcp-Session-Id',
      'Mcp-Protocol-Version',
      'Last-Event-ID'
    ],
    exposedHeaders: ['Mcp-Session-Id'],
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']
  })
)

/**
 * @swagger
 * /health:
 *   get:
 *     summary: Health check endpoint
 *     description: Check server status (no authentication required)
 *     tags: [Health]
 *     security: []
 *     responses:
 *       200:
 *         description: Server is healthy
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 status:
 *                   type: string
 *                   example: ok
 *                 timestamp:
 *                   type: string
 *                   format: date-time
 *                 version:
 *                   type: string
 *                   example: 1.0.0
 */
app.get('/health', (_req, res) => {
  res.json({
    status: 'ok',
    timestamp: new Date().toISOString(),
    version: process.env.npm_package_version || '1.0.0'
  })
})

/**
 * @swagger
 * /:
 *   get:
 *     summary: API information
 *     description: Get basic API information and available endpoints
 *     tags: [General]
 *     security: []
 *     responses:
 *       200:
 *         description: API information
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 name:
 *                   type: string
 *                   example: Zen AI API
 *                 version:
 *                   type: string
 *                   example: 1.0.0
 *                 endpoints:
 *                   type: object
 */
app.get('/', (_req, res) => {
  res.json({
    name: 'Zen AI API',
    version: '1.0.0',
    endpoints: {
      health: 'GET /health',
      docs: 'GET /api-docs',
      docs_json: 'GET /api-docs.json',
      chat_completions: 'POST /v1/chat/completions',
      models: 'GET /v1/models',
      messages: 'POST /v1/messages',
      messages_provider: 'POST /:provider/v1/messages',
      mcps: 'GET /v1/mcps',
      mcp_server: 'GET /v1/mcps/:server_id',
      mcp_proxy: 'ALL /v1/mcps/:server_id/mcp',
      browser_mcp: 'ALL /v1/browser/:context_id/mcp',
      agents: 'GET /v1/agents',
      channels: 'GET /v1/channels',
      agent_sessions: 'GET /v1/agents/:agentId/sessions',
      session_messages: 'GET /v1/agents/:agentId/sessions/:sessionId/messages',
      knowledge_bases: 'GET /v1/knowledge-bases',
      knowledge_search: 'POST /v1/knowledge-bases/search'
    }
  })
})

// Setup OpenAPI documentation before protected routes so docs remain public
setupOpenAPIDocumentation(app)

// Provider-specific messages route requires authentication
app.use('/:provider/v1/messages', authMiddleware, extendMessagesTimeout, messagesProviderRoutes)

// API v1 routes with auth
const apiRouter: express.Router = express.Router()
apiRouter.use(authMiddleware)
// Mount routes
apiRouter.use('/chat', chatRoutes)
apiRouter.use('/mcps', mcpRoutes)
apiRouter.use('/messages', extendMessagesTimeout, messagesRoutes)
apiRouter.use('/models', modelsRoutes)
apiRouter.use(
  '/new-assistant/agents',
  async (req, res, next) => {
    res.locals.agentWorkspace = 'opencode'
    let resource: string
    try {
      resource = decodeURIComponent(req.path.split('/')[1] ?? '')
    } catch {
      res.sendStatus(400)
      return
    }
    if (resource && !['sessions', 'reorder', DEFAULT_OPENCODE_AGENT_ID].includes(resource)) {
      res.status(404).json({
        error: {
          message: 'Session belongs to another assistant workspace',
          type: 'not_found',
          code: 'workspace_mismatch'
        }
      })
      return
    }
    if ((req.method === 'POST' && req.path === '/') || resource === 'reorder') {
      res.status(403).json({
        error: { message: 'The new assistant uses a managed agent', type: 'forbidden', code: 'managed_agent' }
      })
      return
    }
    try {
      if (req.method === 'GET' && req.path === '/') await ensureOpenCodeAgent()
      next()
    } catch (error) {
      next(error)
    }
  },
  agentsRoutes
)
apiRouter.use(
  '/dsh-preview/agents',
  async (req, res, next) => {
    try {
      assertDshPreviewUnlocked()
      res.locals.agentWorkspace = 'dsh'
      const resource = decodeURIComponent(req.path.split('/')[1] ?? '')
      if (resource && !['sessions', DEFAULT_DSH_AGENT_ID].includes(resource)) {
        res.status(404).json({ error: { code: 'workspace_mismatch', message: 'Workspace not found' } })
        return
      }
      if (req.method === 'POST' && req.path === '/') {
        res.status(403).json({ error: { code: 'managed_agent', message: 'Managed assistant' } })
        return
      }
      if (req.method === 'GET' && req.path === '/') await ensureDshPreviewAgent()
      next()
    } catch (error) {
      if ((error as { code?: string }).code === 'internal_testing_locked') {
        res.status(403).json({ error: { code: 'internal_testing_locked', message: 'Internal testing is locked' } })
        return
      }
      if (error instanceof URIError) {
        res.sendStatus(400)
        return
      }
      next(error)
    }
  },
  agentsRoutes
)
apiRouter.use(
  '/agents',
  (req, res, next) => {
    let resource: string
    try {
      resource = decodeURIComponent(req.path.split('/')[1] ?? '')
    } catch {
      res.sendStatus(400)
      return
    }
    if (resource === DEFAULT_DSH_AGENT_ID) {
      res.status(404).json({ error: { code: 'workspace_mismatch', message: 'Workspace not found' } })
      return
    }
    next()
  },
  agentsRoutes
)
apiRouter.use('/channels', channelsRouter)
apiRouter.use('/tasks', tasksRouter)
apiRouter.use('/claw', clawMcpRoutes)
apiRouter.use('/assistant', assistantMcpRoutes)
apiRouter.use('/browser', browserMcpRoutes)
apiRouter.use('/desktop', desktopMcpRoutes)
apiRouter.use('/knowledge-bases', knowledgeRoutes)
app.use('/v1', apiRouter)

// Error handling (must be last)
app.use(errorHandler)

export { app }
