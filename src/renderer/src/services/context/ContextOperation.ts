type ContextOperation = {
  signal: AbortSignal
  isCurrent: () => boolean
  finish: () => void
}

const operations = new Map<string, AbortController>()

/** Ownership survives preparation and recovery; a resend revokes the old owner synchronously. */
export function beginContextOperation(topicId?: string, signal?: AbortSignal): ContextOperation {
  const controller = new AbortController()
  if (topicId) {
    const previous = operations.get(topicId)
    operations.set(topicId, controller)
    previous?.abort(new DOMException('Context operation superseded', 'AbortError'))
  }
  return {
    signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
    isCurrent: () => !topicId || operations.get(topicId) === controller,
    finish: () => {
      if (topicId && operations.get(topicId) === controller) operations.delete(topicId)
      controller.abort()
    }
  }
}
