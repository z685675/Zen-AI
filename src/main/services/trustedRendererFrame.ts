import path from 'node:path'
import { pathToFileURL } from 'node:url'

const rendererEntries = [
  'index.html',
  'miniWindow.html',
  'selectionToolbar.html',
  'selectionAction.html',
  'traceWindow.html'
]

export function trustedRendererFrame(event: Electron.IpcMainInvokeEvent, rendererRoot: string): boolean {
  if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame || event.sender.isDestroyed()) return false
  const actual = event.senderFrame.url.split(/[?#]/)[0]
  return rendererEntries.some((entry) => actual === pathToFileURL(path.join(rendererRoot, entry)).href)
}
