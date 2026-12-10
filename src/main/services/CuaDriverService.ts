import { loggerService } from '@logger'
import { type CallToolResult, CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js'
import type {
  DesktopControlLease,
  DesktopControlPermissions,
  DesktopControlStateEvent,
  DesktopControlStatus,
  DesktopPermissionKind
} from '@shared/desktopControl'
import { IpcChannel } from '@shared/IpcChannel'
import { BrowserWindow, globalShortcut, shell, systemPreferences } from 'electron'

import { configManager } from './ConfigManager'
import { type CuaDriverRuntime, findCuaDriverBinary, launchCuaDriver } from './cuaDriverRuntime'

const logger = loggerService.withContext('CuaDriverService')
const EMERGENCY_SHORTCUT = 'CommandOrControl+Shift+Escape'
// Windows reserves Ctrl+Shift+Escape for Task Manager.
const WINDOWS_EMERGENCY_FALLBACK = 'CommandOrControl+Alt+Shift+Escape'
const END_SESSION_TIMEOUT = 1500
const EMERGENCY_END_SESSION_TIMEOUT = 250

type Generation = {
  id: number
  controller: AbortController
  starting: Promise<CuaDriverRuntime>
  runtime?: CuaDriverRuntime
  disconnected?: boolean
}

type Lease = {
  status: DesktopControlLease
  controller: AbortController
  revoke?: () => void
  startingSession?: Promise<void>
  runtime?: CuaDriverRuntime
  releasing?: Promise<void>
}

export type DesktopLeaseResult =
  | { ok: true; signal: AbortSignal }
  | { ok: false; code: 'desktop_busy' | 'desktop_disabled'; message: string }

function broadcast(event: DesktopControlStateEvent) {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
      window.webContents.send(IpcChannel.DesktopControl_StateChanged, event)
    }
  }
}

export class CuaDriverService {
  private nextGeneration = 0
  private generation?: Generation
  private stopping?: Promise<void>
  private lease?: Lease
  private emergencyShortcut: string | null = null
  private permissionFingerprint?: string

  constructor(
    private readonly launch = launchCuaDriver,
    private readonly findBinary = findCuaDriverBinary,
    private readonly notify = broadcast
  ) {}

  isEnabled(): boolean {
    return configManager.getDesktopControlEnabled()
  }

  async setEnabled(enabled: boolean): Promise<DesktopControlStatus> {
    configManager.setDesktopControlEnabled(enabled)
    if (!enabled) await this.stop()
    this.changed()
    return this.getStatus()
  }

  getStatus(): DesktopControlStatus {
    const permissions = this.checkPermissions()
    return {
      enabled: this.isEnabled(),
      elevated: false,
      daemonRunning: permissions.daemonRunning,
      activeLease: this.getActiveLease(),
      emergencyShortcut: this.emergencyShortcut,
      permissions
    }
  }

  checkPermissions(): DesktopControlPermissions {
    const mac = process.platform === 'darwin'
    return {
      platform: process.platform,
      binaryAvailable: Boolean(this.findBinary()),
      // The bundled Windows driver does not authenticate its elevated tool callers to Zen AI.
      canRequestElevation: false,
      daemonRunning: Boolean(this.generation?.runtime && !this.generation.disconnected),
      accessibility: mac
        ? systemPreferences.isTrustedAccessibilityClient(false)
          ? 'granted'
          : 'not-granted'
        : 'not-applicable',
      screenRecording: mac ? systemPreferences.getMediaAccessStatus('screen') : 'not-applicable'
    }
  }

  async refreshPermissions(): Promise<DesktopControlPermissions> {
    const permissions = this.checkPermissions()
    if (
      permissions.platform === 'darwin' &&
      permissions.daemonRunning &&
      this.isEnabled() &&
      this.permissionFingerprint !== this.fingerprint(permissions)
    ) {
      await this.restart()
    }
    return this.checkPermissions()
  }

