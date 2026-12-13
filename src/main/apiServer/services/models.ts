import { apiLogger } from '@main/apiServer/logging'
import { isEmpty } from 'lodash'

import type { ApiModel, ApiModelsFilter, ApiModelsResponse } from '../../../renderer/src/types/apiModels'
import { refreshModelAvailability } from '../../services/ModelAvailabilityService'
import {
  getAvailableProviders,
  getProviderAnthropicModelChecker,
  listAllAvailableModels,
  transformModelToOpenAI
} from '../utils'

const logger = apiLogger('ModelsService')

// Re-export for backward compatibility

export type ModelsFilter = ApiModelsFilter

export class ModelsService {
  async getModels(filter: ModelsFilter, failOnError = false): Promise<ApiModelsResponse> {
    try {
      logger.debug('Getting available models from providers', { filter })

      let providers = await getAvailableProviders()
      providers = await Promise.all(
        providers.map(async (provider) => {
          const snapshot = await refreshModelAvailability(provider)
          if (!snapshot) return provider
          return {
            ...provider,
            models: snapshot.models.map((descriptor) => ({
              ...provider.models.find((model) => model.id === descriptor.id),
              id: descriptor.id,
              name: descriptor.name || descriptor.id,
              provider: provider.id,
              group: provider.id,
              supported_endpoint_types: descriptor.supported_endpoint_types
            }))
          }
        })
      )

      if (filter.providerType === 'anthropic') {
        providers = providers.filter((p) => p.type === 'anthropic' || !isEmpty(p.anthropicApiHost?.trim()))
      }

      const models = await listAllAvailableModels(providers)
      // Use Map to deduplicate models by their full ID (provider:model_id)
      const uniqueModels = new Map<string, ApiModel>()

      for (const model of models) {
        const provider = providers.find((p) => p.id === model.provider)
        if (!provider) {
          logger.debug('Skipping model. Reason: Provider not found.')
          continue
        }

        if (filter.providerType === 'anthropic') {
          const checker = getProviderAnthropicModelChecker(provider.id)
          if (!checker(model)) {
            logger.debug('Skipping model. Reason: Not an Anthropic model.')
            continue
          }
        }

        const openAIModel = transformModelToOpenAI(model, provider)
        const fullModelId = openAIModel.id // This is already in format "provider:model_id"

        // Only add if not already present (first occurrence wins)
        if (!uniqueModels.has(fullModelId)) {
          uniqueModels.set(fullModelId, openAIModel)
        } else {
          logger.debug('Skipping duplicate model')
        }
      }

      let modelData = Array.from(uniqueModels.values())
      const total = modelData.length

      // Apply pagination
      const offset = filter?.offset || 0
      const limit = filter?.limit

      if (limit !== undefined) {
        modelData = modelData.slice(offset, offset + limit)
        logger.debug('Applied pagination', { offset, limit, returned: modelData.length, total })
      } else if (offset > 0) {
        logger.debug('Applied offset', { offset, returned: modelData.length, total })
      }

      logger.info('Models retrieved', {
        returned: modelData.length,
        discovered: models.length,
        filter
      })

      if (models.length > total) {
        logger.debug('Filtered models after deduplication and filtering', { count: models.length - total })
      }

      const response: ApiModelsResponse = {
        object: 'list',
        data: modelData
      }

      // Add pagination metadata if applicable
      if (filter?.limit !== undefined || filter?.offset !== undefined) {
        response.total = total
        response.offset = offset
        if (filter?.limit !== undefined) {
          response.limit = filter.limit
        }
      }

      return response
    } catch (error: any) {
      logger.error('Error getting models', { error, filter })
      if (failOnError) throw error
      return {
        object: 'list',
        data: []
      }
    }
  }
}

// Export singleton instance
export const modelsService = new ModelsService()
