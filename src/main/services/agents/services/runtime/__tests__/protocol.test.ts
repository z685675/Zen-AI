import { describe, expect, it } from 'vitest'

import { getAgentProtocolBridgeTarget, modelDeclaresAnthropicProtocol, shouldUseAgentProtocolBridge } from '../protocol'

describe('Agent protocol bridge policy', () => {
  it('uses the native Gemini adapter for Gemini providers', () => {
    const provider = { id: 'gemini', type: 'gemini' }
    const model = { id: 'gemini-2.5-pro', endpoint_type: 'gemini' }

    expect(getAgentProtocolBridgeTarget(provider, model)).toBe('gemini')
    expect(shouldUseAgentProtocolBridge(provider, model)).toBe(true)
  })

  it('uses the provider protocol instead of the Grok model family', () => {
    const provider = { id: 'grok', type: 'openai' }
    const model = { id: 'grok-4' }

    expect(getAgentProtocolBridgeTarget(provider, model)).toBe('openai-chat')
  })

  it('uses OpenAI Chat for Gemini and Grok models imported through an OpenAI-compatible panel', () => {
    const provider = { id: 'custom-panel', type: 'openai' }

    expect(getAgentProtocolBridgeTarget(provider, { id: 'gemini-2.5-pro' })).toBe('openai-chat')
    expect(getAgentProtocolBridgeTarget(provider, { id: 'grok-4' })).toBe('openai-chat')
  })

  it('uses Responses only when the provider or model declares that protocol', () => {
    expect(
      getAgentProtocolBridgeTarget({ id: 'responses-panel', type: 'openai-response' }, { id: 'gpt-compatible-model' })
    ).toBe('openai-responses')
  })

  it.each([
    ['claude-opus', ['openai', 'anthropic', 'openai-response'], undefined],
    ['vendor/Claude-5', ['anthropic', 'openai'], undefined],
    ['gemini-4-hydrogen', ['openai-response', 'gemini', 'openai'], 'gemini'],
    ['vendor/gemini-4', ['openai'], 'openai-chat'],
    ['alias', ['openai', 'openai-response'], 'openai-responses'],
    ['qwen3', ['openai'], 'openai-chat'],
    ['gpt-test', ['openai-response'], 'openai-responses'],
    ['claude-opus', ['openai'], 'openai-chat']
  ] as const)('selects advertised protocols on new-api for %s', (id, supported, target) => {
    const provider = { type: 'new-api' }
    const model = { id, supported_endpoint_types: [...supported] }
    expect(getAgentProtocolBridgeTarget(provider, model)).toBe(target)
    expect(modelDeclaresAnthropicProtocol(model, provider)).toBe(target === undefined)
    expect(shouldUseAgentProtocolBridge(provider, model)).toBe(target !== undefined)
    expect(getAgentProtocolBridgeTarget(provider, { ...model, endpoint_type: 'openai' })).toBe('openai-chat')
    expect(getAgentProtocolBridgeTarget(provider, { ...model, endpoint_type: 'openai-response' })).toBe(
      'openai-responses'
    )
  })

  it('keeps an explicitly selected Anthropic endpoint on the direct Claude Code path', () => {
    const provider = { id: 'mixed-panel', type: 'new-api' }
    const model = {
      id: 'claude-opus-4-6',
      endpoint_type: 'anthropic',
      supported_endpoint_types: ['anthropic', 'openai']
    }

    expect(getAgentProtocolBridgeTarget(provider, model)).toBeUndefined()
    expect(shouldUseAgentProtocolBridge(provider, model)).toBe(false)
  })

  it('prefers a configured Anthropic host over a generic bridge', () => {
    const provider = {
      id: 'custom-panel',
      type: 'openai',
      anthropicApiHost: 'https://panel.example.com/anthropic'
    }

    expect(shouldUseAgentProtocolBridge(provider, { id: 'gemini-pro' })).toBe(false)
  })
})
