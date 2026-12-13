import type { ModelTokenMetadata } from '../../../../../../packages/shared/modelCapacity'
import { resolveModelCapacityLimits } from '../../../../../../packages/shared/utils/modelTokenLimits'

export function resolveOpenCodeContext(model?: ModelTokenMetadata) {
  const { context, input = context, modelMaxOutputCeiling } = resolveModelCapacityLimits(model)
  // OpenCode subtracts buffer from limit.input. A separate input limit may
  // already leave room for all or part of the response outside that window.
  const outsideInput = context - input
  const reserveCap = Math.floor(input / 4)
  const requestOutputLimit = Math.max(
    1,
    Math.min(modelMaxOutputCeiling, 32_768, Math.floor(context / 2), outsideInput + reserveCap)
  )
  const sharedOutput = Math.max(0, requestOutputLimit - outsideInput)
  const compactionReserve = Math.min(reserveCap, sharedOutput + 8_000)
  return {
    context,
    input,
    modelMaxOutputCeiling,
    requestOutputLimit,
    compactionReserve,
    usableInput: input - compactionReserve
  }
}
