import { loggerService } from '@logger'
import type {
  BrowserLiveHandoff,
  BrowserLiveStep,
  BrowserLiveTabSummary,
  BrowserLiveViewport
} from '@shared/browserLive'
import type { BrowserView, BrowserWindow, WebContents } from 'electron'

type McpLogger = Pick<typeof loggerService, 'debug' | 'error' | 'info' | 'silly' | 'verbose' | 'warn'>

export const logger: McpLogger = loggerService.withContext('MCPBrowserCDP')

export interface TabInfo {
  id: string
  view: BrowserView
  url: string
  title: string
  lastActive: number
  userAction?: BrowserUserAction
  userActionFingerprint?: string
  dismissedUserActionFingerprint?: string
  lastUserActionContinuation?: {
    fingerprint: string
    reason: BrowserUserActionReason
    continuedAt: number
  }
  userActionDetectionTimer?: ReturnType<typeof setTimeout>
  manualControl?: boolean
  externalBrowserOpened?: boolean
  pendingPopup?: Promise<string | undefined>
  popupListeners?: Set<() => void>
}

export interface WindowInfo {
  windowKey: string
  privateMode: boolean
  window: BrowserWindow
  tabs: Map<string, TabInfo>
  activeTabId: string | null
  lastActive: number
  tabBarView?: BrowserView
  handoff?: BrowserHandoffInfo
  poppedOut?: boolean
  presentation: 'hidden' | 'docked-live' | 'popped-out'
  liveHandoffFallback?: ReturnType<typeof setTimeout>
}

export type BrowserLiveWindow = {
  privateMode: boolean
  tabs: BrowserLiveTabSummary[]
  tabId: string | null
  contents?: WebContents
  viewport: BrowserLiveViewport
  poppedOut: boolean
  manual: boolean
  handoff: BrowserLiveHandoff | null
}

export type BrowserLiveObservation = {
  privateMode?: boolean
  step?: Omit<BrowserLiveStep, 'id' | 'at'>
  navigatedTabId?: string
}

export type BrowserActiveTab = { activeTabId: string; currentUrl: string; title: string }

export type BrowserHandoffResult = { id: string; status: 'continued' | 'closed' } & Partial<BrowserActiveTab>

export interface BrowserHandoffInfo {
  id: string
  message: string
  reason?: string
  tabId?: string
  createdAt: number
  resolve: (value: BrowserHandoffResult) => void
  timeoutHandle?: ReturnType<typeof setTimeout>
}

export type BrowserUserActionReason =
  | 'login_required'
  | 'captcha'
  | 'verification'
  | 'two_factor'
  | 'authorization'
  | 'account_access'

export interface BrowserUserAction {
  reason: BrowserUserActionReason
  message: string
  url: string
  detectedAt: number
}
