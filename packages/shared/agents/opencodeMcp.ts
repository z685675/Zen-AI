export const OPENCODE_MCP_LIMIT = 8
export function isAssistantMcpServer(server: {
  type?: string
  name: string
  baseUrl?: string
  command?: string
  isTrusted?: boolean
}) {
  if (server.type === 'inMemory') return false
  if (!server.isTrusted) return false
  if (server.type === 'streamableHttp' || server.type === 'sse') return Boolean(server.baseUrl)
  return (server.type === 'stdio' || !server.type) && Boolean(server.command)
}
