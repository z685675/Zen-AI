import { NavbarHeader } from '@renderer/components/app/Navbar'
import AgentSearchPopup from '@renderer/components/Popups/AgentSearchPopup'
import { useAgentWorkspace } from '@renderer/context/AgentWorkspaceProvider'
import { useActiveAgent } from '@renderer/hooks/agents/useActiveAgent'
import { useAgents } from '@renderer/hooks/agents/useAgents'
import { useEnableDeveloperMode } from '@renderer/hooks/useSettings'
import { useShortcut } from '@renderer/hooks/useShortcuts'
import type { AgentEntity } from '@renderer/types'
import { Select } from 'antd'
import { useTranslation } from 'react-i18next'

import AgentContent from './AgentContent'

interface Props {
  activeAgent: AgentEntity
}

export default function AgentChatNavbar({ activeAgent }: Props) {
  const workspace = useAgentWorkspace()
  const { t } = useTranslation()
  const { enableDeveloperMode } = useEnableDeveloperMode()
  const { agents } = useAgents()
  const { setActiveAgentId } = useActiveAgent()
  useShortcut('search_message', () => {
    void AgentSearchPopup.show(workspace)
  })

  return (
    <NavbarHeader className="min-w-0 gap-2">
      {enableDeveloperMode && agents && agents.length > 1 && (
        <Select
          size="small"
          aria-label={t('common.agent_one')}
          value={activeAgent.id}
          options={agents.map(({ id, name }) => ({ value: id, label: name }))}
          onChange={(id) => {
            void setActiveAgentId(id)
          }}
        />
      )}
      <AgentContent />
    </NavbarHeader>
  )
}
