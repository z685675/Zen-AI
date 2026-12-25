export type VisionOcrCode =
  | 'upload_denied'
  | 'invalid_file'
  | 'file_changed'
  | 'unsupported_protocol'
  | 'vision_unsupported'
  | 'payload_too_large'
  | 'format_incompatible'
  | 'rate_limited'
  | 'daily_quota_exhausted'
  | 'turn_invalid'
  | 'quota_unavailable'
  | 'credential_invalid'
  | 'timeout'
  | 'cancelled'
  | 'truncated'
  | 'refused'
  | 'upstream_failed'

export class VisionOcrError extends Error {
  constructor(readonly code: VisionOcrCode) {
    super(code)
    this.name = 'VisionOcrError'
  }
}

export function classifyVisionOcrError(error: unknown, signal?: AbortSignal): VisionOcrError {
  if (signal?.aborted) {
    return new VisionOcrError(signal.reason?.name === 'TimeoutError' ? 'timeout' : 'cancelled')
  }
  if (error instanceof VisionOcrError) return error
  if (error instanceof Error && error.cause instanceof VisionOcrError) return error.cause
  const failure = error as { name?: string; statusCode?: number; responseBody?: string } | undefined
  if (failure?.name === 'AbortError') return new VisionOcrError('cancelled')
  if (failure?.name === 'TimeoutError') return new VisionOcrError('timeout')
  const body = typeof failure?.responseBody === 'string' ? failure.responseBody.slice(0, 16_384) : ''
  if (failure?.statusCode) return classifyVisionResponse(failure.statusCode, body)
  return new VisionOcrError('upstream_failed')
}

export function classifyVisionResponse(status: number, body: string, quotaCode?: string | null) {
  const detail = (quotaCode ?? '') + ' ' + body
  if (/model_daily_token_limit_(?:exceeded|pending)/i.test(detail)) return new VisionOcrError('daily_quota_exhausted')
  if (/model_daily_turn_invalid/i.test(detail)) return new VisionOcrError('turn_invalid')
  if (/model_daily_quota_unavailable/i.test(detail)) return new VisionOcrError('quota_unavailable')
  if (
    status === 401 ||
    (status === 403 &&
      /"(?:code|type)"\s*:\s*"(?:invalid_api_key|invalid_token|authentication_error|api_key_invalid|UNAUTHENTICATED)"/i.test(
        body
      ))
  )
    return new VisionOcrError('credential_invalid')
  if (status === 429) return new VisionOcrError('rate_limited')
  if (status === 413) return new VisionOcrError('payload_too_large')
  if (status === 400 || status === 415 || status === 422) {
    return new VisionOcrError(
      /(?:image|vision|multimodal).{0,45}(?:not supported|unsupported)|(?:does not support|unsupported).{0,45}(?:images?|vision|multimodal)/i.test(
        body
      )
        ? 'vision_unsupported'
        : 'format_incompatible'
    )
  }
  return new VisionOcrError('upstream_failed')
}
