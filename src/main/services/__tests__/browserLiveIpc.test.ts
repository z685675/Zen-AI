import { IpcChannel } from '@shared/IpcChannel'
import type { IpcMainInvokeEvent } from 'electron'
import { beforeEach, expect, it, vi } from 'vitest'

import { registerBrowserLiveIpc } from '../browserLiveIpc'

const { handle, sendInput, navigate, setPoppedOut, setViewport, closeTab, pageScroll } = vi.hoisted(() => ({
  handle: vi.fn(),
  sendInput: vi.fn(),
  navigate: vi.fn(),
  setPoppedOut: vi.fn(),
  setViewport: vi.fn(() => true),
  closeTab: vi.fn(() => true),
  pageScroll: vi.fn()
}))
vi.mock('electron', () => ({ ipcMain: { handle } }))
vi.mock('../BrowserLiveService', () => ({
  browserLiveService: { sendInput, navigate, setPoppedOut, setViewport, closeTab, pageScroll }
}))

const trusted = {} as IpcMainInvokeEvent
type Handler = (sender: IpcMainInvokeEvent, ...args: unknown[]) => unknown
let handlers: Map<IpcChannel, Handler>

beforeEach(() => {
  vi.clearAllMocks()
  registerBrowserLiveIpc((sender) => sender === trusted)
  handlers = new Map(handle.mock.calls as [IpcChannel, Handler][])
})

it('registers and authenticates every browser live IPC operation', () => {
  expect(handlers.size).toBe(13)
  for (const invoke of handlers.values())
    expect(() => invoke({} as IpcMainInvokeEvent)).toThrow('Invalid browser live sender')
  expect(sendInput).not.toHaveBeenCalled()
  expect(navigate).not.toHaveBeenCalled()
  expect(setPoppedOut).not.toHaveBeenCalled()
  expect(setViewport).not.toHaveBeenCalled()
  expect(closeTab).not.toHaveBeenCalled()
  expect(pageScroll).not.toHaveBeenCalled()
})

it('restricts page scroll IPC to an axis and a normalized position on the current tab version', () => {
  const invoke = handlers.get(IpcChannel.BrowserLive_PageScroll)!
  const target = { tabId: 'tab-a', viewportVersion: 2, targetId: 'known-region' }
  for (const request of [
    { tabId: 'tab-a' },
    { tabId: 'tab-a', viewportVersion: 2, position: { axis: 'x', fraction: 0.5 } },
    { ...target, targetId: '../unknown', position: { axis: 'y', fraction: 1 } },
    { ...target, point: { nx: 1.1, ny: 0.5 } },
    { ...target, position: { axis: 'y', fraction: -1 } },
    { ...target, position: { axis: 'x', fraction: 1.1 } },
    { ...target, position: { axis: 'both', fraction: 1 } },
    { ...target, position: { axis: 'x', fraction: 1, click: true } },
    { ...target, input: 'mouseDown' }
  ]) {
    expect(() => invoke(trusted, 'safe-id', request)).toThrow('Invalid browser live arguments')
  }
  expect(pageScroll).not.toHaveBeenCalled()
  const scroll = { ...target, position: { axis: 'y', fraction: 0.7 } }
  invoke(trusted, 'safe-id', scroll)
  expect(pageScroll).toHaveBeenCalledExactlyOnceWith('safe-id', scroll)
})

it('only forwards a tab close with a valid session and tab ID', () => {
  const close = handlers.get(IpcChannel.BrowserLive_CloseTab)!
  expect(() => close(trusted, 'safe-id')).toThrow('Invalid browser live arguments')
  expect(() => close(trusted, 'safe-id', '../tab')).toThrow('Invalid browser live arguments')
  expect(closeTab).not.toHaveBeenCalled()
  expect(close(trusted, 'safe-id', 'tab-1')).toBe(true)
  expect(closeTab).toHaveBeenCalledExactlyOnceWith('safe-id', 'tab-1')
})

