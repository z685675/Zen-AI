import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'

const REVIEW_WORLD = 1001
const STEPS = 6
const STEP_MS = 16
const SETTLE_MS = 32
const CONTROL_MS = STEPS * STEP_MS + SETTLE_MS

// Run as a self-contained function in a separate JS world. Observe real input
// without installing handlers in the document's own JS realm or changing events.
function installDragProbe() {
  const target = document.querySelector('canvas') ?? document.querySelector('svg') ?? document.body
  const bounds = target.getBoundingClientRect()
  const x = Math.max(0, Math.floor(bounds.left))
  const y = Math.max(0, Math.floor(bounds.top))
  const width = Math.min(innerWidth, Math.ceil(bounds.right)) - x
  const height = Math.min(innerHeight, Math.ceil(bounds.bottom)) - y
  if (width < 16 || height < 16) return null
  let pointer: number | undefined
  let start = 0
  let moved = false
  let consumed = false
  const observe = (event: PointerEvent) => {
    if (!event.isTrusted) return
    if (event.type === 'pointerdown' && event.composedPath().includes(target)) {
      pointer = event.pointerId
      start = event.clientX
    }
    if (pointer !== event.pointerId) return
    if (event.type === 'gotpointercapture') consumed = true
    if (event.type === 'pointermove' && event.buttons & 1 && Math.abs(event.clientX - start) >= 4) moved = true
    if (event.type === 'pointerup') pointer = undefined
    // Read after dispatch so page listeners have had a chance to prevent default.
    setTimeout(() => {
      if (event.defaultPrevented) consumed = true
    }, 0)
  }
  for (const type of ['pointerdown', 'pointermove', 'gotpointercapture', 'pointerup'] as const)
    window.addEventListener(type, observe, true)
  Object.assign(globalThis, {
    readDrag: () => {
      const result = { moved, consumed }
      moved = consumed = false
      return result
    }
  })
  return { x, y, width, height }
}

function frameDistance(a: Buffer, b: Buffer) {
  if (!a.length || a.length !== b.length) throw new Error('Inconsistent preview surface')
  let sum = 0
  for (let i = 0; i < a.length; i++) sum += Math.abs(a[i] - b[i])
  return sum / a.length
}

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
      return image
    }
    const first = await capture()
    let afterDrag: Electron.NativeImage | undefined
    let changed = false
    let idleChanged = false
    let responded = false
    const interactive =
      /pointerdown|mousedown|orbitcontrols|trackballcontrols|ondrag|<canvas\b|createElement\(\s*['"]canvas['"]/i.test(
        source
      )
    const probe = <T>(code: string): Promise<T> =>
      Promise.race([wc.executeJavaScriptInIsolatedWorld(REVIEW_WORLD, [{ code }]), interrupted])
    const rect = interactive ? await probe<Electron.Rectangle | null>(`(${installDragProbe})()`) : null
    if (rect) {
      const sample = (image: Electron.NativeImage) => image.crop(rect).resize({ width: 240, height: 160 }).toBitmap()
      const wait = (ms: number) => delay(ms, undefined, { signal: stop })
      const x = Math.round(rect.x + rect.width / 2)
      const y = Math.round(rect.y + rect.height / 2)
      const dx = Math.min(144, Math.floor(rect.width * 0.4))
      const dy = Math.min(24, Math.floor(rect.height * 0.2))
      const stroke = async (reverse: boolean) => {
        const point = (step: number) => {
          const fraction = (reverse ? STEPS - step : step) / STEPS
          return { x: x + Math.round(dx * fraction), y: y + Math.round(dy * fraction) }
        }
        stop.throwIfAborted()
        wc.sendInputEvent({ type: 'mouseMove', ...point(0) })
        wc.sendInputEvent({ type: 'mouseDown', ...point(0), button: 'left', clickCount: 1 })
        for (let step = 1; step <= STEPS; step++) {
          await wait(STEP_MS)
          wc.sendInputEvent({ type: 'mouseMove', ...point(step), button: 'left', modifiers: ['leftbuttondown'] })
        }
        wc.sendInputEvent({ type: 'mouseUp', ...point(STEPS), button: 'left', clickCount: 1 })
        await wait(SETTLE_MS)
        const image = await capture()
        const input = await probe<{ moved: boolean; consumed: boolean }>('globalThis.readDrag()')
        return { image, pixels: sample(image), input }
      }

      // The control and each stroke span the same time. Compare canvas pixels,
      // not PNG encoding or unrelated changes elsewhere on the page.
      const before = sample(first)
      await wait(CONTROL_MS)
      const idle = sample(await capture())
      const baseline = frameDistance(before, idle)
      idleChanged = baseline > 0
      const forward = await stroke(false)
      const motion = frameDistance(idle, forward.pixels)
      changed = motion > 0
      afterDrag = forward.image
      if (forward.input.moved && motion > 2 * baseline) {
        // For a moving scene, measure drift again at the new pose. An input
        // event alone (even one captured by a control) proves no visual effect.
        let held = forward.pixels
        if (idleChanged) {
          await wait(CONTROL_MS)
          held = sample(await capture())
        }
        const drift = Math.max(baseline, frameDistance(held, forward.pixels))
        const back = await stroke(true)
        const reversal = frameDistance(held, back.pixels)
        const returned = frameDistance(idle, back.pixels) < motion * 0.75
        const consumed = forward.input.consumed && back.input.consumed
        responded = back.input.moved && Math.min(motion, reversal) > 2 * drift && (returned || consumed)
      }
    }
    // Encoding and saving can be slow. Keep both outside the timed observations.
    await save('default', first.toPNG())
    if (afterDrag) await save('after-drag', afterDrag.toPNG())
    const staticVerified = errors.size === 0
    const interactionVerified = staticVerified && responded
    return {
      verified: staticVerified && (!interactive || interactionVerified),
      static_render_verified: staticVerified,
      interaction_verified: interactionVerified,
      drag_attempted: !!rect,
      idle_changed: idleChanged,
      frame_changed: changed,
      errors: [...errors],
      warnings:
        staticVerified && interactive && !interactionVerified
          ? [
              idleChanged
                ? 'Static rendering passed. Automatic animation detected, but drag interaction could not be confirmed.'
                : 'Static rendering passed. Rotation unverified because no drag response could be confirmed.'
            ]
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
