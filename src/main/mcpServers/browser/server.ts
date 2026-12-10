import type { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'

import { CdpBrowserController } from './controller'
import { toolDefinitions, toolHandlers } from './tools'
import { errorResponse, successResponse } from './tools/utils'
import { logger } from './types'

const servers = new Set<BrowserServer>()
let shuttingDown = false

/** Await native session cleanup before Electron destroys its V8 environment. */
export async function shutdownBrowserServers(): Promise<void> {
  shuttingDown = true
  const results = await Promise.allSettled([...servers].map((server) => server.close()))
  const errors = results.filter((result) => result.status === 'rejected').map((result) => result.reason)
  if (errors.length) throw new AggregateError(errors, 'Browser tool shutdown failed')
}

export class BrowserServer {
  public mcpServer: McpServer
  private controller: CdpBrowserController
  private closing: Promise<void> | undefined

  /** Low-level Server instance (used by factory / InMemoryTransport) */
  public get server(): Server {
    return this.mcpServer.server
  }

  public get liveController(): CdpBrowserController {
    return this.controller
  }

  constructor() {
    if (shuttingDown) throw new Error('Browser tools are shutting down')
    this.controller = new CdpBrowserController()
    this.mcpServer = new McpServer(
      {
        name: '@cherry/browser',
        version: '0.1.0'
      },
      {
        capabilities: {
          resources: {},
          tools: {}
        }
      }
    )

    this.mcpServer.server.setRequestHandler(ListToolsRequestSchema, async () => {
      return {
        tools: toolDefinitions
      }
    })

    this.mcpServer.server.setRequestHandler(CallToolRequestSchema, async (request) => {
      if (this.closing) throw new Error('Browser tool session is closing')
      const { name, arguments: args } = request.params
      if (!Object.hasOwn(toolHandlers, name)) throw new Error('Tool not found')
      const handler = toolHandlers[name]
      const mode = args?.privateMode === true
      const report = (phase: 'started' | 'completed' | 'failed' | 'awaiting_user') =>
        this.controller.reportLiveTool?.(mode, name, phase)
      report('started')
      // Keep tool-level tab switches, resets and cookie clearing from
      // interrupting a human handoff. UI controls and shutdown remain usable.
      if (!['wait_for_user', 'list_tabs', 'list_downloads', 'wait_for_download'].includes(name)) {
        const privateMode = args && typeof args.privateMode === 'boolean' ? args.privateMode : undefined
        const handoff =
          this.controller.getAutomationHandoff(privateMode ?? false) ??
          (name === 'reset' && privateMode === undefined ? this.controller.getAutomationHandoff(true) : undefined)
        if (handoff) {
          report('awaiting_user')
          return successResponse(JSON.stringify(handoff))
        }
        try {
          this.controller.assertAutomationAllowed(privateMode ?? false)
          if (name === 'reset' && privateMode === undefined) this.controller.assertAutomationAllowed(true)
        } catch (error) {
          report('failed')
          return errorResponse(error instanceof Error ? error : String(error))
        }
      }
      try {
        const result = await handler(this.controller, args)
        if (result.isError && JSON.stringify(result.content).includes('Browser is under user control')) {
          const handoff = this.controller.getAutomationHandoff(args?.privateMode === true)
          if (handoff) {
            report('awaiting_user')
            return successResponse(JSON.stringify(handoff))
          }
        }
        report(result.isError ? 'failed' : 'completed')
        return result
      } catch (error) {
        const privateMode = args && typeof args.privateMode === 'boolean' ? args.privateMode : false
        const handoff =
          error instanceof Error && error.message.includes('Browser is under user control')
            ? this.controller.getAutomationHandoff(privateMode)
            : undefined
        if (handoff) {
          report('awaiting_user')
          return successResponse(JSON.stringify(handoff))
        }
        report('failed')
        throw error
      }
    })

    servers.add(this)
    this.mcpServer.server.onclose = () => {
      void this.close().catch((error) => logger.warn('Failed to close browser tool session', { error }))
    }
  }

  close(): Promise<void> {
    this.closing ??= Promise.resolve().then(async () => {
      const results = await Promise.allSettled([this.controller.dispose(), this.mcpServer.close?.()])
      const errors = results.filter((result) => result.status === 'rejected').map((result) => result.reason)
      if (errors.length) throw new AggregateError(errors, 'Browser tool cleanup failed')
      servers.delete(this)
    })
    return this.closing
  }
}

export default BrowserServer
