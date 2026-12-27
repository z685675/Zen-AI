import { EventEmitter } from 'node:events'
import type { Server } from 'node:http'

import type { BrowserLiveObservation } from '@main/mcpServers/browser/types'
import { DESKTOP_CONTEXT_HEADER, desktopContextKey } from '@main/mcpServers/desktop/contextKey'
import { browserLiveService } from '@main/services/BrowserLiveService'
import { cuaDriverService } from '@main/services/CuaDriverService'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js'
import { IpcChannel } from '@shared/IpcChannel'
import { listenOnLoopback } from '@shared/utils/loopbackServer'
import type { WebContents } from 'electron'
import express from 'express'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { captureScope } from '../../../services/accountScope'
import { issueRuntimeCapabilities, requireRuntimeAuth } from '../../middleware/runtimeAuth'
import { browserMcpRoutes, cleanupBrowserMcpContext, registerBrowserMcpContext } from '../browser-mcp'
import {
  beginDesktopMcpTurn,
  cleanupDesktopMcpContext,
  desktopMcpRoutes,
  registerDesktopMcpContext,
  touchDesktopMcpContext
} from '../desktop-mcp'

const mocks = vi.hoisted(() => ({ enabled: true, callTool: vi.fn(), listTools: vi.fn(), stop: vi.fn() }))
vi.mock('@main/services/ConfigManager', () => ({ configManager: { getDesktopControlEnabled: () => mocks.enabled } }))
vi.mock('@main/services/cuaDriverRuntime', () => ({
  findCuaDriverBinary: () => 'test-driver',
  launchCuaDriver: async () => ({ client: { listTools: mocks.listTools, callTool: mocks.callTool }, stop: mocks.stop })
}))
vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [], fromWebContents: () => null },
  systemPreferences: { isTrustedAccessibilityClient: () => false, getMediaAccessStatus: () => 'not-determined' },
  globalShortcut: { register: () => true, unregister: () => {} }
}))
vi.mock('@main/mcpServers/browser/server', async () => {
  const { McpServer } = await import('@modelcontextprotocol/sdk/server/mcp.js')
  return {
    default: class {
      mcpServer = new McpServer({ name: 'browser-test', version: '1.0.0' })
      private observe?: (event: BrowserLiveObservation) => void
      private window = {
        contents: {
          debugger: Object.assign(new EventEmitter(), { isAttached: () => false }),
          isDestroyed: () => false,
          getBackgroundThrottling: () => true,
          setBackgroundThrottling: () => {},
          capturePage: async () => ({ isEmpty: () => false, toJPEG: () => Buffer.from('frame') })
        },
        tabId: 'tab-a',
        privateMode: false,
        poppedOut: false,
        viewport: { width: 1280, height: 800 },
        tabs: []
      }
      liveController = {
        setLiveHostAvailable: () => {},
        setLiveSubscribed: () => {},
        observeLive: (listener: NonNullable<typeof this.observe>) => {
          this.observe = listener
          return () => (this.observe = undefined)
        },
        getLiveWindows: () => [this.window],
        setWindowPoppedOut: (_privateMode: boolean, poppedOut: boolean) => {
          this.window.poppedOut = poppedOut
          this.observe?.({})
          return true
        }
      }
      constructor() {
        this.mcpServer.registerTool('open_page', {}, () => ({ content: [{ type: 'text', text: 'browser output' }] }))
      }
      close() {
        return this.mcpServer.close()
      }
    }
  }
})

const missingTools = [
  'browser_click',
  'browser_pointer',
  'get_browser_state',
  'page',
  'get_accessibility_tree',
  'install_ffmpeg',
  'replay_trajectory',
  'check_for_update',
  'install_extension',
  'set_config',
  'get_config',
  'start_recording',
  'stop_recording',
  'get_recording_state',
  'set_agent_cursor_theme',
  'get_agent_cursor_state',
  'get_guide',
  'debug_window_info',
  'health_report',
  'check_permissions',
  'start_session',
  'end_session',
  'request_admin_elevation',
  'new_future_tool'
]
const visibleTools = [
  'list_apps',
  'get_desktop_state',
  'launch_app',
  'click',
  'type_text',
  'hotkey',
  'run_steps',
  'bring_to_front',
  'run_script',
  'clipboard_read'
]
const schema = { type: 'object', properties: { session: {}, _session_id: {}, allowed: {} }, required: ['session'] }
const sessions = new Set<string>()
const clients: Client[] = []
let http: Server
let base: string

