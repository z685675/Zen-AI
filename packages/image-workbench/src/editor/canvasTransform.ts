import type { CanvasPoint } from '@shared/config/imageCanvas'

export type Size = { width: number; height: number }
export type Camera = { zoom: number; pan: CanvasPoint }
export const fit: Camera = { zoom: 1, pan: { x: 0, y: 0 } }
export const clamp = (n: number, min = 0, max = 1) => Math.max(min, Math.min(max, n))

// Pointer coordinates and DOM bounds are both CSS pixels. SVG's viewBox supplies
// the device-pixel scaling, so the input path must not multiply by DPR again.
export function canvasTransform(image: Size, view: Size, camera: Camera = fit) {
  const scale = Math.min(view.width / image.width, view.height / image.height) * camera.zoom
  const width = image.width * scale,
    height = image.height * scale
  const left = (view.width - width) / 2 + camera.pan.x,
    top = (view.height - height) / 2 + camera.pan.y
  const toView = ({ x, y }: CanvasPoint) => ({ x: left + x * width, y: top + y * height })
  const toUnit = ({ x, y }: CanvasPoint) => ({ x: (x - left) / width, y: (y - top) / height })
  const toPixels = ({ x, y }: CanvasPoint) => ({ x: x * image.width, y: y * image.height })
  const fromPixels = ({ x, y }: CanvasPoint) => ({ x: x / image.width, y: y / image.height })
  function zoomAt(anchor: CanvasPoint, next: number): Camera {
    const zoom = clamp(next, 0.45, 2.6)
    const change = 1 - zoom / camera.zoom
    return {
      zoom,
      pan: {
        x: camera.pan.x + (anchor.x - view.width / 2 - camera.pan.x) * change,
        y: camera.pan.y + (anchor.y - view.height / 2 - camera.pan.y) * change
      }
    }
  }
  return { width, height, left, top, scale, toView, toUnit, toPixels, fromPixels, zoomAt }
}
export function shortcutAllowed(event: KeyboardEvent) {
  return (
    !event.isComposing &&
    event.keyCode !== 229 &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.altKey &&
    ![event.target, document.activeElement].some(
      (t) => t instanceof Element && t.closest('input,textarea,select,[contenteditable="true"]')
    )
  )
}
