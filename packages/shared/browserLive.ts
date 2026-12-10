export type BrowserLiveMode = 'idle' | 'automating' | 'handoff' | 'manual' | 'popped-out'
export type BrowserLiveViewport = { width: number; height: number }
export type BrowserLivePoint = { nx: number; ny: number }
export type BrowserLiveNavigation = 'back' | 'forward' | 'reload'

export type BrowserLiveTabSummary = {
  id: string
  title: string
  url: string
  privateMode: boolean
  canGoBack: boolean
  canGoForward: boolean
}

export type BrowserLiveHandoff = {
  tabId: string | null
  reason: string
  since: number
}

export type BrowserLiveStep = {
  id: string
  tool: string
  phase: 'started' | 'completed' | 'failed' | 'awaiting_user' | 'click'
  at: number
  tabId?: string
  point?: BrowserLivePoint
}

export type BrowserLiveState = {
  sessionId: string
  mode: BrowserLiveMode
  tabs: BrowserLiveTabSummary[]
  activeTabId: string | null
  viewport: BrowserLiveViewport
  viewportVersion: number
  handoff: BrowserLiveHandoff | null
  steps: BrowserLiveStep[]
}

export type BrowserLiveFrame = {
  sessionId: string
  tabId: string
  at: number
  viewport: BrowserLiveViewport
  viewportVersion: number
  jpeg: Uint8Array
}

export type BrowserLiveScrollAxis = 'x' | 'y'
export type BrowserLiveScrollRequest = Pick<BrowserLiveFrame, 'tabId' | 'viewportVersion'> & {
  point?: BrowserLivePoint
  targetId?: string
  position?: { axis: BrowserLiveScrollAxis; fraction: number }
}
export type BrowserLiveScrollValue = { offset: number; range: number; clientSize: number }
export type BrowserLiveScrollRegion = {
  id: string
  bounds?: { left: number; top: number; right: number; bottom: number }
} & Partial<Record<BrowserLiveScrollAxis, BrowserLiveScrollValue>>
export type BrowserLivePageScroll = BrowserLiveScrollRegion[]

export type BrowserLiveModifier = 'shift' | 'control' | 'alt' | 'meta'
type BrowserLivePosition = BrowserLivePoint & { viewport: BrowserLiveViewport; viewportVersion: number }
export type BrowserLiveInput = { tabId: string; modifiers?: BrowserLiveModifier[] } & (
  | ({
      type: 'mouseDown' | 'mouseUp' | 'mouseMove'
      button?: 'left' | 'middle' | 'right'
      clickCount?: number
    } & BrowserLivePosition)
  | ({ type: 'mouseWheel'; deltaX: number; deltaY: number } & BrowserLivePosition)
  | { type: 'keyDown' | 'keyUp' | 'char'; keyCode: string }
  | { type: 'insertText'; text: string }
)
