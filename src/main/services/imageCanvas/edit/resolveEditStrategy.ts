import type { CanvasEditAnnotation, ImageCanvasCapabilities } from '@shared/config/imageCanvas'
import { editRoute } from '@shared/config/imageEditPrompts'

export function resolveEditStrategy(annotations: CanvasEditAnnotation[], caps: ImageCanvasCapabilities) {
  if (!annotations.length) throw new Error('invalid_edit_input')
  const route = editRoute(annotations, caps)
  if (!route.supported) throw new Error('edit_reference_limit')
  return route.strategy
}