  async openPermissionSettings(kind: DesktopPermissionKind): Promise<boolean> {
    if (process.platform !== 'darwin') return false
    const pane = kind === 'accessibility' ? 'Privacy_Accessibility' : 'Privacy_ScreenCapture'
    await shell.openExternal(`x-apple.systempreferences:com.apple.preference.security?${pane}`)
    return true
  }

  ensureStarted(): Promise<CuaDriverRuntime> {
    if (!this.isEnabled()) return Promise.reject(new Error('Desktop control is disabled'))
    if (this.stopping) return this.stopping.then(() => this.ensureStarted())
    if (this.generation) {
      if (this.generation.controller.signal.aborted)
        return Promise.reject(new Error('Previous Cua Driver shutdown could not be confirmed'))
      return this.generation.starting
    }
    const binary = this.findBinary()
    if (!binary) return Promise.reject(new Error('Cua Driver executable unavailable for this platform'))

    // Each generation owns its startup and its exit callback. A retired child
    // cannot reset the client or the lease of its replacement.
    const controller = new AbortController()
    const generation: Generation = {
      id: ++this.nextGeneration,
      controller,
      starting: Promise.resolve().then(async () => {
        controller.signal.throwIfAborted()
        const runtime = await this.launch(binary, controller.signal, () => this.handleExit(generation))
        generation.runtime = runtime
        controller.signal.throwIfAborted()
        this.permissionFingerprint = this.fingerprint(this.checkPermissions())
        this.changed()
        return runtime
      })
    }
    this.generation = generation
    void generation.starting.catch(() => {
      if (this.generation === generation && !this.stopping) this.handleExit(generation)
    })
    return generation.starting
  }

  async restart(): Promise<void> {
    await this.stop()
    if (this.isEnabled()) await this.ensureStarted()
  }

  acquireLease(sessionId: string, revoke?: () => void): DesktopLeaseResult {
    if (!this.isEnabled()) return { ok: false, code: 'desktop_disabled', message: 'Desktop control is disabled' }
    const existing = this.lease
    if (
      this.stopping ||
      this.generation?.controller.signal.aborted ||
      (existing && (existing.status.sessionId !== sessionId || existing.controller.signal.aborted))
    ) {
      return { ok: false, code: 'desktop_busy', message: 'Desktop control is in use or is shutting down' }
    }
    if (existing) return { ok: true, signal: existing.controller.signal }
    const lease: Lease = { status: { sessionId, acquiredAt: Date.now() }, controller: new AbortController(), revoke }
    this.lease = lease
    const shortcuts =
      process.platform === 'win32' ? [EMERGENCY_SHORTCUT, WINDOWS_EMERGENCY_FALLBACK] : [EMERGENCY_SHORTCUT]
    try {
      this.emergencyShortcut =
        shortcuts.find((accelerator) =>
          globalShortcut.register(accelerator, () => {
            void this.emergencyStop().catch(() => logger.warn('Desktop emergency shutdown failed'))
          })
        ) ?? null
    } catch {
      this.emergencyShortcut = null
    }
    if (!this.emergencyShortcut) logger.warn('Desktop emergency shortcut unavailable')
    this.changed()
    return { ok: true, signal: lease.controller.signal }
  }

  getActiveLease(): DesktopControlLease | null {
    return this.lease && !this.lease.controller.signal.aborted ? { ...this.lease.status } : null
  }

  releaseLease(sessionId: string): Promise<void> {
    const lease = this.lease
    if (!lease || lease.status.sessionId !== sessionId) return Promise.resolve()
    return this.closeLease(lease)
  }

  async emergencyStop(): Promise<void> {
    // Restart is lazy. Shutting the daemon down also stops native work that
    // has already left the MCP request and cannot observe its cancellation.
    const stopping = this.halt(EMERGENCY_END_SESSION_TIMEOUT)
    this.notify({ reason: 'emergency-stop', status: this.getStatus() })
    await stopping
  }

  stop(): Promise<void> {
    return this.halt(END_SESSION_TIMEOUT)
  }

