// @vitest-environment jsdom

import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { readPageScroll } from '../browserLiveScroll'

function measure(element: Element, bounds: DOMRect, scrollWidth: number, scrollHeight: number) {
  Object.defineProperties(element, {
    clientWidth: { configurable: true, value: bounds.width },
    clientHeight: { configurable: true, value: bounds.height },
    scrollWidth: { configurable: true, value: scrollWidth },
    scrollHeight: { configurable: true, value: scrollHeight }
  })
  vi.spyOn(element, 'getBoundingClientRect').mockReturnValue(bounds)
  const scrollTo = vi.fn(({ left, top }: ScrollToOptions) => {
    if (left !== undefined) element.scrollLeft = left
    if (top !== undefined) element.scrollTop = top
  })
  Object.defineProperty(element, 'scrollTo', { configurable: true, value: scrollTo })
  return scrollTo
}

let hit: Element | null
const pointer = { nx: 0.4, ny: 0.4 }

beforeEach(() => {
  vi.stubGlobal('innerWidth', 800)
  vi.stubGlobal('innerHeight', 600)
  Object.defineProperty(document, 'scrollingElement', { configurable: true, value: document.documentElement })
  Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => hit })
  document.documentElement.style.cssText = 'overflow: auto; visibility: visible'
  document.body.style.cssText = 'overflow-x: visible; overflow-y: visible'
  document.body.innerHTML = ''
  hit = null
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  document.documentElement.style.cssText = ''
  document.body.style.cssText = ''
})

it('selects the nearest scrollable ancestor for each axis and clips its bars to visible bounds', () => {
  document.body.innerHTML = `
    <div id="outer" style="overflow-x: auto; overflow-y: hidden; visibility: visible">
      <div id="list" style="overflow-y: auto; overflow-x: hidden; visibility: visible"><span id="row">A row</span></div>
    </div>`
  const outer = document.getElementById('outer')!
  const list = document.getElementById('list')!
  const pageScroll = measure(document.documentElement, new DOMRect(0, 0, 800, 600), 800, 1200)
  const outerScroll = measure(outer, new DOMRect(100, 120, 500, 400), 1500, 400)
  const listScroll = measure(list, new DOMRect(150, 180, 600, 360), 600, 960)
  hit = document.getElementById('row')

  const [page, vertical, horizontal] = readPageScroll({ point: pointer })
  expect(page.bounds).toBeUndefined()
  expect(vertical).toMatchObject({
    bounds: { left: 150 / 800, top: 180 / 600, right: 600 / 800, bottom: 520 / 600 },
    y: { range: 600 }
  })
  expect(vertical.x).toBeUndefined()
  expect(horizontal).toMatchObject({ x: { range: 1000 } })
  expect(horizontal.y).toBeUndefined()

  readPageScroll({ targetId: vertical.id, position: { axis: 'y', fraction: 0.5 } })
  readPageScroll({ targetId: horizontal.id, position: { axis: 'x', fraction: 0.25 } })
  expect(listScroll).toHaveBeenCalledExactlyOnceWith({ top: 300, behavior: 'instant' })
  expect(outerScroll).toHaveBeenCalledExactlyOnceWith({ left: 250, behavior: 'instant' })
  expect(pageScroll).not.toHaveBeenCalled()
})

it('keeps the dragged table selected when hovering another and ignores a detached target', () => {
  document.body.innerHTML = `
    <div id="first" style="overflow-x: auto; overflow-y: auto; visibility: visible"></div>
    <div id="second" style="overflow-x: auto; overflow-y: auto; visibility: visible"></div>`
  const first = document.getElementById('first')!
  const second = document.getElementById('second')!
  const pageScroll = measure(document.documentElement, new DOMRect(0, 0, 800, 600), 800, 600)
  const firstScroll = measure(first, new DOMRect(40, 80, 300, 300), 900, 700)
  const secondScroll = measure(second, new DOMRect(360, 80, 300, 300), 900, 700)
  hit = first
  const [region] = readPageScroll({ point: pointer })

  hit = second
  const movement = { axis: 'x' as const, fraction: 0.5 }
  expect(readPageScroll({ point: pointer, targetId: region.id, position: movement })[0].id).toBe(region.id)
  expect(firstScroll).toHaveBeenCalledExactlyOnceWith({ left: 300, behavior: 'instant' })

  first.remove()
  const refreshed = readPageScroll({ point: pointer, targetId: region.id, position: movement })
  expect(refreshed[0].id).not.toBe(region.id)
  expect(firstScroll).toHaveBeenCalledOnce()
  expect(secondScroll).not.toHaveBeenCalled()
  expect(pageScroll).not.toHaveBeenCalled()
})
