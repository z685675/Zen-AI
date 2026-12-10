import { createHash } from 'node:crypto'

import { loggerService } from '@logger'
import { cuaDriverService } from '@main/services/CuaDriverService'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { CallToolRequestSchema, type CallToolResult, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { BrowserWindow } from 'electron'

import {
  bindDesktopSession,
  DESKTOP_APPROVAL_TOOLS,
  filterDesktopTools,
  isAllowedDesktopBatch,
  isDesktopTool,
  needsDesktopForeground,
  readNativeWindowId,
  targetsZenDesktop
} from './toolFilter'

const logger = loggerService.withContext('DesktopMcpGateway')
const UIPI_BLOCKED = 'background_uipi_blocked'

function getZenWindowIds(): Set<number> {
  const ids = new Set<number>()
  if (typeof BrowserWindow?.getAllWindows !== 'function') return ids
  try {
    for (const win of BrowserWindow.getAllWindows()) {
      if (win.isDestroyed()) continue
      const id = readNativeWindowId(win.getNativeWindowHandle())
      if (id !== undefined) ids.add(id)
    }
  } catch {
    // Ignore outside Electron runtime.
  }
  return ids
}

type DesktopAccess = {
  signal: AbortSignal
  revoke: () => void
  foregroundAuthorized: boolean
  authorizeForeground: () => void
  claim: () => void
  consumeApproval: (name: string) => boolean
}

function refused(code: string, message: string): CallToolResult {
  return { isError: true, structuredContent: { code, message }, content: [{ type: 'text', text: message }] }
}

export function createDesktopMcpServer(
  contextId: string,
  access: () => DesktopAccess | undefined,
  driver = cuaDriverService
) {
  const server = new Server({ name: 'Zen AI Desktop', version: '1.0.0' }, { capabilities: { tools: {} } })
  const context = createHash('sha256').update(contextId).digest('hex').slice(0, 16)
  server.setRequestHandler(ListToolsRequestSchema, async (_request, { signal }) => ({
    tools: driver.isEnabled() ? filterDesktopTools(await driver.listTools(signal)) : []
  }))
  server.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal }) => {
    const { name, arguments: input = {} } = params
    const auditTool = isDesktopTool(name) ? name : 'unknown'
    const deny = (code: string, message: string) => {
      logger.info('Desktop tool refused', { context, tool: auditTool, code })
      return refused(code, message)
    }

    if (!isDesktopTool(name)) return deny('desktop_tool_not_allowed', 'This tool is not exposed by desktop control')
    if (!driver.isEnabled()) return deny('desktop_disabled', 'Desktop control is disabled')
    if (targetsZenDesktop(name, input, getZenWindowIds())) {
      return deny(
        'desktop_self_target_forbidden',
        'Desktop control cannot act on Zen AI or its built-in browser windows'
      )
    }
    if (name === 'run_steps' && !isAllowedDesktopBatch(input.steps))
      return deny('desktop_tool_not_allowed', 'Use only supported desktop actions in run_steps')
    const turn = access()
    if (!turn || turn.signal.aborted || signal.aborted)
      return deny('desktop_inactive', 'There is no active desktop-enabled assistant turn')

    const foreground = needsDesktopForeground(name, input)
    const authorized = DESKTOP_APPROVAL_TOOLS.includes(name)
      ? turn.consumeApproval(name)
      : !foreground || turn.foregroundAuthorized
    if (!authorized) {
      return foreground
        ? deny(
            'desktop_foreground_not_authorized',
            'This call can take foreground control and needs explicit approval. Use background delivery or ask the user to take over.'
          )
        : deny('desktop_approval_required', 'Approve this desktop tool in the current assistant turn before calling it')
    }

    const lease = driver.acquireLease(contextId, turn.revoke)
    if (!lease.ok) return deny(lease.code, lease.message)
    turn.claim()
    const callSignal = AbortSignal.any([signal, turn.signal, lease.signal])
    const start = performance.now()
    try {
      const result = await driver.callTool(contextId, name, bindDesktopSession(input, contextId), callSignal)
      if (name === 'bring_to_front' && !result.isError) turn.authorizeForeground()
      logger.info('Desktop tool finished', {
        context,
        tool: name,
        outcome: result.isError ? 'driver-refused' : 'ok',
        durationMs: Math.round(performance.now() - start)
      })
      if (
        process.platform === 'win32' &&
        (result.structuredContent?.code === UIPI_BLOCKED ||
          (result.isError && result.content.some((item) => item.type === 'text' && item.text.includes(UIPI_BLOCKED))))
      ) {
        return {
          ...result,
          content: [
            ...result.content,
            {
              type: 'text' as const,
              text: 'Windows blocked this input because the target window is running as administrator. Ask the user to complete this step directly and verify the result before continuing.'
            }
          ]
        }
      }
      return result
    } catch {
      return callSignal.aborted
        ? deny('desktop_cancelled', 'Desktop operation cancelled')
        : deny(
            'desktop_unavailable',
            'Desktop operation failed. Check that Cua Driver is available and the operating system permissions are granted.'
          )
    }
  })
  return server
}
