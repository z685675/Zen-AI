export const DEFAULT_CHERRY_CLAW_AGENT_ID = 'cherry-claw-default'
export const DEFAULT_CHERRY_ASSISTANT_AGENT_ID = 'cherry-assistant-default'
export const DEFAULT_FUSION_AGENT_ID = 'lobster-fusion-default'
export const DEFAULT_OPENCODE_AGENT_ID = 'zen-opencode-default'
export const DEFAULT_DSH_AGENT_ID = 'zen-dsh-preview-default'
export const NEW_ASSISTANT_AGENT_IDS = [DEFAULT_OPENCODE_AGENT_ID, DEFAULT_DSH_AGENT_ID] as const
export const DEFAULT_OPENCODE_AGENT_NAME = '智能助手'
export const DEFAULT_OPENCODE_AGENT_AVATAR = '❤️'
export const DEFAULT_FUSION_AGENT_NAME = '请弃用旧助手'
export const DEFAULT_FUSION_AGENT_AVATAR = '❤️'
export const DEFAULT_AGENT_AVATAR = '🩶'
export const DEPRECATED_AGENT_NAME_PREFIX = '（请弃用）'

export const PREFERRED_AGENT_IDS = [DEFAULT_FUSION_AGENT_ID] as const

export const BUILTIN_AGENT_IDS = [DEFAULT_FUSION_AGENT_ID, DEFAULT_OPENCODE_AGENT_ID, DEFAULT_DSH_AGENT_ID] as const

export const PROTECTED_AGENT_IDS = [DEFAULT_FUSION_AGENT_ID, DEFAULT_OPENCODE_AGENT_ID, DEFAULT_DSH_AGENT_ID] as const

export function isProtectedAgentId(agentId: string | null | undefined): boolean {
  return !!agentId && PROTECTED_AGENT_IDS.includes(agentId as (typeof PROTECTED_AGENT_IDS)[number])
}

export function canCreateAgentSession(agentId: string | null | undefined): boolean {
  return agentId === DEFAULT_OPENCODE_AGENT_ID
}

export function isNewAssistantAgentId(agentId: string | null | undefined): boolean {
  return NEW_ASSISTANT_AGENT_IDS.some((id) => id === agentId)
}

export function getAgentWorkspaceForId(agentId: string | null | undefined): 'legacy' | 'opencode' | 'dsh' {
  return agentId === DEFAULT_DSH_AGENT_ID ? 'dsh' : agentId === DEFAULT_OPENCODE_AGENT_ID ? 'opencode' : 'legacy'
}

export function isBuiltinAgentId(agentId: string | null | undefined): boolean {
  return !!agentId && BUILTIN_AGENT_IDS.includes(agentId as (typeof BUILTIN_AGENT_IDS)[number])
}

export function getAgentAvatar(agentId: string | null | undefined, avatar?: string | null): string {
  if (isNewAssistantAgentId(agentId)) {
    return avatar?.trim() || DEFAULT_OPENCODE_AGENT_AVATAR
  }
  if (agentId === DEFAULT_FUSION_AGENT_ID) {
    return DEFAULT_FUSION_AGENT_AVATAR
  }

  return DEFAULT_AGENT_AVATAR
}

export function getPreferredAgentId<T extends { id: string }>(agents: T[] | null | undefined): string | null {
  if (!agents || agents.length === 0) {
    return null
  }

  for (const preferredId of PREFERRED_AGENT_IDS) {
    const match = agents.find((agent) => agent.id === preferredId)
    if (match) {
      return match.id
    }
  }

  return agents[0]?.id ?? null
}