it('only forwards strictly valid docked viewports for valid sessions', () => {
  const set = handlers.get(IpcChannel.BrowserLive_SetViewport)!
  const min = { width: 320, height: 240 }
  const max = { width: 2560, height: 1600 }
  for (const args of [
    ['', min],
    ['../other', min],
    ['safe-id'],
    ['safe-id', { width: 320 }],
    ['safe-id', { ...min, width: 319 }],
    ['safe-id', { ...min, height: 239 }],
    ['safe-id', { ...min, width: 320.5 }],
    ['safe-id', { ...min, height: '240' }],
    ['safe-id', { ...min, scale: 2 }],
    ['safe-id', { ...max, width: 2561 }],
    ['safe-id', { ...max, height: 1601 }],
    ['safe-id', { ...max, height: Infinity }]
  ]) {
    expect(() => set(trusted, ...args)).toThrow('Invalid browser live arguments')
  }
  expect(setViewport).not.toHaveBeenCalled()
  expect(set(trusted, 'safe-id', min)).toBe(true)
  expect(set(trusted, 'safe-id', max)).toBe(true)
  expect(setViewport.mock.calls).toEqual([
    ['safe-id', min],
    ['safe-id', max]
  ])
})

it('validates discriminated inputs, session IDs and navigation before forwarding', () => {
  const send = handlers.get(IpcChannel.BrowserLive_SendInput)!
  const move = handlers.get(IpcChannel.BrowserLive_Navigate)!
  expect(() => send(trusted, '../other', { type: 'insertText', text: 'secret' })).toThrow(
    'Invalid browser live arguments'
  )
  expect(() =>
    send(trusted, 'safe-id', {
      type: 'mouseDown',
      tabId: 'tab-a',
      nx: Infinity,
      ny: 0.5,
      viewport: { width: 1280, height: 800 },
      viewportVersion: 1
    })
  ).toThrow('Invalid browser live arguments')
  expect(() => send(trusted, 'safe-id', { type: 'mouseDown', tabId: 'tab-a', nx: 0.5, ny: 0.5 })).toThrow(
    'Invalid browser live arguments'
  )
  expect(() =>
    send(trusted, 'safe-id', { type: 'mouseWheel', tabId: 'tab-a', nx: 0.5, ny: 0.5, deltaX: 0, deltaY: -120 })
  ).toThrow('Invalid browser live arguments')
  expect(() => send(trusted, 'safe-id', { type: 'insertText', text: 'secret' })).toThrow(
    'Invalid browser live arguments'
  )
  expect(() =>
    send(trusted, 'safe-id', { type: 'insertText', text: 'secret', tabId: 'tab-a', extra: 'other' })
  ).toThrow('Invalid browser live arguments')
  expect(() => send(trusted, 'safe-id', { type: 'insertText', text: 'secret', tabId: '../other' })).toThrow(
    'Invalid browser live arguments'
  )
  expect(() => move(trusted, 'safe-id', 'https://example.test')).toThrow('Invalid browser live arguments')
  expect(sendInput).not.toHaveBeenCalled()
  expect(navigate).not.toHaveBeenCalled()
  send(trusted, 'safe-id', { type: 'insertText', text: '中文', tabId: 'tab-a' })
  move(trusted, 'safe-id', 'back')
  expect(sendInput).toHaveBeenCalledExactlyOnceWith('safe-id', { type: 'insertText', text: '中文', tabId: 'tab-a' })
  expect(navigate).toHaveBeenCalledExactlyOnceWith('safe-id', 'back')
})

it('requires a positive integer viewport version on every position input', () => {
  const send = handlers.get(IpcChannel.BrowserLive_SendInput)!
  const position = { tabId: 'tab-a', nx: 0.5, ny: 0.5, viewport: { width: 1280, height: 800 } }
  for (const event of [
    { ...position, type: 'mouseDown' },
    { ...position, type: 'mouseUp', viewportVersion: 0 },
    { ...position, type: 'mouseMove', viewportVersion: 1.5 },
    { ...position, type: 'mouseWheel', deltaX: 0, deltaY: -100, viewportVersion: '2' }
  ]) {
    expect(() => send(trusted, 'safe-id', event)).toThrow('Invalid browser live arguments')
  }
  expect(sendInput).not.toHaveBeenCalled()
  const event = { ...position, type: 'mouseDown', viewportVersion: 2 }
  send(trusted, 'safe-id', event)
  expect(sendInput).toHaveBeenCalledExactlyOnceWith('safe-id', event)
})