  private halt(endTimeout: number): Promise<void> {
    if (this.stopping) return this.stopping
    const generation = this.generation
    const lease = this.lease
    if (!generation && !lease) return Promise.resolve()
    this.stopping = Promise.resolve().then(async () => {
      try {
        if (lease) await this.closeLease(lease, endTimeout)
      } finally {
        try {
          if (generation) await this.disposeGeneration(generation)
        } finally {
          this.stopping = undefined
          this.changed()
        }
      }
    })
    if (generation && !generation.runtime) generation.controller.abort()
    lease?.revoke?.()
    if (lease) this.abortLease(lease)
    return this.stopping
  }

  async listTools(signal: AbortSignal) {
    signal.throwIfAborted()
    const { client } = await this.ensureStarted()
    const { tools } = await client.listTools({}, { signal })
    return tools
  }

  async callTool(sessionId: string, name: string, input: Record<string, unknown>, signal: AbortSignal) {
    const lease = this.lease
    if (!lease || lease.status.sessionId !== sessionId) throw new Error('Desktop lease is unavailable')
    const callSignal = AbortSignal.any([signal, lease.controller.signal])
    callSignal.throwIfAborted()
    const runtime = await this.ensureStarted()
    callSignal.throwIfAborted()
    lease.runtime = runtime
    lease.startingSession ??= runtime.client
      .callTool({ name: 'start_session', arguments: { session: `zen-${sessionId}` } }, CallToolResultSchema, {
        signal: lease.controller.signal,
        timeout: 5000
      })
      .then((result) => {
        if (result.isError) throw new Error('Cua Driver could not begin the desktop session')
      })
      .catch((error: unknown) => {
        lease.startingSession = undefined
        throw error
      })
    await lease.startingSession
    callSignal.throwIfAborted()
    return runtime.client.callTool({ name, arguments: input }, CallToolResultSchema, {
      signal: callSignal,
      timeout: 150_000
    }) as Promise<CallToolResult>
  }

  private fingerprint(permissions: DesktopControlPermissions) {
    return `${permissions.accessibility}:${permissions.screenRecording}`
  }

  private changed() {
    this.notify({ reason: 'state-changed', status: this.getStatus() })
  }

  private handleExit(generation: Generation) {
    if (this.generation !== generation || this.stopping) return
    generation.disconnected = true
    logger.warn('Cua Driver disconnected', { generation: generation.id })
    // No end_session can be sent through a closed transport.
    if (this.lease) this.lease.runtime = undefined
    void this.stop().catch(() => logger.warn('Cua Driver cleanup after disconnect failed'))
  }

  private async disposeGeneration(generation: Generation) {
    generation.controller.abort()
    await generation.starting.catch(() => undefined)
    // Retain the generation until shutdown is confirmed so a later stop can retry it.
    await generation.runtime?.stop()
    if (this.generation === generation) this.generation = undefined
  }

  private abortLease(lease: Lease) {
    if (lease.controller.signal.aborted) return
    lease.controller.abort()
    if (this.emergencyShortcut) globalShortcut.unregister(this.emergencyShortcut)
    this.emergencyShortcut = null
    this.changed()
  }

  private closeLease(lease: Lease, timeout = END_SESSION_TIMEOUT): Promise<void> {
    if (lease.releasing) return lease.releasing
    lease.releasing = Promise.resolve().then(async () => {
      try {
        if (lease.runtime) {
          const result = await lease.runtime.client.callTool(
            { name: 'end_session', arguments: { session: `zen-${lease.status.sessionId}` } },
            CallToolResultSchema,
            { timeout }
          )
          if (result.isError) throw new Error('Cua Driver could not end the desktop session')
        }
      } catch {
        logger.warn('Cua Driver session cleanup required daemon shutdown')
        if (!this.stopping && this.generation) await this.disposeGeneration(this.generation)
      } finally {
        if (this.lease === lease) this.lease = undefined
        this.changed()
      }
    })
    this.abortLease(lease)
    return lease.releasing
  }
}

export const cuaDriverService = new CuaDriverService()