function route(contextId: string) {
  return new URL(`/desktop/${contextId}/mcp`, base)
}

function register(contextId: string) {
  registerDesktopMcpContext(contextId)
  sessions.add(contextId)
}

async function connect(contextId: string) {
  const client = new Client({ name: 'Desktop MCP test', version: '1.0.0' })
  const transport = new StreamableHTTPClientTransport(route(contextId), {
    requestInit: { headers: { [DESKTOP_CONTEXT_HEADER]: desktopContextKey(contextId) } }
  })
  clients.push(client)
  await client.connect(transport)
  return {
    client,
    transport,
    call: (name: string, input: Record<string, unknown> = {}) =>
      client.callTool({ name, arguments: input }, CallToolResultSchema)
  }
}

beforeEach(async () => {
  vi.clearAllMocks()
  mocks.enabled = true
  mocks.listTools.mockResolvedValue({
    tools: [...visibleTools, ...missingTools].map((name) => ({ name, inputSchema: schema }))
  })
  mocks.callTool.mockResolvedValue({ content: [{ type: 'text', text: 'action output' }] })
  mocks.stop.mockResolvedValue(undefined)
  const app = express()
  app.use(express.json())
  app.use('/desktop', desktopMcpRoutes)
  app.use('/browser', browserMcpRoutes)
  const { createServer } = await import('node:http')
  http = createServer(app)
  base = `http://127.0.0.1:${await listenOnLoopback(http)}`
})

afterEach(async () => {
  for (const id of sessions) cleanupDesktopMcpContext(id)
  sessions.clear()
  await Promise.all(clients.splice(0).map((client) => client.close()))
  await cuaDriverService.stop()
  await new Promise<void>((resolve) => {
    http.close(() => resolve())
    http.closeAllConnections()
  })
})

