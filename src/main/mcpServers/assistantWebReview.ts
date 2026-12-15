import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'

export async function reviewOfflinePage(
  file: string,
  save: (label: string, data: Buffer) => Promise<void>,
  signal?: AbortSignal
) {
  signal?.throwIfAborted()
  const source = await fs.readFile(file, { encoding: 'utf8', signal })
  if (Buffer.byteLength(source) > 16 * 1024 * 1024) throw new Error('Offline review limited to 16 MiB')
  const { BrowserWindow, session } = await import('electron')
  const sandbox = session.fromPartition('zen-verify-' + randomUUID(), { cache: false })
  const origin = 'https://preview.invalid/'
  const errors = new Set<string>()
  const report = (value: string) => {
    if (errors.size < 15) errors.add(value.slice(0, 240))
  }
  if (/(?:\b(?:href|src|poster|action)\s*=\s*["']?\s*|url\(\s*["']?)(?:https?:)?\/\//i.test(source))
    report('External link declared')
  sandbox.setPermissionCheckHandler(() => false)
  sandbox.setPermissionRequestHandler((_wc, _permission, reply) => reply(false))
  sandbox.on('will-download', (event) => event.preventDefault())
  sandbox.webRequest.onBeforeRequest((request, reply) => {
    const allowed = request.url === origin || /^(data|blob):/.test(request.url)
    if (!allowed && !request.url.endsWith('/favicon.ico')) report('Blocked dependency: ' + request.resourceType)
    reply({ cancel: !allowed })
  })
  sandbox.protocol.handle('https', (request) =>
    request.url !== origin
      ? new Response(null, { status: 404 })
      : new Response(source, {
          headers: {
            'Content-Type': (/\.svg$/i.test(file) ? 'image/svg+xml' : 'text/html') + '; charset=utf-8',
            'Content-Security-Policy':
              "default-src 'none'; script-src 'unsafe-inline' blob:; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; base-uri 'none'; form-action 'none'; sandbox allow-scripts",
            'X-DNS-Prefetch-Control': 'off'
          }
        })
  )
  const win = new BrowserWindow({
    show: false,
    width: 1440,
    height: 960,
    useContentSize: true,
    webPreferences: {
      offscreen: true,
      session: sandbox,
      nodeIntegration: false,
      sandbox: true,
      contextIsolation: true,
      webSecurity: true,
      backgroundThrottling: false,
      disableDialogs: true
    }
  })
  const wc = win.webContents
  wc.setWindowOpenHandler(() => ({ action: 'deny' }))
  wc.on('will-navigate', (event) => event.preventDefault())
  wc.on('console-message', (details) => {
    if (details.level === 'error') report(details.message)
  })
  const timeout = AbortSignal.timeout(12000)
  const stop = signal ? AbortSignal.any([signal, timeout]) : timeout
  const destroy = () => {
    if (!win.isDestroyed()) win.destroy()
  }
  let rejectStop: (reason: unknown) => void
  const interrupted = new Promise<never>((_, reject) => {
    rejectStop = reject
  })
  const onStop = () => {
    rejectStop(stop.reason)
    destroy()
  }
  stop.addEventListener('abort', onStop, { once: true })
  try {
    stop.throwIfAborted()
    await Promise.race([wc.loadURL(origin), interrupted])
    await delay(450, undefined, { signal: stop })
    const capture = async () => {
      const image = await Promise.race([wc.capturePage(undefined, { stayHidden: true }), interrupted])
      if (image.isEmpty()) throw new Error('No preview surface')
      return image.toPNG()
    }
    const first = await capture()
    await save('default', first)
    let changed = false
    const drag = /pointerdown|mousedown|orbitcontrols|trackballcontrols|ondrag|<canvas\b/i.test(source)
    if (drag) {
      const position = await Promise.race([
        wc.executeJavaScript(
          "(()=>{const r=document.querySelector('canvas,svg')?.getBoundingClientRect();return r?[r.left+r.width/2,r.top+r.height/2]:[720,480]})()"
        ),
        interrupted
      ])
      const [x, y] = [0, 1].map((i) => (Number.isFinite(position?.[i]) ? Math.round(position[i]) : 0))
      wc.sendInputEvent({ type: 'mouseMove', x, y })
      wc.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 })
      for (let step = 1; step <= 12; step++) {
        wc.sendInputEvent({
          type: 'mouseMove',
          x: x + step * 12,
          y: y + step * 2,
          button: 'left',
          modifiers: ['leftbuttondown']
        })
        await delay(18, undefined, { signal: stop })
      }
      wc.sendInputEvent({ type: 'mouseUp', x: x + 144, y: y + 24, button: 'left', clickCount: 1 })
      await delay(250, undefined, { signal: stop })
      const second = await capture()
      changed = !second.equals(first)
      await save('after-drag', second)
    }
    const staticVerified = errors.size === 0
    const interactionVerified = staticVerified && drag && changed
    return {
      verified: staticVerified && (!drag || interactionVerified),
      static_render_verified: staticVerified,
      interaction_verified: interactionVerified,
      drag_attempted: drag,
      frame_changed: changed,
      errors: [...errors],
      warnings:
        staticVerified && drag && !changed
          ? ['Static rendering passed; rotation unverified (no visual change after drag)']
          : []
    }
  } finally {
    stop.removeEventListener('abort', onStop)
    destroy()
    sandbox.protocol.unhandle('https')
    sandbox.webRequest.onBeforeRequest((_request, reply) => reply({ cancel: true }))
    sandbox.removeAllListeners('will-download')
  }
}
