import { setImmediate as nextBrowserTurn } from 'node:timers/promises'

import { titleBarOverlayDark, titleBarOverlayLight } from '@main/config'
import { isMac } from '@main/constant'
import { t } from '@main/utils/locales'
import type { BrowserLiveNavigation, BrowserLiveViewport } from '@shared/browserLive'
import { randomUUID } from 'crypto'
import { app, BrowserView, BrowserWindow, dialog, nativeTheme, session, shell } from 'electron'
import TurndownService from 'turndown'

import { parsePublicWebUrl } from '../publicWebNetwork'
import { clickTargetScript, clickVerificationScript } from './clickScripts'
import {
  DEFAULT_BROWSER_VIEWPORT,
  HANDOFF_BAR_HEIGHT,
  MAX_BROWSER_VIEWPORT,
  MIN_BROWSER_VIEWPORT,
  SESSION_KEY_DEFAULT,
  SESSION_KEY_PRIVATE,
  TAB_BAR_HEIGHT
} from './constants'
import { type BrowserDownloadInfo, BrowserDownloadManager } from './downloads'
import { allowBrowserNavigation, protectBrowserSession } from './network'
import { BrowserOperationLimiter } from './operationLimiter'
import { TAB_BAR_HTML } from './tabbar-html'
import {
  type BrowserActiveTab,
  type BrowserHandoffInfo,
  type BrowserHandoffResult,
  type BrowserLiveObservation,
  type BrowserLiveWindow,
  type BrowserUserAction,
  logger,
  type TabInfo,
  type WindowInfo
} from './types'
import { type BrowserPageSignals, detectUserAction, USER_ACTION_DETECTION_SCRIPT } from './userAction'

const EARLY_USER_CONTINUATION_GRACE_MS = 30_000
const LIVE_HANDOFF_SUBSCRIPTION_GRACE_MS = 1_500
const CLICK_POPUP_GRACE_MS = 500

