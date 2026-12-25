import type { Model, Provider } from '@renderer/types'
import { registerModelCapabilities } from '@shared/modelCapabilities'
import { describe, expect, it } from 'vitest'

import {
  ChatVisionKeyCursor,
  classifyChatVisionError,
  recordChatVisionFailure,
  resolveChatVisionAnalysisModel
} from '../ChatVisionAnalysisModel'
import { isContextCompactionModelCoolingDown } from '../ContextCompactionModelHealthService'

const createProvider = (id: string, apiHost = 'https://zenai.925636.xyz/v1', apiKey = 'shared'): Provider => ({
  id,
  type: 'new-api',
  enabled: true,
  name: id,
  apiHost,
  apiKey,
  models: [
    { id: 'main', name: 'main', provider: id, group: '', endpoint_type: 'openai' },
    { id: 'fast', name: 'fast', provider: id, group: '', endpoint_type: 'openai' }
  ] as Model[]
})
describe('authorized chat vision candidates', () => {
  it('uses explicit image/text declarations and never prefers a foreign or different-account provider', () => {
    const current = createProvider('current')
    const foreign = createProvider('foreign', 'https://fixture.invalid/v1')
    const otherAccount = createProvider('other', undefined, 'other-key')
    for (const provider of [current, foreign, otherAccount])
      registerModelCapabilities(provider.id, 'fast', { input_modalities: ['image'], output_modalities: ['text'] })
    const opts = {
      providers: [foreign, otherAccount, current],
      current: { provider: current, model: current.models[0] },
      fallbackVision: true
    }
    const selected = resolveChatVisionAnalysisModel({
      ...opts,
      configuredModelIds: ['foreign:fast', 'other:fast', 'fast']
    })
    expect(selected?.provider.id).toBe('current')
    expect(selected?.model.id).toBe('fast')
    registerModelCapabilities(current.id, 'fast', { input_modalities: ['image'], output_modalities: ['image'] })
    expect(resolveChatVisionAnalysisModel({ ...opts, configuredModelIds: ['fast'] })?.model.id).toBe('main')
  })

  it('limits an authorized managed alias to the keys already approved in the conversation', () => {
    const current = createProvider('alias-source')
    const alias = createProvider('alias', undefined, 'shared,other-key')
    registerModelCapabilities(alias.id, 'fast', { input_modalities: ['image'], output_modalities: ['text'] })
    expect(
      resolveChatVisionAnalysisModel({
        providers: [alias],
        current: { provider: current, model: current.models[0] },
        fallbackVision: true,
        configuredModelIds: ['alias:fast']
      })?.provider.apiKey
    ).toBe('shared')
  })

  it('holds visual cooldown separately from summary health, and never penalizes a 413', () => {
    const provider = createProvider('health')
    registerModelCapabilities(provider.id, 'fast', { input_modalities: ['image'], output_modalities: ['text'] })
    const options = {
      providers: [provider],
      current: { provider, model: provider.models[0] },
      fallbackVision: true,
      configuredModelIds: ['fast']
    }
    const visual = resolveChatVisionAnalysisModel(options)!
    recordChatVisionFailure(visual, { statusCode: 413, message: 'image not supported at this size' })
    expect(resolveChatVisionAnalysisModel(options)?.model.id).toBe('fast')
    recordChatVisionFailure(visual, { statusCode: 400, message: 'model does not support image input' })
    expect(resolveChatVisionAnalysisModel(options)?.model.id).toBe('main')
    expect(isContextCompactionModelCoolingDown(visual.model)).toBe(false)
  })

  it('rotates only on credential failures and compares versions under concurrency', () => {
    const cursor = new ChatVisionKeyCursor(['first', 'second', 'third'])
    const failed = cursor.current()
    expect(cursor.rotate(failed.version)).toEqual({ version: 1, key: 'second' })
    expect(cursor.rotate(failed.version)).toEqual({ version: 1, key: 'second' })
    expect(classifyChatVisionError({ statusCode: 401 })).toBe('credential')
    expect(classifyChatVisionError({ statusCode: 403, message: 'invalid_api_key' })).toBe('credential')
    expect(classifyChatVisionError({ statusCode: 403, message: 'permission denied' })).toBe('other')
    expect(classifyChatVisionError({ statusCode: 429, message: 'key quota' })).toBe('rate-limit')
    expect(classifyChatVisionError({ statusCode: 401, message: 'model_daily_token_limit_exceeded' })).toBe('quota')
    expect(classifyChatVisionError({ statusCode: 400, message: 'unsupported reasoning_effort parameter' })).toBe(
      'parameters'
    )
  })
})
