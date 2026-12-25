export type AgentProtocolBridgeTarget = 'gemini' | 'openai-chat' | 'openai-responses' | 'xai-chat'

export type VisionModelProtocol = AgentProtocolBridgeTarget | 'anthropic-messages'

type ProtocolProvider = {
  id?: string
  type?: string
  anthropicApiHost?: string
}

type ProtocolModel = {
  id?: string
  endpoint_type?: string
  supported_endpoint_types?: string[]
}

const OPENAI_CHAT_PROVIDER_TYPES = new Set(['openai', 'ollama', 'mistral'])
const OPENAI_GATEWAY_PROVIDER_TYPES = new Set(['gateway'])

function declaredEndpoints(model: ProtocolModel | undefined): Set<string> {
  return new Set([model?.endpoint_type, ...(model?.supported_endpoint_types ?? [])].filter(Boolean) as string[])
}

function gatewayEndpoint(model: ProtocolModel | undefined) {
  if (model?.endpoint_type) return model.endpoint_type
  const endpoints = declaredEndpoints(model)
  const id = model?.id ?? ''
  if (endpoints.has('anthropic') && /(?:^|[/:._-])claude(?:$|[\d/:._-])/i.test(id)) return 'anthropic'
  if (endpoints.has('gemini') && /(?:^|[/:._-])gemini(?:$|[\d/:._-])/i.test(id)) return 'gemini'
  if (endpoints.has('openai-response')) return 'openai-response'
  if (endpoints.has('openai')) return 'openai'
  if (endpoints.has('anthropic')) return 'anthropic'
  if (endpoints.has('gemini')) return 'gemini'
  return undefined
}

export function modelDeclaresAnthropicProtocol(model: ProtocolModel | undefined, provider?: ProtocolProvider): boolean {
  if (provider?.type === 'new-api') return gatewayEndpoint(model) === 'anthropic'
  if (model?.endpoint_type) return model.endpoint_type === 'anthropic'
  const endpoints = declaredEndpoints(model)
  return endpoints.size === 1 && endpoints.has('anthropic')
}

export function getAgentProtocolBridgeTarget(
  provider: ProtocolProvider | undefined,
  model: ProtocolModel | undefined
): AgentProtocolBridgeTarget | undefined {
  if (!provider) return undefined

  if (provider.type === 'new-api') {
    const selected = gatewayEndpoint(model)
    if (selected === 'anthropic') return undefined
    if (selected === 'gemini') return 'gemini'
    return selected === 'openai-response' ? 'openai-responses' : 'openai-chat'
  }

  if (modelDeclaresAnthropicProtocol(model, provider)) return undefined
  const endpoints = declaredEndpoints(model)
  if (model?.endpoint_type === 'gemini') {
    return 'gemini'
  }

  if (model?.endpoint_type === 'openai-response' || provider.type === 'openai-response') {
    return 'openai-responses'
  }

  if (provider.type === 'gemini') {
    return 'gemini'
  }

  if (provider.type === 'xai' || provider.type === 'grok') {
    return 'xai-chat'
  }

  if (model?.endpoint_type === 'openai') {
    return 'openai-chat'
  }

  if (
    provider.type &&
    (OPENAI_CHAT_PROVIDER_TYPES.has(provider.type) || OPENAI_GATEWAY_PROVIDER_TYPES.has(provider.type))
  ) {
    return 'openai-chat'
  }

  if (endpoints.has('openai')) {
    return 'openai-chat'
  }

  if (endpoints.size === 1 && endpoints.has('gemini')) {
    return 'gemini'
  }

  if (endpoints.size === 1 && endpoints.has('openai-response')) {
    return 'openai-responses'
  }

  return undefined
}

/** Strict dispatch for stateless vision. Keep legacy bridge fallbacks intact. */
export function resolveVisionModelProtocol(
  provider: ProtocolProvider,
  model: ProtocolModel
): VisionModelProtocol | undefined {
  const endpoints = declaredEndpoints(model)
  const supported = new Set(['openai', 'openai-response', 'anthropic', 'gemini'])
  if (model.endpoint_type && !supported.has(model.endpoint_type)) return undefined
  if (endpoints.size && ![...endpoints].some((endpoint) => supported.has(endpoint))) return undefined
  switch (model.endpoint_type) {
    case 'anthropic':
      return 'anthropic-messages'
    case 'gemini':
      return 'gemini'
    case 'openai-response':
      return 'openai-responses'
    case 'openai':
      return provider.type === 'xai' || provider.type === 'grok' ? 'xai-chat' : 'openai-chat'
  }
  if (
    modelDeclaresAnthropicProtocol(model, provider) ||
    (provider.type === 'anthropic' && (!endpoints.size || endpoints.has('anthropic')))
  )
    return 'anthropic-messages'
  return getAgentProtocolBridgeTarget(provider, model)
}

export function shouldUseAgentProtocolBridge(
  provider: ProtocolProvider | undefined,
  model: ProtocolModel | undefined
): boolean {
  if (!provider || provider.anthropicApiHost?.trim()) return false
  return getAgentProtocolBridgeTarget(provider, model) !== undefined
}