function liveTabOrigin(url: string) {
  if (!/^https?:\/\//i.test(url) || !URL.canParse(url)) return ''
  return new URL(url).origin
}

/**
 * Controller for managing browser windows via Chrome DevTools Protocol (CDP).
 * Supports two modes: normal (persistent) and private (ephemeral).
 * Normal mode persists user data (cookies, localStorage, etc.) globally across all clients.
 * Private mode is ephemeral - data is cleared when the window closes.
 */
export class CdpBrowserController {
  private windows: Map<string, WindowInfo> = new Map()
  private windowCreation: Map<string, Promise<WindowInfo>> = new Map()
  private readonly maxWindows: number
  private readonly idleTimeoutMs: number
  private readonly turndownService: TurndownService
  private readonly operationLimiter: BrowserOperationLimiter
  private readonly navigationTabs = new Set<TabInfo>()
  private readonly tabClosures = new Map<TabInfo, Promise<void>>()
  private readonly clickedTargets = new Set<string>()
  private readonly downloadManager: BrowserDownloadManager
  private privateStorageClearPromise: Promise<void> | undefined
  private privateStorageUsed = false
  private readonly browserNetworkReady = new Map<string, Promise<void>>()
  private disposed = false
  private liveHostAvailable = false
  private liveSubscribed = false
  private dockedViewport: BrowserLiveViewport = { ...DEFAULT_BROWSER_VIEWPORT }
  private readonly liveListeners = new Set<(event: BrowserLiveObservation) => void>()
  private readonly updateTheme = () => {
    const isDark = nativeTheme.shouldUseDarkColors
    for (const windowInfo of this.windows.values()) {
      if (windowInfo.tabBarView && !windowInfo.tabBarView.webContents.isDestroyed()) {
        windowInfo.tabBarView.webContents.executeJavaScript(`window.setTheme(${isDark})`).catch(() => {})
      }
    }
  }

  constructor(options?: {
    maxWindows?: number
    idleTimeoutMs?: number
    maxConcurrentOperations?: number
    operationQueueTimeoutMs?: number
  }) {
    this.maxWindows = options?.maxWindows ?? 5
    this.idleTimeoutMs = options?.idleTimeoutMs ?? 5 * 60 * 1000
    this.turndownService = new TurndownService()
    this.operationLimiter = new BrowserOperationLimiter(
      options?.maxConcurrentOperations ?? 2,
      options?.operationQueueTimeoutMs ?? 5000
    )
    this.downloadManager = new BrowserDownloadManager((webContentsId) => this.findTabByWebContentsId(webContentsId))

    // Listen for theme changes and update all tab bars
    nativeTheme.on('updated', this.updateTheme)
  }

  private getWindowKey(privateMode: boolean): string {
    return privateMode ? SESSION_KEY_PRIVATE : SESSION_KEY_DEFAULT
  }

  private getPartition(privateMode: boolean): string {
    return privateMode ? SESSION_KEY_PRIVATE : `persist:${SESSION_KEY_DEFAULT}`
  }

  private async prepareBrowserNetwork(privateMode: boolean): Promise<void> {
    const partition = this.getPartition(privateMode)
    let ready = this.browserNetworkReady.get(partition)
    if (!ready) {
      // Browser traffic follows the computer's network independently of the
      // application's API proxy selection. Keep Chromium's live system resolver.
      const browserSession = session.fromPartition(partition)
      protectBrowserSession(browserSession)
      ready = browserSession.setProxy({ mode: 'system' })
      this.browserNetworkReady.set(partition, ready)
    }
    try {
      await ready
    } catch (error) {
      this.browserNetworkReady.delete(partition)
      throw error
    }
  }

  private pauseForUser(tab: TabInfo): void {
    tab.manualControl = true
    if (tab.userActionDetectionTimer) clearTimeout(tab.userActionDetectionTimer)
    tab.userActionDetectionTimer = undefined
    const debuggerClient = tab.view.webContents.debugger
    if (debuggerClient.isAttached()) debuggerClient.detach()
  }

  public observeLive(listener: (event: BrowserLiveObservation) => void): () => void {
    this.liveListeners.add(listener)
    return () => this.liveListeners.delete(listener)
  }

  private emitLive(privateMode?: boolean, step?: BrowserLiveObservation['step'], navigatedTabId?: string) {
    for (const listener of this.liveListeners) {
      try {
        listener({ privateMode, step, navigatedTabId })
      } catch {
        logger.debug('Browser live observer failed')
      }
    }
  }

  public reportLiveTool(
    privateMode: boolean,
    tool: string,
    phase: 'started' | 'completed' | 'failed' | 'awaiting_user'
  ) {
    if (!this.liveListeners.size) return
    const tabId = this.getWindowAndTab(privateMode)?.tab.id
    this.emitLive(privateMode, { tool, phase, tabId })
  }

  public getLiveWindows(): BrowserLiveWindow[] {
    return [...this.windows.values()]
      .filter(({ window }) => !window.isDestroyed())
      .map((info) => {
        const tab = info.activeTabId ? info.tabs.get(info.activeTabId) : undefined
        const contents = tab && !tab.view.webContents.isDestroyed() ? tab.view.webContents : undefined
        const target = info.handoff?.tabId
          ? info.tabs.get(info.handoff.tabId)
          : [...info.tabs.values()].find((item) => item.manualControl || item.userAction)
        return {
          privateMode: info.privateMode,
          tabs: [...info.tabs.values()]
            .filter(({ view }) => !view.webContents.isDestroyed())
            .map(({ id, view }) => ({
              id,
              title: view.webContents.getTitle().slice(0, 512),
              url: liveTabOrigin(view.webContents.getURL()),
              privateMode: info.privateMode,
              canGoBack: view.webContents.canGoBack(),
              canGoForward: view.webContents.canGoForward()
            })),
          tabId: contents ? info.activeTabId : null,
          contents,
          viewport: this.getLiveViewport(info),
          poppedOut: Boolean(info.poppedOut),
          manual: this.hasUserControl(info),
          handoff:
            info.handoff || target?.userAction
              ? {
                  tabId: target?.id ?? null,
                  reason: target?.userAction?.reason ?? 'confirmation',
                  since: info.handoff?.createdAt ?? target!.userAction!.detectedAt
                }
              : null
        }
      })
  }

  public setLiveHostAvailable(available: boolean, restoreNativeHandoff = true): void {
    if (this.liveHostAvailable === available) return
    this.liveHostAvailable = available
    if (available) return

    for (const info of this.windows.values()) {
      this.clearLiveHandoffFallback(info)
      if (restoreNativeHandoff && !info.poppedOut && this.hasUserControl(info)) {
        this.setWindowPoppedOut(info.privateMode, true)
      }
    }
  }

  public setLiveSubscribed(subscribed: boolean, restoreNativeHandoff = true): void {
    if (this.liveSubscribed === subscribed) return
    this.liveSubscribed = subscribed
    for (const info of this.windows.values()) {
      this.clearLiveHandoffFallback(info)
      if (!subscribed && restoreNativeHandoff && this.hasUserControl(info))
        this.setWindowPoppedOut(info.privateMode, true)
      else this.syncWindowPresentation(info)
    }
  }

  public async enterManualControl(privateMode: boolean, tabId: string): Promise<boolean> {
    const target = this.getWindowAndTab(privateMode, tabId)
    if (!target || target.tab.view.webContents.isDestroyed()) return false
    const { windowInfo, tab } = target
    if (!tab.manualControl) this.pauseForUser(tab)
    await this.switchTab(privateMode, tabId)
    this.sendHandoffUpdate(windowInfo)
    return true
  }

  public completeUserHandoff(privateMode: boolean): boolean {
    const info = this.windows.get(this.getWindowKey(privateMode))
    if (!info || !this.hasUserControl(info)) return false
    this.resolveHandoff(info, 'continued')
    return true
  }

  private activeTabDetails(info?: WindowInfo): BrowserActiveTab | undefined {
    const tab = info?.activeTabId ? info.tabs.get(info.activeTabId) : undefined
    const contents = tab?.view.webContents
    if (!tab || !contents || contents.isDestroyed()) return undefined
    return { activeTabId: tab.id, currentUrl: contents.getURL(), title: contents.getTitle() }
  }

  public setWindowPoppedOut(privateMode: boolean, poppedOut: boolean): boolean {
    const info = this.windows.get(this.getWindowKey(privateMode))
    if (!info) return false
    this.clearLiveHandoffFallback(info)
    if (info.window.isDestroyed()) return false
    info.poppedOut = poppedOut
    this.syncWindowPresentation(info, poppedOut)
    this.emitLive(privateMode)
    return true
  }

  public setLiveViewport(viewport: BrowserLiveViewport): void {
    const width = Math.min(MAX_BROWSER_VIEWPORT.width, Math.max(MIN_BROWSER_VIEWPORT.width, Math.round(viewport.width)))
    const height = Math.min(
      MAX_BROWSER_VIEWPORT.height,
      Math.max(MIN_BROWSER_VIEWPORT.height, Math.round(viewport.height))
    )
    if (!Number.isFinite(width) || !Number.isFinite(height)) return
    if (width === this.dockedViewport.width && height === this.dockedViewport.height) return

    this.dockedViewport = { width, height }
    const docked = [...this.windows.values()].filter((info) => !info.poppedOut && !info.window.isDestroyed())
    for (const info of docked) {
      info.window.setContentSize(width, height + TAB_BAR_HEIGHT)
      this.updateViewBounds(info)
    }
    for (const info of docked) this.emitLive(info.privateMode)
  }

  private syncWindowPresentation(info: WindowInfo, focus = false) {
    const { window, presentation: previous } = info
    if (window.isDestroyed()) return
    const supportsInvisibleHost = process.platform === 'win32' || process.platform === 'darwin'
    const next = info.poppedOut ? 'popped-out' : this.liveSubscribed && supportsInvisibleHost ? 'docked-live' : 'hidden'
    if (previous === next) {
      if (focus && next === 'popped-out') {
        window.show()
        window.focus()
      }
      return
    }
    info.presentation = next

    if (next === 'hidden') window.hide()
    if (supportsInvisibleHost) {
      const docked = next === 'docked-live'
      if (docked) window.setOpacity(0)
      window.setIgnoreMouseEvents(docked)
      window.setSkipTaskbar(docked)
      window.setFocusable(!docked)
      if (!docked) window.setOpacity(1)
    }
    if (next === 'popped-out') {
      window.show()
      window.focus()
    } else if (previous === 'popped-out') {
      if (window.isMaximized()) window.unmaximize()
      window.setContentSize(this.dockedViewport.width, this.dockedViewport.height + TAB_BAR_HEIGHT)
    }
    if (next === 'docked-live') window.showInactive()
    this.updateViewBounds(info)
  }

  public navigateHistory(privateMode: boolean, action: BrowserLiveNavigation): boolean {
    const target = this.getWindowAndTab(privateMode)
    const contents = target?.tab.view.webContents
    if (!target || !contents || contents.isDestroyed()) return false
    const { windowInfo, tab } = target
    if (!(tab.manualControl || windowInfo.handoff?.tabId === tab.id)) return false
    if (action === 'back' && !contents.canGoBack()) return false
    if (action === 'forward' && !contents.canGoForward()) return false
    if (action === 'back') this.handleBackAction(windowInfo)
    else if (action === 'forward') this.handleForwardAction(windowInfo)
    else this.handleRefreshAction(windowInfo)
    this.touchTab(windowInfo.windowKey, tab.id)
    return true
  }

  private hasUserControl(info: WindowInfo): boolean {
    return Boolean(info.handoff || [...info.tabs.values()].some((tab) => tab.manualControl || tab.userAction))
  }

  private clearLiveHandoffFallback(info: WindowInfo) {
    clearTimeout(info.liveHandoffFallback)
    info.liveHandoffFallback = undefined
  }

  private closeBrowserWindow(info: WindowInfo) {
    this.resolveHandoff(info, 'closed')
    if (!info.window.isDestroyed()) info.window.close()
  }

  private showForUser(info: WindowInfo) {
    if (this.disposed || info.window.isDestroyed() || this.windows.get(info.windowKey) !== info) return
    if (!this.liveHostAvailable || info.poppedOut) {
      this.setWindowPoppedOut(info.privateMode, true)
      return
    }
    if (this.liveSubscribed || info.liveHandoffFallback) return

    info.liveHandoffFallback = setTimeout(() => {
      info.liveHandoffFallback = undefined
      if (
        !this.disposed &&
        !this.liveSubscribed &&
        !info.window.isDestroyed() &&
        this.windows.get(info.windowKey) === info &&
        this.hasUserControl(info)
      ) {
        this.setWindowPoppedOut(info.privateMode, true)
      }
    }, LIVE_HANDOFF_SUBSCRIPTION_GRACE_MS).unref()
  }

  public assertAutomationAllowed(privateMode = false): void {
    const windowInfo = this.windows.get(this.getWindowKey(privateMode))
    if (windowInfo && this.hasUserControl(windowInfo)) {
      throw new Error('Browser is under user control. Call wait_for_user and wait for Continue before page operations.')
    }
  }

  public getAutomationHandoff(privateMode = false) {
    const info = this.windows.get(this.getWindowKey(privateMode))
    const tab =
      (info?.handoff?.tabId ? info.tabs.get(info.handoff.tabId) : undefined) ??
      [...(info?.tabs.values() ?? [])].find((item) => item.manualControl)
    if (!info?.handoff && !tab) return undefined
    const tabId = info?.handoff?.tabId ?? tab?.id
    return {
      status: 'awaiting_user',
      executed: false,
      tabId,
      userAction: tab?.userAction ?? {
        reason: info?.handoff?.reason ?? 'confirmation',
        message: info?.handoff?.message ?? 'Complete the browser handoff first.'
      },
      guidance:
        'Browser automation is paused for user action. Do not repeat page operations or reopen the challenge. Call wait_for_user for this tab, then inspect the page after Continue; independent non-browser work may proceed.'
    }
  }

  private async ensureAppReady() {
    if (this.disposed) throw new Error('Browser controller is closed')
    if (!app.isReady()) {
      await app.whenReady()
    }
    if (this.disposed) throw new Error('Browser controller is closed')
  }

  public async dispose(): Promise<void> {
    this.disposed = true
    nativeTheme.removeListener('updated', this.updateTheme)
    for (const info of this.windows.values()) this.clearLiveHandoffFallback(info)
    await Promise.allSettled([...this.windowCreation.values()])
    await this.reset()
    await Promise.all([...this.tabClosures.values()])
  }

  /**
   * Electron's non-persistent partitions live for the lifetime of the app,
   * not the lifetime of a BrowserWindow. Clear the private partition
   * explicitly so reopening a private browser in the same process cannot
   * inherit cookies or localStorage from the previous private session.
   */
  private clearPrivateBrowserStorage(after?: Promise<unknown>): Promise<void> {
    if (this.privateStorageClearPromise) {
      return this.privateStorageClearPromise
    }
    if (!this.privateStorageUsed) return Promise.resolve()

    const clearPromise = (async () => {
      try {
        await after
        const fromPartition = session?.fromPartition
        if (typeof fromPartition !== 'function') {
          return
        }

        const browserSession = fromPartition.call(session, this.getPartition(true))
        await browserSession.clearStorageData()
        await browserSession.clearCache()
        this.privateStorageUsed = false
        logger.info('Private browser storage cleared')
      } catch (error) {
        // Cleanup is best effort during window shutdown. Never let an
        // Electron close event create an unhandled rejection.
        logger.warn('Failed to clear private browser storage', { error })
      }
    })()

    this.privateStorageClearPromise = clearPromise
    void clearPromise.then(() => {
      if (this.privateStorageClearPromise === clearPromise) {
        this.privateStorageClearPromise = undefined
      }
    })
    return clearPromise
  }

  private findTabByWebContentsId(webContentsId: number): { tabId: string; privateMode: boolean } | undefined {
    for (const windowInfo of this.windows.values()) {
      for (const tab of windowInfo.tabs.values()) {
        if (tab.view.webContents.id === webContentsId) {
          return { tabId: tab.id, privateMode: windowInfo.privateMode }
        }
      }
    }
    return undefined
  }

  private getWindowAndTab(privateMode: boolean, tabId?: string): { windowInfo: WindowInfo; tab: TabInfo } | undefined {
    const windowInfo = this.windows.get(this.getWindowKey(privateMode))
    if (!windowInfo) return undefined
    const actualTabId = tabId ?? windowInfo.activeTabId
    if (!actualTabId) return undefined
    const tab = windowInfo.tabs.get(actualTabId)
    return tab ? { windowInfo, tab } : undefined
  }

  private clearUserActionForNavigation(tab: TabInfo, preserveManualControl = false): void {
    if (tab.userActionDetectionTimer) clearTimeout(tab.userActionDetectionTimer)
    tab.userActionDetectionTimer = undefined
    if (preserveManualControl && tab.manualControl) return
    tab.externalBrowserOpened = false
    tab.userAction = undefined
    tab.userActionFingerprint = undefined
    tab.dismissedUserActionFingerprint = undefined
  }

  private scheduleUserActionDetection(windowInfo: WindowInfo | undefined, tab: TabInfo): void {
    if (tab.userActionDetectionTimer) clearTimeout(tab.userActionDetectionTimer)
    if (!windowInfo || tab.view.webContents.isDestroyed()) return
    if (tab.manualControl || windowInfo.handoff) return
    tab.userActionDetectionTimer = setTimeout(() => {
      tab.userActionDetectionTimer = undefined
      void this.detectUserActionForTab(windowInfo, tab)
    }, 450)
  }

  private async detectUserActionForTab(
    windowInfo: WindowInfo | undefined,
    tab: TabInfo,
    contentText?: string
  ): Promise<void> {
    if (!windowInfo || tab.view.webContents.isDestroyed() || tab.manualControl || windowInfo.handoff) return

    try {
      let inspected: unknown
      try {
        inspected = await tab.view.webContents.executeJavaScript(USER_ACTION_DETECTION_SCRIPT)
      } catch (error) {
        if (contentText === undefined) throw error
      }
      if (tab.view.webContents.isDestroyed() || tab.manualControl || windowInfo.handoff) return
      if ((!inspected || typeof inspected !== 'object') && contentText === undefined) return
      const signals: BrowserPageSignals = {
        url: tab.view.webContents.getURL(),
        title: tab.view.webContents.getTitle(),
        text: contentText ?? '',
        hasPasswordField: false,
        hasLoginControl: false,
        hasCaptchaField: false,
        hasVerificationControl: false,
        hasAuthorizationControl: false,
        ...(inspected && typeof inspected === 'object' ? inspected : {})
      }
      const detected =
        detectUserAction(signals) ?? (contentText ? detectUserAction({ ...signals, text: contentText }) : undefined)
      if (!detected) {
        if (tab.userAction) {
          tab.userAction = undefined
          tab.userActionFingerprint = undefined
          this.sendHandoffUpdate(windowInfo)
          this.updateViewBounds(windowInfo)
        }
        return
      }

      const fingerprint = `${detected.reason}:${signals.url}`
      if (tab.dismissedUserActionFingerprint === fingerprint || tab.userActionFingerprint === fingerprint) return

      const userAction: BrowserUserAction = {
        reason: detected.reason,
        message: detected.message,
        url: signals.url,
        detectedAt: Date.now()
      }
      tab.userAction = userAction
      tab.userActionFingerprint = fingerprint
      this.pauseForUser(tab)

      if (windowInfo.activeTabId !== tab.id) {
        await this.switchTab(windowInfo.privateMode, tab.id).catch(() => undefined)
      }
      this.emitLive(windowInfo.privateMode, { tool: 'wait_for_user', phase: 'awaiting_user', tabId: tab.id })
      this.showForUser(windowInfo)
      this.sendHandoffUpdate(windowInfo)
      this.updateViewBounds(windowInfo)
      logger.info('Browser user action required', {
        reason: userAction.reason,
        tabId: tab.id,
        privateMode: windowInfo.privateMode,
        url: userAction.url
      })
    } catch (error) {
      // Some pages deliberately block script execution. They are not
      // necessarily authentication pages, so keep navigation usable.
      logger.debug('Browser user-action detection skipped', {
        tabId: tab.id,
        error: error instanceof Error ? error.message : String(error)
      })
    }
  }

  private resumeTab(tab: TabInfo, recordContinuation: boolean): void {
    tab.manualControl = false
    if (tab.userActionFingerprint) {
      tab.dismissedUserActionFingerprint = tab.userActionFingerprint
      if (recordContinuation && tab.userAction) {
        tab.lastUserActionContinuation = {
          fingerprint: tab.userActionFingerprint,
          reason: tab.userAction.reason,
          continuedAt: Date.now()
        }
      }
    }
    tab.userAction = undefined
    tab.userActionFingerprint = undefined
  }

  public getUserAction(privateMode = false, tabId?: string): (BrowserUserAction & { tabId: string }) | undefined {
    const result = this.getWindowAndTab(privateMode, tabId)
    if (!result?.tab.userAction) return undefined
    return { ...result.tab.userAction, tabId: result.tab.id }
  }

  public getTabTitle(privateMode = false, tabId?: string): string | undefined {
    const result = this.getWindowAndTab(privateMode, tabId)
    if (!result || result.tab.view.webContents.isDestroyed()) return undefined
    return result.tab.title || result.tab.view.webContents.getTitle() || undefined
  }

  public async waitForUserActionDetection(
    privateMode = false,
    tabId?: string,
    delayMs = 350
  ): Promise<(BrowserUserAction & { tabId: string }) | undefined> {
    const delay = Math.max(0, Math.min(delayMs, 1500))
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay))
    const result = this.getWindowAndTab(privateMode, tabId)
    if (result) await this.detectUserActionForTab(result.windowInfo, result.tab)
    return this.getUserAction(privateMode, tabId)
  }

  public listDownloads(options?: { privateMode?: boolean; tabId?: string }): BrowserDownloadInfo[] {
    return this.downloadManager.list(options)
  }

  public getDownload(downloadId: string): BrowserDownloadInfo | undefined {
    return this.downloadManager.get(downloadId)
  }

  public waitForDownload(options?: {
    downloadId?: string
    privateMode?: boolean
    tabId?: string
    timeoutMs?: number
  }): Promise<BrowserDownloadInfo> {
    return this.downloadManager.waitForDownload(options)
  }

  private touchWindow(windowKey: string) {
    const windowInfo = this.windows.get(windowKey)
    if (windowInfo) windowInfo.lastActive = Date.now()
  }

  private touchTab(windowKey: string, tabId: string) {
    const windowInfo = this.windows.get(windowKey)
    if (windowInfo) {
      const tab = windowInfo.tabs.get(tabId)
      if (tab) tab.lastActive = Date.now()
      windowInfo.lastActive = Date.now()
    }
  }

  private closeTabInternal(windowInfo: WindowInfo, tabId: string): Promise<void> {
    const tab = windowInfo.tabs.get(tabId)
    if (!tab) return Promise.resolve()
    const pending = this.tabClosures.get(tab)
    if (pending) return pending

    this.clearUserActionForNavigation(tab)
    tab.popupListeners?.forEach((listener) => listener())
    const contents = tab.view.webContents
    const closing = (async () => {
      // Promise continuations can run inside Chromium navigation callbacks.
      // Retain the view and leave that native stack before stopping/closing it.
      await nextBrowserTurn()
      if (!contents.isDestroyed() && contents.debugger.isAttached()) contents.debugger.detach()
      if (!windowInfo.window.isDestroyed()) windowInfo.window.removeBrowserView(tab.view)
      // BrowserView has no destroy() API. Explicitly close its WebContents;
      // dropping the detached view instead leaves native teardown to GC.
      if (!contents.isDestroyed()) contents.close({ waitForBeforeUnload: false })
    })()
      .catch((error) => {
        logger.warn('Error closing tab', { error, windowKey: windowInfo.windowKey, tabId })
      })
      .finally(() => this.tabClosures.delete(tab))
    this.tabClosures.set(tab, closing)
    return closing
  }

  private async ensureDebuggerAttached(dbg: Electron.Debugger, sessionKey: string) {
    if (!dbg.isAttached()) {
      try {
        logger.info('Attaching debugger', { sessionKey })
        dbg.attach('1.3')
        await dbg.sendCommand('Page.enable')
        await dbg.sendCommand('Runtime.enable')
        logger.info('Debugger attached and domains enabled')
      } catch (error) {
        logger.error('Failed to attach debugger', { error })
        throw error
      }
    }
  }

  private async sweepIdle() {
    const now = Date.now()
    const windowKeys = Array.from(this.windows.keys())
    for (const windowKey of windowKeys) {
      const windowInfo = this.windows.get(windowKey)
      if (!windowInfo) continue
      if (windowInfo.handoff || [...windowInfo.tabs.values()].some((tab) => tab.manualControl)) continue
      if (now - windowInfo.lastActive > this.idleTimeoutMs) {
        const tabIds = Array.from(windowInfo.tabs.keys())
        for (const tabId of tabIds) {
          await this.closeTabInternal(windowInfo, tabId)
        }
        this.closeBrowserWindow(windowInfo)
        this.windows.delete(windowKey)
      }
    }
  }

  private async evictIfNeeded(newWindowKey: string) {
    if (this.windows.size < this.maxWindows) return
    let lruKey: string | null = null
    let lruTime = Number.POSITIVE_INFINITY
    for (const [key, windowInfo] of this.windows.entries()) {
      if (key === newWindowKey) continue
      if (windowInfo.lastActive < lruTime) {
        lruTime = windowInfo.lastActive
        lruKey = key
      }
    }
    if (lruKey) {
      const windowInfo = this.windows.get(lruKey)
      if (windowInfo) {
        for (const [tabId] of windowInfo.tabs.entries()) {
          await this.closeTabInternal(windowInfo, tabId)
        }
        this.closeBrowserWindow(windowInfo)
      }
      this.windows.delete(lruKey)
      logger.info('Evicted window to respect maxWindows', { evicted: lruKey })
    }
  }

  private sendTabBarUpdate(windowInfo: WindowInfo) {
    this.emitLive(windowInfo.privateMode)
    if (!windowInfo.tabBarView || !windowInfo.tabBarView.webContents || windowInfo.tabBarView.webContents.isDestroyed())
      return

    const tabs = Array.from(windowInfo.tabs.values()).map((tab) => ({
      id: tab.id,
      title: tab.title || 'New Tab',
      url: tab.url,
      isActive: tab.id === windowInfo.activeTabId
    }))

    let activeUrl = ''
    let canGoBack = false
    let canGoForward = false

    if (windowInfo.activeTabId) {
      const activeTab = windowInfo.tabs.get(windowInfo.activeTabId)
      if (activeTab && !activeTab.view.webContents.isDestroyed()) {
        activeUrl = activeTab.view.webContents.getURL()
        canGoBack = activeTab.view.webContents.canGoBack()
        canGoForward = activeTab.view.webContents.canGoForward()
      }
    }

    const script = `window.updateTabs(${JSON.stringify(tabs)}, ${JSON.stringify(activeUrl)}, ${canGoBack}, ${canGoForward})`
    windowInfo.tabBarView.webContents.executeJavaScript(script).catch((error) => {
      logger.debug('Tab bar update failed', { error, windowKey: windowInfo.windowKey })
    })
  }

  private resolveHandoff(windowInfo: WindowInfo, status: 'continued' | 'closed') {
    this.clearLiveHandoffFallback(windowInfo)
    const handoff = windowInfo.handoff
    if (!handoff && !this.hasUserControl(windowInfo)) return
    const activeTab = this.activeTabDetails(windowInfo)
    clearTimeout(handoff?.timeoutHandle)
    windowInfo.handoff = undefined
    for (const tab of windowInfo.tabs.values()) this.resumeTab(tab, !handoff && status === 'continued')
    this.sendHandoffUpdate(windowInfo)
    this.updateViewBounds(windowInfo)
    handoff?.resolve({ id: handoff.id, status, ...activeTab })
  }

  private sendHandoffUpdate(windowInfo: WindowInfo) {
    this.emitLive(windowInfo.privateMode)
    if (!windowInfo.tabBarView || windowInfo.tabBarView.webContents.isDestroyed()) return

    const activeTab = windowInfo.activeTabId ? windowInfo.tabs.get(windowInfo.activeTabId) : undefined
    const controlTab = activeTab?.userAction ? activeTab : [...windowInfo.tabs.values()].find((tab) => tab.userAction)
    const message =
      windowInfo.handoff?.message ??
      controlTab?.userAction?.message ??
      ([...windowInfo.tabs.values()].some((tab) => tab.manualControl) ? t('browser.handoff_default') : undefined)
    const script = message
      ? `window.showHandoff(${JSON.stringify(message)}, ${!!activeTab?.externalBrowserOpened})`
      : 'window.hideHandoff()'

    windowInfo.tabBarView.webContents.executeJavaScript(script).catch((error) => {
      logger.debug('Handoff bar update failed', { error, windowKey: windowInfo.windowKey })
    })
  }

  private handleNavigateAction(windowInfo: WindowInfo, url: string) {
    if (!windowInfo.activeTabId) return
    const activeTab = windowInfo.tabs.get(windowInfo.activeTabId)
    if (!activeTab || activeTab.view.webContents.isDestroyed()) return

    let finalUrl = url.trim()
    if (!/^https?:\/\//i.test(finalUrl)) {
      if (/^[a-zA-Z0-9][a-zA-Z0-9-]*\.[a-zA-Z]{2,}/.test(finalUrl) || finalUrl.includes('.')) {
        finalUrl = 'https://' + finalUrl
      } else {
        finalUrl = 'https://www.google.com/search?q=' + encodeURIComponent(finalUrl)
      }
    }

    if (!allowBrowserNavigation(finalUrl)) return
    activeTab.view.webContents.loadURL(finalUrl).catch((error) => {
      logger.warn('Navigation failed in tab bar', { error, url: finalUrl, tabId: windowInfo.activeTabId })
    })
  }

  private handleBackAction(windowInfo: WindowInfo) {
    if (!windowInfo.activeTabId) return
    const activeTab = windowInfo.tabs.get(windowInfo.activeTabId)
    if (!activeTab || activeTab.view.webContents.isDestroyed()) return

    if (activeTab.view.webContents.canGoBack()) {
      activeTab.view.webContents.goBack()
    }
  }

  private handleForwardAction(windowInfo: WindowInfo) {
    if (!windowInfo.activeTabId) return
    const activeTab = windowInfo.tabs.get(windowInfo.activeTabId)
    if (!activeTab || activeTab.view.webContents.isDestroyed()) return

    if (activeTab.view.webContents.canGoForward()) {
      activeTab.view.webContents.goForward()
    }
  }

  private handleRefreshAction(windowInfo: WindowInfo) {
    if (!windowInfo.activeTabId) return
    const activeTab = windowInfo.tabs.get(windowInfo.activeTabId)
    if (!activeTab || activeTab.view.webContents.isDestroyed()) return

    activeTab.view.webContents.reload()
  }

  private setupTabBarMessageHandler(windowInfo: WindowInfo) {
    if (!windowInfo.tabBarView) return

    windowInfo.tabBarView.webContents.on('console-message', (_event, _level, message) => {
      try {
        const parsed = JSON.parse(message)
        if (parsed?.channel === 'tabbar-action' && parsed?.payload) {
          this.handleTabBarAction(windowInfo, parsed.payload)
        }
      } catch {
        // Not a JSON message, ignore
      }
    })

    windowInfo.tabBarView.webContents
      .executeJavaScript(`
      (function() {
        window.addEventListener('message', function(e) {
          if (e.data && e.data.channel === 'tabbar-action') {
            console.log(JSON.stringify(e.data));
          }
        });
      })();
    `)
      .catch((error) => {
        logger.debug('Tab bar message handler setup failed', { error, windowKey: windowInfo.windowKey })
      })
  }

  private handleTabBarAction(windowInfo: WindowInfo, action: { type: string; tabId?: string; url?: string }) {
    if (action.type === 'switch' && action.tabId) {
      this.switchTab(windowInfo.privateMode, action.tabId).catch((error) => {
        logger.warn('Tab switch failed', { error, tabId: action.tabId, windowKey: windowInfo.windowKey })
      })
    } else if (action.type === 'close' && action.tabId) {
      this.closeTab(windowInfo.privateMode, action.tabId).catch((error) => {
        logger.warn('Tab close failed', { error, tabId: action.tabId, windowKey: windowInfo.windowKey })
      })
    } else if (action.type === 'new') {
      this.createTab(windowInfo.privateMode, true)
        .then(({ tabId }) => this.switchTab(windowInfo.privateMode, tabId))
        .catch((error) => {
          logger.warn('New tab creation failed', { error, windowKey: windowInfo.windowKey })
        })
    } else if (action.type === 'navigate' && action.url) {
      this.handleNavigateAction(windowInfo, action.url)
    } else if (action.type === 'back') {
      this.handleBackAction(windowInfo)
    } else if (action.type === 'forward') {
      this.handleForwardAction(windowInfo)
    } else if (action.type === 'refresh') {
      this.handleRefreshAction(windowInfo)
    } else if (action.type === 'open-external') {
      void this.openInSystemBrowser(windowInfo).catch((error) => {
        logger.warn('Opening system browser failed', { error })
        if (!windowInfo.window.isDestroyed()) {
          void dialog.showMessageBox(windowInfo.window, {
            type: 'error',
            message: t('browser.external_failed')
          })
        }
      })
    } else if (action.type === 'handoff-continue') {
      this.completeUserHandoff(windowInfo.privateMode)
    } else if (action.type === 'window-minimize') {
      if (!windowInfo.window.isDestroyed()) {
        windowInfo.window.minimize()
      }
    } else if (action.type === 'window-maximize') {
      if (!windowInfo.window.isDestroyed()) {
        if (windowInfo.window.isMaximized()) {
          windowInfo.window.unmaximize()
        } else {
          windowInfo.window.maximize()
        }
      }
    } else if (action.type === 'window-close') {
      this.closeBrowserWindow(windowInfo)
    }
  }

  private async openInSystemBrowser(windowInfo: WindowInfo): Promise<void> {
    const tab = windowInfo.activeTabId ? windowInfo.tabs.get(windowInfo.activeTabId) : undefined
    if (!tab || tab.view.webContents.isDestroyed()) return
    // Only the current trusted view's URL may be opened, never a renderer payload.
    const url = new URL(tab.view.webContents.getURL())
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) {
      throw new Error('Only HTTP(S) pages without embedded credentials can open in the system browser')
    }
    if (windowInfo.privateMode) {
      const result = await dialog.showMessageBox(windowInfo.window, {
        type: 'question',
        message: t('browser.external_private_title'),
        detail: t('browser.external_private_description'),
        buttons: [t('browser.external_cancel'), t('browser.external_open')],
        defaultId: 0,
        cancelId: 0
      })
      if (result.response !== 1) return
    }
    await shell.openExternal(url.href)
    tab.externalBrowserOpened = true
    const controlTab = windowInfo.handoff?.tabId
      ? windowInfo.tabs.get(windowInfo.handoff.tabId)
      : [...windowInfo.tabs.values()].find((tab) => tab.manualControl)
    if (controlTab) controlTab.externalBrowserOpened = true
    this.sendHandoffUpdate(windowInfo)
  }

  private createTabBarView(windowInfo: WindowInfo): BrowserView {
    const tabBarView = new BrowserView({
      webPreferences: {
        contextIsolation: false,
        sandbox: false,
        nodeIntegration: false
      }
    })

    windowInfo.window.addBrowserView(tabBarView)
    const { width } = this.getLiveViewport(windowInfo)
    tabBarView.setBounds({ x: 0, y: 0, width, height: TAB_BAR_HEIGHT })
    void tabBarView.webContents.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(TAB_BAR_HTML)}`)

    tabBarView.webContents.on('did-finish-load', () => {
      const labels = {
        handoff_title: t('browser.handoff_title'),
        handoff_default: t('browser.handoff_default'),
        handoff_continue: t('browser.handoff_continue'),
        network_hint: t('browser.network_hint'),
        external_open: t('browser.external_open'),
        external_hint: t('browser.external_hint')
      }
      void tabBarView.webContents
        .executeJavaScript(`window.setBrowserLabels(${JSON.stringify(labels)})`)
        .catch((error) => {
          logger.debug('Browser labels update failed', { error })
        })
      // Initialize platform for proper styling
      const platform = isMac ? 'mac' : process.platform === 'win32' ? 'win' : 'linux'
      tabBarView.webContents.executeJavaScript(`window.initPlatform('${platform}')`).catch((error) => {
        logger.debug('Platform init failed', { error, windowKey: windowInfo.windowKey })
      })
      // Initialize theme
      const isDark = nativeTheme.shouldUseDarkColors
      tabBarView.webContents.executeJavaScript(`window.setTheme(${isDark})`).catch((error) => {
        logger.debug('Theme init failed', { error, windowKey: windowInfo.windowKey })
      })
      this.setupTabBarMessageHandler(windowInfo)
      this.sendTabBarUpdate(windowInfo)
      this.sendHandoffUpdate(windowInfo)
      this.updateViewBounds(windowInfo)
    })

    return tabBarView
  }

  private createBrowserWindow(windowKey: string, privateMode: boolean, showWindow: boolean): BrowserWindow {
    const partition = this.getPartition(privateMode)
    if (privateMode) this.privateStorageUsed = true

    const viewport = showWindow ? DEFAULT_BROWSER_VIEWPORT : this.dockedViewport
    const win = new BrowserWindow({
      show: showWindow,
      width: viewport.width,
      height: viewport.height + TAB_BAR_HEIGHT,
      useContentSize: true,
      ...(isMac
        ? {
            titleBarStyle: 'hidden',
            titleBarOverlay: nativeTheme.shouldUseDarkColors ? titleBarOverlayDark : titleBarOverlayLight,
            trafficLightPosition: { x: 13, y: 13 }
          }
        : {
            frame: false // Frameless window for Windows and Linux
          }),
      webPreferences: {
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        devTools: true,
        partition
      }
    })

    win.on('closed', () => {
      const windowInfo = this.windows.get(windowKey)
      // A reset can open a replacement before the old native close event runs.
      // Never let that stale callback dispose the replacement's tabs/storage.
      if (windowInfo?.window !== win) return
      if (windowInfo) {
        this.resolveHandoff(windowInfo, 'closed')
        const tabIds = Array.from(windowInfo.tabs.keys())
        const closingTabs = Promise.all(tabIds.map((tabId) => this.closeTabInternal(windowInfo, tabId)))
        if (privateMode) void this.clearPrivateBrowserStorage(closingTabs)
        this.windows.delete(windowKey)
        this.emitLive(privateMode)
      }
    })

    return win
  }

  private async getOrCreateWindow(privateMode: boolean, showWindow = false): Promise<WindowInfo> {
    await this.ensureAppReady()
    if (privateMode && this.privateStorageClearPromise) {
      await this.privateStorageClearPromise
      await this.ensureAppReady()
    }
    await this.sweepIdle()

    const windowKey = this.getWindowKey(privateMode)

    const existingWindow = this.windows.get(windowKey)
    if (existingWindow) {
      if (showWindow && (!this.liveHostAvailable || existingWindow.poppedOut))
        this.setWindowPoppedOut(privateMode, true)
      this.touchWindow(windowKey)
      return existingWindow
    }

    const pendingCreation = this.windowCreation.get(windowKey)
    if (pendingCreation) {
      const createdWindow = await pendingCreation
      if (showWindow && (!this.liveHostAvailable || createdWindow.poppedOut)) this.setWindowPoppedOut(privateMode, true)
      this.touchWindow(windowKey)
      return createdWindow
    }

    const creation = (async () => {
      await this.evictIfNeeded(windowKey)
      await this.prepareBrowserNetwork(privateMode)
      await this.ensureAppReady()
      const poppedOut = showWindow && !this.liveHostAvailable
      const window = this.createBrowserWindow(windowKey, privateMode, poppedOut)
      const windowInfo: WindowInfo = {
        windowKey,
        privateMode,
        window,
        tabs: new Map(),
        activeTabId: null,
        lastActive: Date.now(),
        tabBarView: undefined,
        poppedOut,
        presentation: poppedOut ? 'popped-out' : 'hidden'
      }
      this.windows.set(windowKey, windowInfo)
      const tabBarView = this.createTabBarView(windowInfo)
      windowInfo.tabBarView = tabBarView
      this.syncWindowPresentation(windowInfo)

      // Register resize listener once per window (not per tab).
      windowInfo.window.on('resize', () => {
        const info = this.windows.get(windowKey)
        if (info === windowInfo && info.poppedOut) {
          this.updateViewBounds(info)
          this.emitLive(privateMode)
        }
      })

      logger.info('Created new window', { windowKey, privateMode })
      return windowInfo
    })()

    this.windowCreation.set(windowKey, creation)
    try {
      const createdWindow = await creation
      this.touchWindow(windowKey)
      return createdWindow
    } finally {
      if (this.windowCreation.get(windowKey) === creation) this.windowCreation.delete(windowKey)
    }
  }

  private updateViewBounds(windowInfo: WindowInfo) {
    if (windowInfo.window.isDestroyed()) return

    const { width, height } = this.getLiveViewport(windowInfo)

    const handoffHeight = this.getHandoffBarHeight(windowInfo)
    const tabBarHeight = TAB_BAR_HEIGHT + handoffHeight

    // Update tab bar bounds
    if (windowInfo.tabBarView && !windowInfo.tabBarView.webContents.isDestroyed()) {
      windowInfo.tabBarView.setBounds({ x: 0, y: 0, width, height: tabBarHeight })
    }

    // Update active tab view bounds
    if (windowInfo.activeTabId) {
      const activeTab = windowInfo.tabs.get(windowInfo.activeTabId)
      if (activeTab && !activeTab.view.webContents.isDestroyed()) {
        activeTab.view.setBounds({
          x: 0,
          y: tabBarHeight,
          width,
          height
        })
      }
    }
  }

  private getLiveViewport(info: WindowInfo): BrowserLiveViewport {
    if (!info.poppedOut) return { ...this.dockedViewport }
    const [width, height] = info.window.getContentSize()
    return { width, height: Math.max(1, height - TAB_BAR_HEIGHT - this.getHandoffBarHeight(info)) }
  }

  private getHandoffBarHeight(info: WindowInfo): number {
    if (!info.poppedOut) return 0
    return info.handoff || [...info.tabs.values()].some((tab) => tab.userAction || tab.manualControl)
      ? HANDOFF_BAR_HEIGHT
      : 0
  }

  /**
   * Creates a new tab in the window
   * @param privateMode - If true, uses private browsing mode (default: false)
   * @param showWindow - If true, shows the browser window (default: false)
   * @returns Tab ID and view
   */
  public async createTab(privateMode = false, showWindow = false): Promise<{ tabId: string; view: BrowserView }> {
    const windowInfo = await this.getOrCreateWindow(privateMode, showWindow)
    if (this.disposed) throw new Error('Browser controller is closed')
    const tabId = randomUUID()
    const partition = this.getPartition(privateMode)

    const view = new BrowserView({
      webPreferences: {
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        devTools: true,
        backgroundThrottling: false,
        partition
      }
    })

    // Preserve Chromium's real platform, version and client hints. A fixed
    // macOS/old-Chrome override disagreed with the actual Windows runtime.
    if (view.webContents.session) this.downloadManager.attachSession(view.webContents.session)

    const windowKey = windowInfo.windowKey
    view.webContents.on('will-frame-navigate', (event) => {
      if (!allowBrowserNavigation(event.url, event.isMainFrame)) event.preventDefault()
    })
    view.webContents.on('will-redirect', (event) => {
      if (!allowBrowserNavigation(event.url, event.isMainFrame)) event.preventDefault()
    })
    view.webContents.on('did-start-loading', () => logger.info(`did-start-loading`, { windowKey, tabId }))
    view.webContents.on('dom-ready', () => {
      logger.info(`dom-ready`, { windowKey, tabId })
      this.scheduleUserActionDetection(windowInfo, tabInfo)
    })
    view.webContents.on('did-finish-load', () => {
      logger.info(`did-finish-load`, { windowKey, tabId })
      this.scheduleUserActionDetection(windowInfo, tabInfo)
    })
    view.webContents.on('did-fail-load', (_e, code, desc) => logger.warn('Navigation failed', { code, desc }))

    view.webContents.on('destroyed', () => {
      const underUserControl = this.hasUserControl(windowInfo)
      this.clearUserActionForNavigation(tabInfo)
      windowInfo.tabs.delete(tabId)
      if (windowInfo.activeTabId === tabId) {
        windowInfo.activeTabId = windowInfo.tabs.keys().next().value ?? null
        if (windowInfo.activeTabId) {
          const newActiveTab = windowInfo.tabs.get(windowInfo.activeTabId)
          if (newActiveTab && !windowInfo.window.isDestroyed()) {
            if (underUserControl && !newActiveTab.manualControl) this.pauseForUser(newActiveTab)
            windowInfo.window.addBrowserView(newActiveTab.view)
            this.updateViewBounds(windowInfo)
          }
        }
      }
      this.sendTabBarUpdate(windowInfo)
    })

    view.webContents.on('page-title-updated', (_event, title) => {
      tabInfo.title = title
      this.scheduleUserActionDetection(windowInfo, tabInfo)
      this.sendTabBarUpdate(windowInfo)
    })

    view.webContents.on('did-navigate', (_event, url) => {
      tabInfo.url = url
      this.clearUserActionForNavigation(tabInfo, true)
      this.scheduleUserActionDetection(windowInfo, tabInfo)
      this.sendTabBarUpdate(windowInfo)
      this.emitLive(privateMode, undefined, tabId)
    })

    view.webContents.on('did-navigate-in-page', (_event, url) => {
      tabInfo.url = url
      this.clearUserActionForNavigation(tabInfo, true)
      this.scheduleUserActionDetection(windowInfo, tabInfo)
      this.sendTabBarUpdate(windowInfo)
    })

    // Handle new window requests (e.g., target="_blank" links) - open in new tab instead
    view.webContents.setWindowOpenHandler(({ url }) => {
      if (!allowBrowserNavigation(url)) return { action: 'deny' }
      tabInfo.pendingPopup = this.createTab(privateMode, true)
        .then(async ({ tabId: newTabId }) => {
          const newTab = windowInfo.tabs.get(newTabId)
          if (!newTab || newTab.view.webContents.isDestroyed()) return
          await this.switchTab(privateMode, newTabId)
          void newTab.view.webContents.loadURL(url).catch((error) => {
            logger.warn('Failed to navigate popup tab', { error, url })
          })
          return newTabId
        })
        .catch((error) => {
          logger.warn('Failed to open link in new tab', { error, url })
          return undefined
        })
      tabInfo.popupListeners?.forEach((listener) => listener())
      return { action: 'deny' }
    })

    const tabInfo: TabInfo = {
      id: tabId,
      view,
      url: '',
      title: '',
      lastActive: Date.now()
    }

    windowInfo.tabs.set(tabId, tabInfo)

    // Set as active tab and add to window
    if (!windowInfo.activeTabId || windowInfo.tabs.size === 1) {
      windowInfo.activeTabId = tabId
      if (this.hasUserControl(windowInfo)) this.pauseForUser(tabInfo)
      windowInfo.window.addBrowserView(view)
      this.updateViewBounds(windowInfo)
    }

    this.sendTabBarUpdate(windowInfo)
    logger.info('Created new tab', { windowKey, tabId, privateMode })
    return { tabId, view }
  }

  /**
   * Gets an existing tab or creates a new one
   * @param privateMode - Whether to use private browsing mode
   * @param tabId - Optional specific tab ID to use
   * @param newTab - If true, always create a new tab (useful for parallel requests)
   * @param showWindow - If true, shows the browser window (default: false)
   */
  private async getTab(
    privateMode: boolean,
    tabId?: string,
    newTab?: boolean,
    showWindow = false
  ): Promise<{ tabId: string; tab: TabInfo }> {
    this.assertAutomationAllowed(privateMode)
    let windowInfo: WindowInfo
    if (tabId && !newTab) {
      const existingWindow = this.windows.get(this.getWindowKey(privateMode))
      if (!existingWindow) {
        throw new Error(`Tab ${tabId} not found`)
      }
      windowInfo = existingWindow
    } else {
      windowInfo = await this.getOrCreateWindow(privateMode, showWindow)
    }
    this.assertAutomationAllowed(privateMode)

    // If newTab is requested, create a fresh tab
    if (newTab) {
      const { tabId: freshTabId } = await this.createTab(privateMode, showWindow)
      this.assertAutomationAllowed(privateMode)
      const tab = windowInfo.tabs.get(freshTabId)
      if (!tab) {
        throw new Error(`Tab ${freshTabId} was created but not found - it may have been closed`)
      }
      return { tabId: freshTabId, tab }
    }

    if (tabId) {
      const tab = windowInfo.tabs.get(tabId)
      if (tab && !this.tabClosures.has(tab) && !tab.view.webContents.isDestroyed()) {
        this.touchTab(windowInfo.windowKey, tabId)
        return { tabId, tab }
      }

      // An explicit tab ID is an instruction, not a hint. Falling back to
      // the active tab here can send clicks/scripts to an unrelated page.
      throw new Error(`Tab ${tabId} not found`)
    }

    // Use active tab or create new one
    if (windowInfo.activeTabId) {
      const activeTab = windowInfo.tabs.get(windowInfo.activeTabId)
      if (activeTab && !this.tabClosures.has(activeTab) && !activeTab.view.webContents.isDestroyed()) {
        this.touchTab(windowInfo.windowKey, windowInfo.activeTabId)
        return { tabId: windowInfo.activeTabId, tab: activeTab }
      }
    }

    // Create new tab
    const { tabId: newTabId } = await this.createTab(privateMode, showWindow)
    this.assertAutomationAllowed(privateMode)
    const tab = windowInfo.tabs.get(newTabId)
    if (!tab) {
      throw new Error(`Tab ${newTabId} was created but not found - it may have been closed`)
    }
    return { tabId: newTabId, tab }
  }

  /**
   * Opens a URL in a browser window and waits for navigation to complete.
   * @param url - The URL to navigate to
   * @param timeout - Navigation timeout in milliseconds (default: 10000)
   * @param privateMode - If true, uses private browsing mode (default: false)
   * @param newTab - If true, always creates a new tab (useful for parallel requests)
   * @param showWindow - If true, shows the browser window (default: false)
   * @returns Object containing the current URL, page title, and tab ID after navigation
   */
  public async open(url: string, timeout = 10000, privateMode = false, newTab = false, showWindow = false) {
    return this.operationLimiter.run(
      () =>
        this.withNavigationTab(privateMode, newTab, showWindow, (target, created) =>
          this.openInternal(url, timeout, privateMode, created, target)
        ),
      'browser navigation'
    )
  }

  /** Reserve through extraction, not only loadURL: another open must not replace
   * the page between navigation and reading its body. Sequential opens reuse it. */
  private async withNavigationTab<T>(
    privateMode: boolean,
    newTab: boolean,
    showWindow: boolean,
    operation: (target: { tabId: string; tab: TabInfo }, created: boolean) => Promise<T>
  ): Promise<T> {
    let target = await this.getTab(privateMode, undefined, newTab, showWindow)
    let created = newTab
    if (this.navigationTabs.has(target.tab)) {
      target = await this.getTab(privateMode, undefined, true, showWindow)
      created = true
    }
    this.navigationTabs.add(target.tab)
    try {
      this.assertAutomationAllowed(privateMode)
      return await operation(target, created)
    } finally {
      this.navigationTabs.delete(target.tab)
    }
  }

  private async openInternal(
    url: string,
    timeout: number,
    privateMode: boolean,
    newTab: boolean,
    target: { tabId: string; tab: TabInfo }
  ) {
    parsePublicWebUrl(url)
    const { tabId: actualTabId, tab } = target
    const view = tab.view
    const windowKey = this.getWindowKey(privateMode)

    logger.info('Loading URL', { url, windowKey, tabId: actualTabId, privateMode })
    const { webContents } = view
    this.touchTab(windowKey, actualTabId)

    let resolved = false
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined
    let onFinish: () => void
    let onDomReady: () => void
    let onFail: (_event: Electron.Event, code: number, desc: string, url: string, isMainFrame: boolean) => void
    let onDestroyed: () => void

    const cleanup = () => {
      if (timeoutHandle) clearTimeout(timeoutHandle)
      webContents.removeListener('did-finish-load', onFinish)
      webContents.removeListener('did-fail-load', onFail)
      webContents.removeListener('dom-ready', onDomReady)
      webContents.removeListener('destroyed', onDestroyed)
    }

    const loadPromise = new Promise<void>((resolve, reject) => {
      onFinish = () => {
        if (resolved) return
        resolved = true
        cleanup()
        resolve()
      }
      onDomReady = () => {
        if (resolved) return
        resolved = true
        cleanup()
        resolve()
      }
      onFail = (_event: Electron.Event, code: number, desc: string, _url: string, isMainFrame: boolean) => {
        if (resolved || isMainFrame === false) return
        resolved = true
        cleanup()
        reject(new Error(`Navigation failed (${code}): ${desc}`))
      }
      onDestroyed = () => {
        if (resolved) return
        resolved = true
        cleanup()
        reject(new Error('Browser tab closed during navigation'))
      }
      webContents.once('did-finish-load', onFinish)
      webContents.once('dom-ready', onDomReady)
      webContents.on('did-fail-load', onFail)
      webContents.once('destroyed', onDestroyed)
    })

    const navigationTimeout = new Error('Navigation timed out')
    const timeoutPromise = new Promise<void>((_, reject) => {
      timeoutHandle = setTimeout(() => reject(navigationTimeout), timeout)
    })

    try {
      await Promise.race([view.webContents.loadURL(url), loadPromise, timeoutPromise])
    } catch (error) {
      resolved = true
      cleanup()
      // A rejected load can be delivered while Chromium is starting a newer
      // navigation. Stopping it here re-enters that callback and also cancels
      // the replacement page. Only stop our own timed-out load, on a new turn.
      await nextBrowserTurn()
      if (error === navigationTimeout && !this.tabClosures.has(tab) && !webContents.isDestroyed()) webContents.stop()
      if (newTab) {
        await this.closeTab(privateMode, actualTabId).catch((closeError) => {
          logger.debug('Failed to clean up timed out browser tab', { closeError, tabId: actualTabId })
        })
      }
      throw error
    } finally {
      cleanup()
    }

    const currentUrl = webContents.getURL()
    const title = webContents.getTitle()

    // Update tab info
    tab.url = currentUrl
    tab.title = title

    await this.detectUserActionForTab(this.windows.get(windowKey), tab)
    return { currentUrl, title, tabId: actualTabId, userAction: this.getUserAction(privateMode, actualTabId) }
  }

  /**
   * Executes JavaScript code in the page context using Chrome DevTools Protocol.
   * @param code - JavaScript code to evaluate in the page
   * @param timeout - Execution timeout in milliseconds (default: 5000)
   * @param privateMode - If true, targets the private browsing window (default: false)
   * @param tabId - Optional specific tab ID to target; if omitted, uses the active tab
   * @returns The result value from the evaluated code, or null if no value returned
   */
  public async execute(code: string, timeout = 5000, privateMode = false, tabId?: string) {
    return this.operationLimiter.run(() => this.executeInternal(code, timeout, privateMode, tabId), 'browser script')
  }

  private async popupAfterClick(tab: TabInfo, previous: TabInfo['pendingPopup'], expectsPopup: boolean) {
    if (expectsPopup && tab.pendingPopup === previous && !tab.view.webContents.isDestroyed()) {
      const listeners = (tab.popupListeners ??= new Set())
      await new Promise<void>((resolve) => {
        const finish = () => {
          clearTimeout(timer)
          listeners.delete(finish)
          resolve()
        }
        const timer = setTimeout(finish, CLICK_POPUP_GRACE_MS).unref()
        listeners.add(finish)
      })
    }
    return tab.pendingPopup !== previous ? tab.pendingPopup : undefined
  }

  /** One trusted click, followed by a bounded observation. Never retry an action on verification failure. */
  public async click(
    snapshotId: string,
    ref: number,
    expectedText?: string,
    timeoutMs = 3000,
    privateMode = false,
    tabId?: string
  ) {
    return this.operationLimiter.run(async () => {
      const target = await this.getTab(privateMode, tabId)
      const point = (await this.executeInternal(
        clickTargetScript(snapshotId, ref, expectedText),
        5000,
        privateMode,
        target.tabId
      )) as { x: number; y: number; text: string; alreadySatisfied?: boolean; opensNewTab?: boolean }
      if (point?.alreadySatisfied) return { clicked: false, verified: true, text: point.text }
      if (!Number.isFinite(point?.x) || !Number.isFinite(point?.y)) throw new Error('Could not locate click target')
      this.assertAutomationAllowed(privateMode)
      const clickKey = `${privateMode}:${target.tabId}:${snapshotId}:${ref}`
      if (this.clickedTargets.has(clickKey)) {
        return {
          clicked: false,
          verified: false,
          reason: 'snapshot-ref-already-clicked',
          guidance: 'Inspect the current state and take a fresh snapshot before any new action.'
        }
      }
      // Reserve synchronously before sending input: concurrent duplicate calls
      // must not both act on the same stale observation.
      this.clickedTargets.add(clickKey)
      if (this.clickedTargets.size > 512) this.clickedTargets.delete(this.clickedTargets.values().next().value!)
      const dbg = target.tab.view.webContents.debugger
      const previousPopup = target.tab.pendingPopup
      const info = this.windows.get(this.getWindowKey(privateMode))
      try {
        const mouse = { x: point.x, y: point.y, button: 'left', clickCount: 1 }
        await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', ...mouse })
        await dbg.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', ...mouse })
        if (info) {
          const { width, height } = this.getLiveViewport(info)
          this.emitLive(privateMode, {
            tool: 'click',
            phase: 'click',
            tabId: target.tabId,
            point: { nx: Math.min(1, Math.max(0, point.x / width)), ny: Math.min(1, Math.max(0, point.y / height)) }
          })
        }
        const openedTabId = await this.popupAfterClick(target.tab, previousPopup, point.opensNewTab === true)
        const activeTabId = info?.activeTabId ?? target.tabId
        const verification = openedTabId
          ? { verified: false, reason: 'opened-new-tab' }
          : expectedText
            ? await this.executeInternal(
                clickVerificationScript(snapshotId, ref, expectedText, timeoutMs),
                timeoutMs + 1000,
                privateMode,
                target.tabId
              )
            : { verified: false, reason: 'no-expected-text-supplied' }
        this.scheduleUserActionDetection(this.windows.get(this.getWindowKey(privateMode)), target.tab)
        return {
          clicked: true,
          beforeText: point.text,
          ...verification,
          activeTabId,
          ...(openedTabId === activeTabId && { openedTabId })
        }
      } catch {
        return {
          clicked: null,
          verified: false,
          reason: 'click-or-verification-interrupted',
          guidance: 'Inspect the current page before any further action; the click may already have taken effect.'
        }
      }
    }, 'browser click')
  }

  private async executeInternal(code: string, timeout = 5000, privateMode = false, tabId?: string) {
    const { tabId: actualTabId, tab } = await this.getTab(privateMode, tabId)
    const windowKey = this.getWindowKey(privateMode)
    this.touchTab(windowKey, actualTabId)
    const dbg = tab.view.webContents.debugger

    await this.ensureDebuggerAttached(dbg, windowKey)
    this.assertAutomationAllowed(privateMode)
    this.emitLive(privateMode)

    let timeoutHandle: ReturnType<typeof setTimeout> | undefined
    const evalPromise = dbg.sendCommand('Runtime.evaluate', {
      expression: code,
      // Native DevTools REPL semantics support top-level await and repeated
      // let declarations across calls without wrapping or replaying actions.
      replMode: true,
      awaitPromise: true,
      returnByValue: true
    })

    try {
      const result = await Promise.race([
        evalPromise,
        new Promise((_, reject) => {
          timeoutHandle = setTimeout(() => reject(new Error('Execution timed out')), timeout)
        })
      ])

      const evalResult = result

      if (evalResult?.exceptionDetails) {
        const message = evalResult.exceptionDetails.exception?.description || 'Unknown script error'
        logger.warn('Runtime.evaluate raised exception', { message })
        throw new Error(message)
      }

      const value = evalResult?.result?.value ?? evalResult?.result?.description ?? null
      this.scheduleUserActionDetection(this.windows.get(windowKey), tab)
      return value
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle)
    }
  }

  public async waitForUser(
    message = '请完成登录、验证码或确认操作，完成后点击继续。',
    reason?: string,
    timeout = 15 * 60 * 1000,
    privateMode = false,
    tabId?: string
  ) {
    if (tabId) {
      const existingWindow = this.windows.get(this.getWindowKey(privateMode))
      const existingTab = existingWindow?.tabs.get(tabId)
      if (!existingTab || existingTab.view.webContents.isDestroyed()) {
        throw new Error(`Tab ${tabId} not found`)
      }
    }

    const windowInfo = await this.getOrCreateWindow(privateMode)
    const handoffId = randomUUID()

    const targetTab = this.getWindowAndTab(privateMode, tabId)?.tab
    if (tabId && (!targetTab || targetTab.view.webContents.isDestroyed())) {
      throw new Error(`Tab ${tabId} not found`)
    }
    const earlyContinuation = targetTab?.lastUserActionContinuation
    if (
      earlyContinuation &&
      Date.now() - earlyContinuation.continuedAt <= EARLY_USER_CONTINUATION_GRACE_MS &&
      (!reason || reason === earlyContinuation.reason)
    ) {
      targetTab.lastUserActionContinuation = undefined
      return {
        id: handoffId,
        status: 'continued' as const,
        ...this.activeTabDetails(windowInfo),
        ...this.externalBrowserResult(targetTab)
      }
    }

    if (windowInfo.handoff) {
      this.resolveHandoff(windowInfo, 'closed')
    }
    if (targetTab) {
      this.pauseForUser(targetTab)
      if (windowInfo.activeTabId !== targetTab.id) await this.switchTab(privateMode, targetTab.id)
    }
    const result = await new Promise<BrowserHandoffResult>((resolve, reject) => {
      const handoff: BrowserHandoffInfo = {
        id: handoffId,
        message,
        reason,
        tabId: tabId ?? windowInfo.activeTabId ?? undefined,
        createdAt: Date.now(),
        resolve
      }

      if (timeout > 0) {
        handoff.timeoutHandle = setTimeout(() => {
          if (windowInfo.handoff?.id === handoffId) {
            windowInfo.handoff = undefined
            if (![...windowInfo.tabs.values()].some((tab) => tab.userAction)) {
              for (const tab of windowInfo.tabs.values()) this.resumeTab(tab, false)
            }
            if (!this.hasUserControl(windowInfo)) this.clearLiveHandoffFallback(windowInfo)
            this.sendHandoffUpdate(windowInfo)
            this.updateViewBounds(windowInfo)
            reject(new Error('Timed out waiting for user to continue browser handoff'))
          }
        }, timeout)
      }

      windowInfo.handoff = handoff
      this.reportLiveTool(privateMode, 'wait_for_user', 'awaiting_user')
      this.showForUser(windowInfo)
      this.sendHandoffUpdate(windowInfo)
      this.updateViewBounds(windowInfo)
    })

    return { ...result, ...this.externalBrowserResult(targetTab) }
  }

  private externalBrowserResult(tab?: TabInfo) {
    if (!tab?.externalBrowserOpened) return {}
    tab.externalBrowserOpened = false
    return {
      externalBrowserOpened: true,
      guidance:
        'The user opened the system browser. Its cookies and verification state are not shared with the embedded browser. Do not claim verification succeeded or repeat a blocked challenge. If the embedded page remains blocked, ask the user to attach the downloaded file or provide an accessible source to continue the task.'
    }
  }

  public async reset(privateMode?: boolean, tabId?: string) {
    if (privateMode !== undefined && tabId) {
      const windowKey = this.getWindowKey(privateMode)
      const windowInfo = this.windows.get(windowKey)
      if (windowInfo?.tabs.has(tabId)) {
        const underUserControl = this.hasUserControl(windowInfo)
        await this.closeTabInternal(windowInfo, tabId)
        if (this.windows.get(windowKey) !== windowInfo) return
        windowInfo.tabs.delete(tabId)

        // If no tabs left, close the window
        if (windowInfo.tabs.size === 0) {
          this.closeBrowserWindow(windowInfo)
          this.windows.delete(windowKey)
          this.emitLive(privateMode)
          logger.info('Browser CDP window closed (last tab closed)', { windowKey, tabId })
          if (privateMode) {
            await this.clearPrivateBrowserStorage()
          }
          return
        }

        if (windowInfo.activeTabId === tabId) {
          windowInfo.activeTabId = windowInfo.tabs.keys().next().value ?? null
          if (windowInfo.activeTabId) {
            const newActiveTab = windowInfo.tabs.get(windowInfo.activeTabId)
            if (newActiveTab && !windowInfo.window.isDestroyed()) {
              if (underUserControl && !newActiveTab.manualControl) this.pauseForUser(newActiveTab)
              windowInfo.window.addBrowserView(newActiveTab.view)
              this.updateViewBounds(windowInfo)
            }
          }
        }
        this.sendTabBarUpdate(windowInfo)
      }
      logger.info('Browser CDP tab reset', { windowKey, tabId })
      if (privateMode && !windowInfo) {
        await this.clearPrivateBrowserStorage()
      }
      return
    }

    if (privateMode !== undefined) {
      const windowKey = this.getWindowKey(privateMode)
      this.windowCreation.delete(windowKey)
      const windowInfo = this.windows.get(windowKey)
      if (windowInfo) {
        const tabIds = Array.from(windowInfo.tabs.keys())
        for (const tid of tabIds) {
          await this.closeTabInternal(windowInfo, tid)
        }
        this.closeBrowserWindow(windowInfo)
      }
      this.windows.delete(windowKey)
      this.emitLive(privateMode)
      if (privateMode) {
        await this.clearPrivateBrowserStorage()
      }
      logger.info('Browser CDP window reset', { windowKey, privateMode })
      return
    }

    this.windowCreation.clear()
    const allWindowInfos = Array.from(this.windows.values())
    for (const windowInfo of allWindowInfos) {
      const tabIds = Array.from(windowInfo.tabs.keys())
      for (const tid of tabIds) {
        await this.closeTabInternal(windowInfo, tid)
      }
      this.closeBrowserWindow(windowInfo)
    }
    this.windows.clear()
    this.emitLive()
    this.downloadManager.detachAll()
    await this.clearPrivateBrowserStorage()
    logger.info('Browser CDP context reset (all windows)')
  }

  /**
   * Explicitly clears browser storage for one mode. Resetting a window only
   * closes its views; it does not remove cookies from a persistent partition.
   */
  public async clearBrowserData(privateMode = false): Promise<void> {
    await this.ensureAppReady()
    await this.reset(privateMode)

    const fromPartition = session?.fromPartition
    if (typeof fromPartition !== 'function') {
      throw new Error('Electron browser session is unavailable')
    }
    const browserSession = fromPartition.call(session, this.getPartition(privateMode))
    await browserSession.clearStorageData()
    await browserSession.clearCache()
    logger.info('Browser storage cleared', { privateMode })
  }

  /**
   * Fetches a URL and returns content in the specified format.
   * @param url - The URL to fetch
   * @param format - Output format: 'html', 'txt', 'markdown', or 'json' (default: 'markdown')
   * @param timeout - Navigation timeout in milliseconds (default: 10000)
   * @param privateMode - If true, uses private browsing mode (default: false)
   * @param newTab - If true, always creates a new tab (useful for parallel requests)
   * @param showWindow - If true, shows the browser window (default: false)
   * @returns Object with tabId and content in the requested format. For 'json', content is parsed object or { data: rawContent } if parsing fails
   */
  public async fetch(
    url: string,
    format: 'html' | 'txt' | 'markdown' | 'json' = 'markdown',
    timeout = 10000,
    privateMode = false,
    newTab = false,
    showWindow = false,
    selector?: string
  ): Promise<{ tabId: string; content: string | object }> {
    return this.operationLimiter.run(
      () =>
        this.withNavigationTab(privateMode, newTab, showWindow, (target, created) =>
          this.fetchInternal(url, format, timeout, privateMode, created, showWindow, selector, target)
        ),
      'browser content fetch'
    )
  }

  private async fetchInternal(
    url: string,
    format: 'html' | 'txt' | 'markdown' | 'json' = 'markdown',
    timeout = 10000,
    privateMode = false,
    newTab = false,
    showWindow = false,
    selector: string | undefined,
    target: { tabId: string; tab: TabInfo }
  ): Promise<{ tabId: string; content: string | object }> {
    let tabId: string | undefined

    let timeoutHandle: ReturnType<typeof setTimeout> | undefined

    try {
      const opened = await this.openInternal(url, timeout, privateMode, newTab, target)
      tabId = opened.tabId
      if (opened.userAction) {
        return { tabId, content: JSON.stringify({ userAction: opened.userAction, guidance: 'Call wait_for_user.' }) }
      }

      const { tab } = await this.getTab(privateMode, tabId, false, showWindow)
      const dbg = tab.view.webContents.debugger
      const windowKey = this.getWindowKey(privateMode)

      await this.ensureDebuggerAttached(dbg, windowKey)
      this.assertAutomationAllowed(privateMode)
      this.emitLive(privateMode)

      let expression: string
      const root = selector
        ? `(document.querySelector(${JSON.stringify(selector)}) || document.body)`
        : format === 'json' || format === 'txt'
          ? 'document.body'
          : 'document.documentElement'

      if (format === 'json' || format === 'txt') {
        expression = `${root}.innerText`
      } else {
        expression = `${root}.outerHTML`
      }

      let result = (await Promise.race([
        dbg.sendCommand('Runtime.evaluate', {
          expression,
          returnByValue: true
        }),
        new Promise<never>((_, reject) => {
          timeoutHandle = setTimeout(() => reject(new Error('Fetch content timed out')), timeout)
        })
      ])) as { result?: { value?: string } }

      let rawContent = result?.result?.value ?? ''
      if (!rawContent.trim()) {
        // DOM ready can precede a site's first article render. Wait once for a
        // mutation on this same page; do not navigate or retry the source.
        result = await dbg.sendCommand('Runtime.evaluate', {
          expression: `new Promise((resolve) => {
            const read = () => ${expression} || '';
            let timer;
            const finish = () => { observer.disconnect(); clearTimeout(timer); resolve(read()); };
            const observer = new MutationObserver(() => { if (read().trim()) finish(); });
            observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
            timer = setTimeout(finish, 3000);
            if (read().trim()) finish();
          })`,
          awaitPromise: true,
          returnByValue: true
        })
        rawContent = result?.result?.value ?? ''
      }

      let content: string | object
      if (format === 'markdown') {
        content = this.turndownService.turndown(rawContent)
      } else if (format === 'json') {
        try {
          content = JSON.parse(rawContent)
        } catch (parseError) {
          logger.warn('JSON parse failed, returning raw content', {
            url,
            contentLength: rawContent.length,
            error: parseError
          })
          content = { data: rawContent }
        }
      } else {
        content = rawContent
      }

      // A late challenge can appear after the initial navigation probe. Its
      // text is an access state, never evidence that the article was retrieved.
      await this.detectUserActionForTab(
        this.windows.get(windowKey),
        tab,
        typeof content === 'string' ? content : rawContent
      )
      const userAction = this.getUserAction(privateMode, tabId)
      if (userAction) {
        return { tabId, content: JSON.stringify({ userAction, guidance: 'Call wait_for_user.' }) }
      }
      if (!rawContent.trim() || (typeof content === 'string' && !content.trim())) {
        throw new Error(
          'Page opened but returned no readable content. Use another source or inspect the page; do not treat it as a retrieved article.'
        )
      }

      return { tabId, content }
    } catch (error) {
      if (newTab && tabId) {
        await this.closeTab(privateMode, tabId).catch((closeError) => {
          logger.debug('Failed to clean up failed browser fetch tab', { closeError, tabId })
        })
      }
      throw error
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle)
    }
  }

  /**
   * Takes a screenshot of the current page using CDP Page.captureScreenshot.
   * @param options - Screenshot options
   * @param privateMode - If true, targets private window (default: false)
   * @param tabId - Optional specific tab ID to target
   * @returns Base64-encoded image data
   */
  public async screenshot(
    options: { fullPage?: boolean; format?: 'png' | 'jpeg'; quality?: number } = {},
    privateMode = false,
    tabId?: string
  ): Promise<string> {
    return this.operationLimiter.run(() => this.screenshotInternal(options, privateMode, tabId), 'browser screenshot')
  }

  private async screenshotInternal(
    options: { fullPage?: boolean; format?: 'png' | 'jpeg'; quality?: number } = {},
    privateMode = false,
    tabId?: string
  ): Promise<string> {
    const { tabId: actualTabId, tab } = await this.getTab(privateMode, tabId)
    const windowKey = this.getWindowKey(privateMode)
    this.touchTab(windowKey, actualTabId)
    const dbg = tab.view.webContents.debugger

    await this.ensureDebuggerAttached(dbg, windowKey)
    this.assertAutomationAllowed(privateMode)
    this.emitLive(privateMode)

    const format = options.format ?? 'png'
    const params: Record<string, unknown> = {
      format,
      captureBeyondViewport: options.fullPage ?? false
    }
    if (format === 'jpeg' && options.quality !== undefined) {
      params.quality = options.quality
    }

    const result = (await dbg.sendCommand('Page.captureScreenshot', params)) as { data: string }
    return result.data
  }

  /**
   * Lists all tabs in a window
   * @param privateMode - If true, lists tabs from private window (default: false)
   */
  public async listTabs(privateMode = false): Promise<Array<{ tabId: string; url: string; title: string }>> {
    const windowKey = this.getWindowKey(privateMode)
    const windowInfo = this.windows.get(windowKey)
    if (!windowInfo) return []

    return Array.from(windowInfo.tabs.values()).map((tab) => ({
      tabId: tab.id,
      url: tab.url,
      title: tab.title
    }))
  }

  /**
   * Closes a specific tab
   * @param privateMode - If true, closes tab from private window (default: false)
   * @param tabId - Tab identifier to close
   */
  public async closeTab(privateMode: boolean, tabId: string) {
    await this.reset(privateMode, tabId)
  }

  /**
   * Switches the active tab
   * @param privateMode - If true, switches tab in private window (default: false)
   * @param tabId - Tab identifier to switch to
   */
  public async switchTab(privateMode: boolean, tabId: string) {
    const windowKey = this.getWindowKey(privateMode)
    const windowInfo = this.windows.get(windowKey)
    if (!windowInfo) throw new Error(`Window not found for ${privateMode ? 'private' : 'normal'} mode`)

    const tab = windowInfo.tabs.get(tabId)
    if (!tab) throw new Error(`Tab ${tabId} not found`)
    if (this.hasUserControl(windowInfo) && !tab.manualControl) this.pauseForUser(tab)

    // Remove previous active tab view (but NOT the tabBarView)
    if (windowInfo.activeTabId && windowInfo.activeTabId !== tabId) {
      const prevTab = windowInfo.tabs.get(windowInfo.activeTabId)
      if (prevTab && !windowInfo.window.isDestroyed()) {
        windowInfo.window.removeBrowserView(prevTab.view)
      }
    }

    windowInfo.activeTabId = tabId

    // Add the new active tab view
    if (!windowInfo.window.isDestroyed()) {
      windowInfo.window.addBrowserView(tab.view)
      this.updateViewBounds(windowInfo)
    }

    this.touchTab(windowKey, tabId)
    this.sendTabBarUpdate(windowInfo)
    logger.info('Switched active tab', { windowKey, tabId, privateMode })
  }
}
