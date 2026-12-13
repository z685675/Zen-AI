import type { SerializedError } from '@renderer/types/error'

// A native provider refusal can arrive after an HTTP 200 streaming response.
export function isProviderContentFilter(error: SerializedError | undefined, msg: string) {
  return (
    msg.includes('provider.content-filter') ||
    msg.includes('provider blocked the response') ||
    error?.type === 'provider.content-filter' ||
    error?.finishReason === 'content-filter' ||
    error?.rawFinishReason === 'refusal'
  )
}