describe('Desktop MCP route and policy gateway', () => {
  it('requires a registered context key and refuses disabled control without driver discovery', async () => {
    register('parent')
    expect((await fetch(route('parent'))).status).toBe(404)
    const headers = { [DESKTOP_CONTEXT_HEADER]: desktopContextKey('parent') }
    expect((await fetch(route('other'), { headers })).status).toBe(404)
    expect((await fetch(route('parent'), { headers })).status).toBe(400)
    mocks.enabled = false
    expect((await fetch(route('parent'), { headers })).status).toBe(403)
    expect(mocks.listTools).not.toHaveBeenCalled()
  })

  it('filters the tool catalog and rejects direct calls to every hidden tool', async () => {
    register('parent')
    const { client, call } = await connect('parent')
    expect(mocks.listTools).not.toHaveBeenCalled()
    const { tools } = await client.listTools()
    expect(tools.map(({ name }) => name)).toEqual(visibleTools)
    expect(tools[0].inputSchema).toEqual({ type: 'object', properties: { allowed: {} }, required: [] })
    for (const name of missingTools) {
      expect(await call(name)).toMatchObject({ isError: true, structuredContent: { code: 'desktop_tool_not_allowed' } })
    }
    expect(mocks.callTool).not.toHaveBeenCalled()
  })

  it('binds a turn to one transport and strips caller session fields recursively', async () => {
    register('parent')
    const { call, transport } = await connect('parent')
    expect(await call('list_apps')).toMatchObject({ structuredContent: { code: 'desktop_inactive' } })
    const turn = beginDesktopMcpTurn('parent', new AbortController().signal)!
    expect(
      await call('run_steps', {
        session: 'attacker',
        _session_id: 'other',
        steps: [{ tool: 'click', args: { element_token: 'token', _session_id: 'other', session: 'other' } }]
      })
    ).toMatchObject({ content: [{ type: 'text', text: 'action output' }] })
    expect(mocks.callTool.mock.calls.map(([params]) => params)).toEqual([
      { name: 'start_session', arguments: { session: 'zen-parent' } },
      {
        name: 'run_steps',
        arguments: { session: 'zen-parent', steps: [{ tool: 'click', args: { element_token: 'token' } }] }
      }
    ])
    const second = await connect('parent')
    expect(await second.call('list_apps')).toMatchObject({ structuredContent: { code: 'desktop_inactive' } })
    await transport.terminateSession()
    await turn.finish()
    expect(cuaDriverService.getActiveLease()).toBeNull()
    expect(mocks.callTool.mock.lastCall?.[0]).toEqual({ name: 'end_session', arguments: { session: 'zen-parent' } })
    cleanupDesktopMcpContext('parent')
    expect(touchDesktopMcpContext('parent')).toBe(false)
  })

  it('rejects foreground delivery, nested escalation and hidden batch operations without sending them to the driver', async () => {
    register('parent')
    const { call } = await connect('parent')
    const turn = beginDesktopMcpTurn('parent', new AbortController().signal)!
    const denied = { isError: true, structuredContent: { code: 'desktop_foreground_not_authorized' } }
    expect(await call('click', { delivery_mode: 'foreground' })).toMatchObject(denied)
    expect(await call('click', { scope: 'desktop' })).toMatchObject(denied)
    expect(await call('launch_app', { urls: ['https://example.test/'] })).toMatchObject(denied)
    expect(await call('run_steps', { steps: [{ click: { delivery_mode: 'foreground' } }] })).toMatchObject(denied)
    expect(await call('run_steps', { steps: [{ tool: 'click' }], foreground_fallback: true })).toMatchObject(denied)
    expect(await call('run_steps', { steps: [{ tool: 'browser_click' }] })).toMatchObject({
      structuredContent: { code: 'desktop_tool_not_allowed' }
    })
    expect(await call('run_steps', { steps: [{ clipboard_read: {} }] })).toMatchObject({
      structuredContent: { code: 'desktop_tool_not_allowed' }
    })
    expect(await call('bring_to_front')).toMatchObject(denied)
    expect(await call('run_script', { script: 'return 42' })).toMatchObject(denied)
    expect(await call('clipboard_read')).toMatchObject({ structuredContent: { code: 'desktop_approval_required' } })
    expect(mocks.callTool).not.toHaveBeenCalled()
    expect(await call('get_desktop_state', { scope: 'desktop' })).not.toHaveProperty('isError', true)
    turn.approve('bring_to_front')
    expect(await call('bring_to_front')).not.toHaveProperty('isError', true)
    expect(await call('bring_to_front')).toMatchObject(denied)
    expect(await call('click', { delivery_mode: 'foreground' })).not.toHaveProperty('isError', true)
    await turn.finish()
    beginDesktopMcpTurn('parent', new AbortController().signal)
    expect(await call('click', { delivery_mode: 'foreground' })).toMatchObject(denied)
  })

  it('returns desktop_busy across contexts and prevents a stopped turn from claiming another lease', async () => {
    register('one')
    register('two')
    const one = await connect('one')
    const two = await connect('two')
    beginDesktopMcpTurn('one', new AbortController().signal)
    beginDesktopMcpTurn('two', new AbortController().signal)
    expect(await one.call('list_apps')).not.toHaveProperty('isError', true)
    expect(await two.call('list_apps')).toMatchObject({ structuredContent: { code: 'desktop_busy' } })
    await cuaDriverService.emergencyStop()
    expect(await one.call('list_apps')).toMatchObject({ structuredContent: { code: 'desktop_inactive' } })
    expect(await two.call('list_apps')).not.toHaveProperty('isError', true)
  })

  it('requires foreground authorization for desktop target objects in direct and batched input', async () => {
    register('parent')
    const { call } = await connect('parent')
    const turn = beginDesktopMcpTurn('parent', new AbortController().signal)!
    const target = { kind: 'desktop', display_id: 'primary' }
    const steps = [{ tool: 'click', args: { target, x: 20, y: 30 } }]
    const denied = { isError: true, structuredContent: { code: 'desktop_foreground_not_authorized' } }

    expect(await call('click', { target, x: 20, y: 30, delivery_mode: 'background' })).toMatchObject(denied)
    expect(await call('type_text', { target, text: 'hello' })).toMatchObject(denied)
    expect(await call('hotkey', { target, keys: ['Enter'] })).toMatchObject(denied)
    expect(await call('run_steps', { steps })).toMatchObject(denied)
    expect(await call('run_steps', { steps: [{ hotkey: { target, keys: ['Enter'] } }] })).toMatchObject(denied)
    expect(mocks.callTool).not.toHaveBeenCalled()

    expect(await call('get_desktop_state', { target })).not.toHaveProperty('isError', true)
    expect(await call('click', { target: { kind: 'window', window_id: '1' } })).not.toHaveProperty('isError', true)
    turn.approve('bring_to_front')
    expect(await call('bring_to_front')).not.toHaveProperty('isError', true)
    expect(await call('run_steps', { steps })).not.toHaveProperty('isError', true)
    expect(mocks.callTool.mock.lastCall?.[0]).toEqual({
      name: 'run_steps',
      arguments: { steps, session: 'zen-parent' }
    })
    await turn.finish()
  })

  it('refuses all requested desktop mutations that name the Zen AI PID before taking a lease or consuming approval', async () => {
    register('parent')
    const { call } = await connect('parent')
    const turn = beginDesktopMcpTurn('parent', new AbortController().signal)!
    const pid = process.pid
    const forbidden = { isError: true, structuredContent: { code: 'desktop_self_target_forbidden' } }
    turn.approve('kill_app')

    for (const name of [
      'click',
      'double_click',
      'right_click',
      'drag',
      'scroll',
      'type_text',
      'press_key',
      'hotkey',
      'set_value',
      'invoke_menu',
      'set_window_frame',
      'move_cursor',
      'bring_to_front',
      'kill_app'
    ]) {
      expect(await call(name, { pid })).toMatchObject(forbidden)
    }
    expect(await call('click', { target: { kind: 'window', pid } })).toMatchObject(forbidden)
    expect(await call('click', { pid: String(pid) })).toMatchObject(forbidden)
    expect(await call('run_steps', { steps: [{ tool: 'click', args: { target: { pid } } }] })).toMatchObject(forbidden)
    expect(await call('run_steps', { steps: [{ type_text: { pid, text: 'example' } }] })).toMatchObject(forbidden)
    expect(mocks.callTool).not.toHaveBeenCalled()
    expect(cuaDriverService.getActiveLease()).toBeNull()

    expect(await call('list_apps', { pid })).not.toHaveProperty('isError', true)
    expect(await call('list_windows', { pid })).not.toHaveProperty('isError', true)
    expect(await call('kill_app', { pid: pid + 1 })).not.toHaveProperty('isError', true)
    expect(await call('kill_app', { pid: pid + 1 })).toMatchObject({
      structuredContent: { code: 'desktop_approval_required' }
    })
    await turn.finish()
  })

  it('refuses equivalent decimal spellings of the Zen AI PID before forwarding to the driver', async () => {
    register('parent')
    const { call } = await connect('parent')
    const turn = beginDesktopMcpTurn('parent', new AbortController().signal)!
    const pid = process.pid
    const refused = { isError: true, structuredContent: { code: 'desktop_self_target_forbidden' } }

    expect(await call('click', { pid: ` ${pid} ` })).toMatchObject(refused)
    expect(await call('click', { target: { kind: 'window', pid: `+0${pid}` } })).toMatchObject(refused)
    expect(await call('run_steps', { steps: [{ tool: 'click', args: { pid: `\u0085${pid}\u0085` } }] })).toMatchObject(
      refused
    )
    expect(
      await call('run_steps', { steps: [{ tool: 'click', args: { pid: pid + 1 } }], observe: { pid: `0${pid}` } })
    ).toMatchObject(refused)
    expect(mocks.callTool).not.toHaveBeenCalled()
    expect(cuaDriverService.getActiveLease()).toBeNull()

    const foreignPid = ` +0${pid + 1} `
    expect(await call('click', { pid: foreignPid })).not.toHaveProperty('isError', true)
    expect(mocks.callTool.mock.lastCall?.[0]).toEqual({
      name: 'click',
      arguments: { pid: foreignPid, session: 'zen-parent' }
    })
    await turn.finish()
  })

  it('keeps browser streaming and desktop leases independent within the same assistant turn', async () => {
    const contextId = 'shared-assistant-session'
    register(contextId)
    registerBrowserMcpContext(contextId, undefined, { live: true })
    const send = vi.fn()
    const renderer = Object.assign(new EventEmitter(), { send, isDestroyed: () => false })
    browserLiveService.bindRenderer(renderer as unknown as WebContents)
    const browser = new Client({ name: 'Browser MCP test', version: '1.0.0' })
    clients.push(browser)
    const frameCount = () => send.mock.calls.filter(([channel]) => channel === IpcChannel.BrowserLive_Frame).length
    const signal = new AbortController().signal

    try {
      const turn = beginDesktopMcpTurn(contextId, signal)!
      await browser.connect(new StreamableHTTPClientTransport(new URL(`/browser/${contextId}/mcp`, base)))
      expect(await browser.callTool({ name: 'open_page' })).not.toHaveProperty('isError', true)
      browserLiveService.subscribe(contextId)
      await vi.waitFor(() => expect(frameCount()).toBeGreaterThan(0))

      const { call } = await connect(contextId)
      expect(await call('click', { pid: process.pid + 1 })).not.toHaveProperty('isError', true)
      const lease = cuaDriverService.getActiveLease()
      expect(lease).toMatchObject({ sessionId: contextId })
      expect(browserLiveService.setPoppedOut(contextId, true)).toBe(true)
      expect(browserLiveService.getState(contextId).mode).toBe('popped-out')
      expect(await call('click', { target: { pid: process.pid } })).toMatchObject({
        structuredContent: { code: 'desktop_self_target_forbidden' }
      })
      expect(browserLiveService.setPoppedOut(contextId, false)).toBe(true)
      expect(cuaDriverService.getActiveLease()).toEqual(lease)

      await cuaDriverService.emergencyStop()
      expect(cuaDriverService.getActiveLease()).toBeNull()
      const priorFrames = frameCount()
      await vi.waitFor(() => expect(frameCount()).toBeGreaterThan(priorFrames))
      expect(await browser.callTool({ name: 'open_page' })).not.toHaveProperty('isError', true)
      await turn.finish()

      const nextTurn = beginDesktopMcpTurn(contextId, signal)!
      expect(await call('list_apps')).not.toHaveProperty('isError', true)
      cleanupBrowserMcpContext(contextId)
      expect(browserLiveService.getState(contextId).mode).toBe('idle')
      expect(cuaDriverService.getActiveLease()).toMatchObject({ sessionId: contextId })
      expect(await call('list_apps')).not.toHaveProperty('isError', true)
      await nextTurn.finish()
    } finally {
      cleanupBrowserMcpContext(contextId)
      renderer.emit('destroyed')
    }
  })

  it.each(['structured code', 'text code'])(
    'keeps a Windows UIPI refusal and directs the user to take over (%s)',
    async (format) => {
      const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
      Object.defineProperty(process, 'platform', { ...platform, value: 'win32' })
      try {
        register('parent')
        const { call } = await connect('parent')
        const turn = beginDesktopMcpTurn('parent', new AbortController().signal)!
        const message = format === 'text code' ? 'background_uipi_blocked: access denied' : 'Access denied'
        const original = { type: 'text' as const, text: message }
        mocks.callTool.mockResolvedValueOnce({ content: [] }).mockResolvedValueOnce({
          content: [original],
          isError: true,
          ...(format === 'structured code' && { structuredContent: { code: 'background_uipi_blocked' } })
        })
        const result = await call('click')
        expect(result.isError).toBe(true)
        expect(result.content).toEqual([
          original,
          expect.objectContaining({ text: expect.stringContaining('complete this step directly') })
        ])
        if (format === 'structured code') expect(result.structuredContent).toEqual({ code: 'background_uipi_blocked' })
        await turn.finish()
      } finally {
        Object.defineProperty(process, 'platform', platform)
      }
    }
  )

  it('refuses get_window_state on Zen AI PID and app/window_id targets pointing to Zen AI', async () => {
    register('self-extended')
    const { call } = await connect('self-extended')
    const turn = beginDesktopMcpTurn('self-extended', new AbortController().signal)!

    const snapshotSelf = await call('get_window_state', { pid: process.pid })
    expect(snapshotSelf).toMatchObject({
      isError: true,
      structuredContent: expect.objectContaining({ code: 'desktop_self_target_forbidden' })
    })

    const byAppName = await call('run_steps', {
      app: 'Zen AI',
      steps: [{ tool: 'click', args: { role: 'button', name: 'Allow' } }]
    })
    expect(byAppName).toMatchObject({
      isError: true,
      structuredContent: expect.objectContaining({ code: 'desktop_self_target_forbidden' })
    })

    const { isAllowedDesktopBatch, targetsZenDesktop } = await import('@main/mcpServers/desktop/toolFilter')
    const zenWindowIds = new Set([987654])
    for (const window_id of [987654, '987654', '\u0085987654\u0085', '9.87654e5']) {
      expect(targetsZenDesktop('bring_to_front', { window_id }, zenWindowIds)).toBe(true)
    }
    expect(targetsZenDesktop('bring_to_front', { window_id: 111111 }, zenWindowIds)).toBe(false)
    for (const window_id of ['', '\u0085 \uFEFF']) {
      expect(targetsZenDesktop('bring_to_front', { window_id }, new Set([0]))).toBe(false)
    }
    // Unambiguous read-only list_windows inside run_steps targeting process.pid is allowed by self-target filter
    expect(targetsZenDesktop('run_steps', { steps: [{ tool: 'list_windows', args: { pid: process.pid } }] })).toBe(
      false
    )
    // Ambiguous mixed steps (read-only + mutating key) must fail closed in both self-target and batch filters
    const mixedShorthand = [{ list_windows: {}, click: { pid: process.pid } }]
    const mixedExplicit = [{ tool: 'list_windows', click: { pid: process.pid } }]
    expect(targetsZenDesktop('run_steps', { steps: mixedShorthand })).toBe(true)
    expect(targetsZenDesktop('run_steps', { steps: mixedExplicit })).toBe(true)
    expect(isAllowedDesktopBatch(mixedShorthand)).toBe(false)
    expect(isAllowedDesktopBatch(mixedExplicit)).toBe(false)
    // Observe inheriting process.pid targets get_window_state and must be refused
    expect(
      targetsZenDesktop('run_steps', {
        pid: process.pid,
        steps: [{ list_windows: {} }],
        observe: {}
      })
    ).toBe(true)
    expect(mocks.callTool).not.toHaveBeenCalled()
    await turn.finish()
  })
})

it('refuses assistant credentials at the desktop boundary', async () => {
  const caps = issueRuntimeCapabilities({ scope: await captureScope({}), runtimeId: 'test', contextId: 'ctx' }, [
    'assistant',
    'desktop'
  ])
  const status = vi.fn().mockReturnValue({ end: vi.fn() })
  const next = vi.fn()
  const call = (token: string) =>
    requireRuntimeAuth('desktop')(
      {
        params: { contextId: 'ctx' },
        socket: { remoteAddress: '127.0.0.1' },
        get: (k: string) => (k === 'authorization' ? 'Bearer ' + token : undefined)
      } as never,
      { status } as never,
      next
    )
  call(caps.bearer('assistant'))
  expect(status).toHaveBeenCalledWith(401)
  call(caps.bearer('desktop'))
  expect(next).toHaveBeenCalledOnce()
  caps.revoke()
})
