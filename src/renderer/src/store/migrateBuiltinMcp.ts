import type { Assistant, MCPServer } from '@renderer/types'

import type { RootState } from './index'

const renamed = new Map([
  ['@cherry/fetch', '@zen/fetch'],
  ['@cherry/filesystem', '@zen/filesystem'],
  ['@cherry/browser', '@zen/browser'],
  ['@cherry/hub', '@zen/hub']
])
const retired = new Set([
  '@cherry/flomo',
  '@cherry/didi-mcp',
  '@cherry/nowledge-mem',
  '@cherry/mcp-auto-install',
  '@cherry/dify-knowledge',
  '@cherry/brave-search',
  '@cherry/memory',
  '@cherry/sequentialthinking',
  '@cherry/python'
])

export function isLegacyBuiltin(server: MCPServer) {
  if (server?.type !== 'inMemory' || server.installSource === 'manual' || server.installSource === 'protocol')
    return false
  if (!renamed.has(server.name) && !retired.has(server.name)) return false
  // Older builds predate installSource. Never infer ownership of an external transport from its display name.
  return (
    server.installSource === 'builtin' ||
    (!server.baseUrl &&
      (!server.command ||
        (server.name === '@cherry/mcp-auto-install' && server.args?.includes('@mcpmarket/mcp-auto-install'))))
  )
}

function upgrade(servers: MCPServer[]) {
  return servers.flatMap((server) => {
    if (!isLegacyBuiltin(server)) return [server]
    const name = renamed.get(server.name)
    if (!name) return []
    const next = { ...server, name, provider: 'Zen-AI' }
    if (name === '@zen/filesystem') next.disabledAutoApproveTools ??= ['write', 'edit', 'delete']
    return [next]
  })
}

function upgradeAssistant(assistant: Assistant) {
  if (!Array.isArray(assistant?.mcpServers) || !assistant.mcpServers.length) return assistant
  const mcpServers = upgrade(assistant.mcpServers)
  // Empty legacy manual selections would otherwise turn on Auto discovery.
  return {
    ...assistant,
    mcpServers,
    mcpMode: assistant.mcpMode ?? (mcpServers.length ? undefined : ('manual' as const))
  }
}

export function migrateBuiltinMcp(state: RootState): RootState {
  if (Array.isArray(state.mcp?.servers)) state.mcp.servers = upgrade(state.mcp.servers)
  if (state.assistants?.defaultAssistant)
    state.assistants.defaultAssistant = upgradeAssistant(state.assistants.defaultAssistant)
  if (Array.isArray(state.assistants?.assistants))
    state.assistants.assistants = state.assistants.assistants.map(upgradeAssistant)
  return state
}
