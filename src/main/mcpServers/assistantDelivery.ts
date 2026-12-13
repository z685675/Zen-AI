import type { AssistantProductOptions } from './assistantProductTools'

export type AssistantFileResult = {
  path: string
  format: string
  size: number
  verified: boolean
  kind?: 'directory'
  verification_scope?: string
}

export type AssistantDelivery = {
  files: AssistantFileResult[]
  final?: boolean
  // Only HTML export receipts satisfy the dedicated conversion postcondition.
  htmlExport?: true
}

export function notifyDelivery(
  product: AssistantProductOptions | undefined,
  delivery: AssistantDelivery,
  signal: AbortSignal
) {
  if (!product?.onDelivery || product.readOnly || product.allowedTools || signal.aborted || product.signal?.aborted)
    return
  if (
    !delivery.files.length ||
    delivery.files.some((file) => !file.path || (file.kind !== 'directory' && file.size <= 0))
  )
    return
  try {
    product.onDelivery(delivery)
  } catch {
    // A UI observer cannot undo a committed file or trigger another billable job.
  }
}
