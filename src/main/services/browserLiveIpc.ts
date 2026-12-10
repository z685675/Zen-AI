import { MAX_BROWSER_VIEWPORT, MIN_BROWSER_VIEWPORT } from '@main/mcpServers/browser/constants'
import { IpcChannel } from '@shared/IpcChannel'
import { ipcMain, type IpcMainInvokeEvent } from 'electron'
import * as z from 'zod'

import { browserLiveService } from './BrowserLiveService'

const id = z.string().regex(/^[a-zA-Z0-9._:-]{1,128}$/)
const viewport = z
  .object({
    width: z.number().int().min(MIN_BROWSER_VIEWPORT.width).max(MAX_BROWSER_VIEWPORT.width),
    height: z.number().int().min(MIN_BROWSER_VIEWPORT.height).max(MAX_BROWSER_VIEWPORT.height)
  })
  .strict()
const navigation = z.enum(['back', 'forward', 'reload'])
const modifiers = z.enum(['shift', 'control', 'alt', 'meta']).array().max(4).optional()
const viewportVersion = z.number().int().positive()
const fraction = z.number().min(0).max(1)
const scrollRequest = z
  .object({
    tabId: id,
    viewportVersion,
    point: z.object({ nx: fraction, ny: fraction }).strict().optional(),
    targetId: id.optional(),
    position: z
      .object({ axis: z.enum(['x', 'y']), fraction })
      .strict()
      .optional()
  })
  .strict()
  .refine((request) => !request.position || Boolean(request.targetId))
const baseInput = { tabId: id, modifiers }
const coordinates = {
  nx: z.number().finite(),
  ny: z.number().finite(),
  viewport,
  viewportVersion,
  ...baseInput
}
const input = z.discriminatedUnion('type', [
  z
    .object({
      ...coordinates,
      type: z.enum(['mouseDown', 'mouseUp', 'mouseMove']),
      button: z.enum(['left', 'middle', 'right']).optional(),
      clickCount: z.number().int().min(0).max(3).optional()
    })
    .strict(),
  z
    .object({
      ...coordinates,
      type: z.literal('mouseWheel'),
      deltaX: z.number().finite().min(-8192).max(8192),
      deltaY: z.number().finite().min(-8192).max(8192)
    })
    .strict(),
  z
    .object({
      ...baseInput,
      type: z.enum(['keyDown', 'keyUp', 'char']),
      keyCode: z.string().min(1).max(32)
    })
    .strict(),
  z.object({ ...baseInput, type: z.literal('insertText'), text: z.string().max(65_536) }).strict()
])

export function registerBrowserLiveIpc(isMainFrame: (event: IpcMainInvokeEvent) => boolean) {
  function handle<T extends unknown[], Result>(channel: IpcChannel, schema: z.ZodType<T>, fn: (...args: T) => Result) {
    ipcMain.handle(channel, (event, ...args: unknown[]) => {
      if (!isMainFrame(event)) throw new Error('Invalid browser live sender')
      const parsed = schema.safeParse(args)
      // Validation failures must never echo typed text, keys or pasted credentials.
      if (!parsed.success) throw new Error('Invalid browser live arguments')
      return fn(...parsed.data)
    })
  }

  const session = z.tuple([id])
  handle(IpcChannel.BrowserLive_GetState, session, (sessionId) => browserLiveService.getState(sessionId))
  handle(IpcChannel.BrowserLive_Subscribe, session, (sessionId) => browserLiveService.subscribe(sessionId))
  handle(IpcChannel.BrowserLive_Unsubscribe, session, (sessionId) => browserLiveService.unsubscribe(sessionId))
  handle(IpcChannel.BrowserLive_SetViewport, z.tuple([id, viewport]), (sessionId, size) =>
    browserLiveService.setViewport(sessionId, size)
  )
  handle(IpcChannel.BrowserLive_PageScroll, z.tuple([id, scrollRequest]), (sessionId, request) =>
    browserLiveService.pageScroll(sessionId, request)
  )
  handle(IpcChannel.BrowserLive_SendInput, z.tuple([id, input]), (sessionId, event) =>
    browserLiveService.sendInput(sessionId, event)
  )
  handle(IpcChannel.BrowserLive_SwitchTab, z.tuple([id, id]), (sessionId, tabId) =>
    browserLiveService.switchTab(sessionId, tabId)
  )
  handle(IpcChannel.BrowserLive_CloseTab, z.tuple([id, id]), (sessionId, tabId) =>
    browserLiveService.closeTab(sessionId, tabId)
  )
  handle(IpcChannel.BrowserLive_Navigate, z.tuple([id, navigation]), (sessionId, action) =>
    browserLiveService.navigate(sessionId, action)
  )
  handle(IpcChannel.BrowserLive_TakeControl, session, (sessionId) => browserLiveService.takeControl(sessionId))
  handle(IpcChannel.BrowserLive_ContinueHandoff, session, (sessionId) => browserLiveService.continueHandoff(sessionId))
  handle(IpcChannel.BrowserLive_PopOutWindow, session, (sessionId) => browserLiveService.setPoppedOut(sessionId, true))
  handle(IpcChannel.BrowserLive_DockWindow, session, (sessionId) => browserLiveService.setPoppedOut(sessionId, false))
}
