import type {
  BrowserLivePageScroll,
  BrowserLiveScrollRegion,
  BrowserLiveScrollRequest,
  BrowserLiveScrollValue
} from '@shared/browserLive'

type Bounds = NonNullable<BrowserLiveScrollRegion['bounds']>

// Serialized into the selected tab's isolated world. Keep all DOM logic inside this function.
export function readPageScroll({
  point,
  targetId,
  position
}: Pick<BrowserLiveScrollRequest, 'point' | 'targetId' | 'position'>): BrowserLivePageScroll {
  const root = document.scrollingElement
  const { innerWidth: width, innerHeight: height } = window
  if (!root || width <= 0 || height <= 0) return []

  type Registry = {
    document: Document
    prefix: string
    nextId: number
    ids: WeakMap<Element, string>
    recent: Map<string, Element>
  }
  const world = globalThis as typeof globalThis & { zenBrowserLiveScroll?: Registry }
  let registry = world.zenBrowserLiveScroll
  if (registry?.document !== document) {
    registry = {
      document,
      prefix: crypto.getRandomValues(new Uint32Array(2)).join('-'),
      nextId: 0,
      ids: new WeakMap(),
      recent: new Map()
    }
    world.zenBrowserLiveScroll = registry
  }
  const state = registry
  const { ids, recent } = state

  const remember = (element: Element) => {
    let id = ids.get(element)
    if (!id) {
      id = state.prefix + '-' + ++state.nextId
      ids.set(element, id)
    }
    recent.delete(id)
    recent.set(id, element)
    // Keep recently shown targets through a hover/drag race without retaining a page's DOM.
    if (recent.size > 16) {
      const oldest = recent.keys().next().value
      if (oldest) recent.delete(oldest)
    }
    return id
  }

  const composedParent = (element: Element): Element | null => {
    const tree = element.getRootNode()
    return element.assignedSlot ?? element.parentElement ?? (tree instanceof ShadowRoot ? tree.host : null)
  }

  const visibleBounds = (element: Element): Bounds | undefined => {
    const rect = element.getBoundingClientRect()
    let left = Math.max(0, rect.left)
    let top = Math.max(0, rect.top)
    let right = Math.min(width, rect.right)
    let bottom = Math.min(height, rect.bottom)
    for (let parent = composedParent(element); parent && parent !== root; parent = composedParent(parent)) {
      const style = getComputedStyle(parent)
      const clip = parent.getBoundingClientRect()
      if (style.overflowX !== 'visible') {
        left = Math.max(left, clip.left)
        right = Math.min(right, clip.right)
      }
      if (style.overflowY !== 'visible') {
        top = Math.max(top, clip.top)
        bottom = Math.min(bottom, clip.bottom)
      }
    }
    if (right - left <= 16 || bottom - top <= 16) return undefined
    return { left: left / width, top: top / height, right: right / width, bottom: bottom / height }
  }

  const scrollValue = (offset: number, range: number, clientSize: number): BrowserLiveScrollValue | undefined =>
    range > 0 && clientSize > 0 ? { offset: Math.max(0, Math.min(range, offset)), range, clientSize } : undefined

  const describe = (element: Element) => {
    if (!element.isConnected) return
    const isRoot = element === root
    const style = getComputedStyle(isRoot ? document.documentElement : element)
    if (style.visibility !== 'visible') return
    const body = isRoot && document.body ? getComputedStyle(document.body) : null
    const overflowX = style.overflowX === 'visible' && body ? body.overflowX : style.overflowX
    const overflowY = style.overflowY === 'visible' && body ? body.overflowY : style.overflowY
    const scrolls = (overflow: string) =>
      isRoot ? overflow !== 'hidden' && overflow !== 'clip' : /^(auto|scroll|overlay)$/.test(overflow)
    const rangeX = scrolls(overflowX) ? Math.max(0, element.scrollWidth - element.clientWidth) : 0
    const rangeY = scrolls(overflowY) ? Math.max(0, element.scrollHeight - element.clientHeight) : 0
    const minX = style.direction === 'rtl' ? -rangeX : 0
    const x = scrollValue(element.scrollLeft - minX, rangeX, element.clientWidth)
    const y = scrollValue(element.scrollTop, rangeY, element.clientHeight)
    if (!x && !y) return
    const bounds = isRoot ? undefined : visibleBounds(element)
    if (!isRoot && !bounds) return
    return { x, y, bounds, minX }
  }

  const target = targetId ? recent.get(targetId) : undefined
  const previous = target && position ? describe(target) : undefined
  if (target && position?.axis === 'x' && previous?.x) {
    target.scrollTo({ left: previous.minX + previous.x.range * position.fraction, behavior: 'instant' })
  }
  if (target && position?.axis === 'y' && previous?.y) {
    target.scrollTo({ top: previous.y.range * position.fraction, behavior: 'instant' })
  }

  const regions: BrowserLivePageScroll = []
  const rootScroll = describe(root)
  if (rootScroll) regions.push({ id: remember(root), x: rootScroll.x, y: rootScroll.y })
  const pinned = target && target !== root ? describe(target) : undefined
  if (target && pinned) {
    regions.push({ id: remember(target), bounds: pinned.bounds, x: pinned.x, y: pinned.y })
  }
  if (point) {
    const x = Math.min(width - 1, point.nx * width)
    const y = Math.min(height - 1, point.ny * height)
    let hit = document.elementFromPoint(x, y)
    while (hit?.shadowRoot) {
      const child = hit.shadowRoot.elementFromPoint(x, y)
      if (!child || child === hit) break
      hit = child
    }
    let foundX = Boolean(pinned?.x)
    let foundY = Boolean(pinned?.y)
    for (let element = hit; element && element !== root && !(foundX && foundY); element = composedParent(element)) {
      if (element === target) continue
      const scroll = describe(element)
      if (!scroll) continue
      const x = foundX ? undefined : scroll.x
      const y = foundY ? undefined : scroll.y
      if (!x && !y) continue
      regions.push({ id: remember(element), bounds: scroll.bounds, x, y })
      foundX ||= Boolean(x)
      foundY ||= Boolean(y)
    }
  }
  return regions
}
