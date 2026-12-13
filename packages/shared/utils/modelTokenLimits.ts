import { getModelCapabilities } from '../modelCapabilities'
import {
  getModelCatalogCapacity,
  type ModelTokenMetadata,
  normalizeTokenLimit,
  usesCatalogContext
} from '../modelCapacity'

export { normalizeTokenLimit } from '../modelCapacity'

/**
 * Preserve provider/user capacities. Defaults are only for unknown models,
 * not ceilings on models that advertise a larger window or output limit.
 */
export function resolveModelCapacityLimits(
  model: ModelTokenMetadata | undefined,
  defaults = { context: 128_000, output: 16_000 }
): { context: number; input?: number; modelMaxOutputCeiling: number } {
  const reference = getModelCatalogCapacity(model?.id)
  const supplied = getModelCapabilities(model)
  const useSupplied = model?.contextCapacitySource !== 'user' && model?.contextCapacitySource !== 'adaptive'
  const useCatalog = usesCatalogContext(model)
  const context =
    (useSupplied ? supplied?.context_length : undefined) ??
    (useCatalog ? reference?.context : normalizeTokenLimit(model?.contextWindowTokens)) ??
    defaults.context
  const modelMaxOutputCeiling =
    (useSupplied ? supplied?.max_output_tokens : undefined) ??
    (model?.contextCapacitySource === 'builtin' || model?.contextCapacitySource === 'fallback'
      ? (reference?.output ?? normalizeTokenLimit(model?.maxOutputTokens))
      : normalizeTokenLimit(model?.maxOutputTokens)) ??
    reference?.output ??
    defaults.output
  const input = (useSupplied ? supplied?.max_input_tokens : undefined) ?? (useCatalog ? reference?.input : undefined)
  return { context, ...(input ? { input: Math.min(context, input) } : {}), modelMaxOutputCeiling }
}

// Keep the existing bounded limit for callers that don't manage their own request budget.
export function resolveModelTokenLimits(
  model: ModelTokenMetadata | undefined,
  defaults?: { context: number; output: number }
) {
  const { modelMaxOutputCeiling, ...capacity } = resolveModelCapacityLimits(model, defaults)
  const inputReserve = Math.min(1_024, Math.max(1, Math.floor(capacity.context / 2)))
  return { ...capacity, output: Math.min(modelMaxOutputCeiling, Math.max(1, capacity.context - inputReserve)) }
}
