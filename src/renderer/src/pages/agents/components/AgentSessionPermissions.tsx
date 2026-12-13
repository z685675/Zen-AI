import NarrowLayout from '@renderer/pages/home/Messages/NarrowLayout'
import { AskUserQuestionCard } from '@renderer/pages/home/Messages/Tools/AskUserQuestionCard'
import { useAgentToolApproval } from '@renderer/pages/home/Messages/Tools/hooks/useAgentToolApproval'
import ToolApprovalActions from '@renderer/pages/home/Messages/Tools/ToolApprovalActions'
import { useAppSelector } from '@renderer/store'
import type { ToolPermissionEntry } from '@renderer/store/toolPermissions'
import { ChevronDown, ShieldAlert } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import styled from 'styled-components'

import { formatPermissionCopy } from './permissionCopy'

function SessionPermission({ request }: { request: ToolPermissionEntry }) {
  const { t } = useTranslation()
  const approval = useAgentToolApproval(null, { toolCallId: request.toolCallId, requestId: request.requestId })
  const [detailsOpen, setDetailsOpen] = useState(false)

  if (request.toolName === 'question')
    return (
      <AskUserQuestionCard
        toolResponse={{
          id: request.toolCallId,
          toolCallId: request.toolCallId,
          arguments: request.input,
          status: 'pending',
          tool: { id: 'question', name: 'question', description: t('agent.askUserQuestion.title'), type: 'provider' }
        }}
      />
    )

  const copy = formatPermissionCopy(request, t)
  const hasTechnicalDetails = Boolean(request.inputPreview?.trim())

  return (
    <PermissionCard
      className="zen-session-permission"
      role="alert"
      data-tool-permission-card
      data-tool-call-id={request.toolCallId}>
      <CardHeader>
        <IconBadge aria-hidden="true">
          <ShieldAlert size={16} />
        </IconBadge>
        <CopyColumn>
          <CardTitle>{copy.title}</CardTitle>
          <CardDescription>{copy.description}</CardDescription>
          {copy.target && <TargetPill title={copy.target}>{copy.target}</TargetPill>}
        </CopyColumn>
      </CardHeader>

      {detailsOpen && hasTechnicalDetails && <TechnicalPreview>{request.inputPreview}</TechnicalPreview>}

      <CardFooter>
        {hasTechnicalDetails ? (
          <DetailsToggle
            type="button"
            aria-expanded={detailsOpen}
            onClick={() => setDetailsOpen((previous) => !previous)}>
            <span>{t('new_assistant.permission.technicalDetails')}</span>
            <ChevronDown size={13} style={{ transform: detailsOpen ? 'rotate(180deg)' : undefined }} />
          </DetailsToggle>
        ) : (
          <span />
        )}
        <ToolApprovalActions {...approval} confirmLabel={copy.confirmLabel} cancelLabel={copy.cancelLabel} />
      </CardFooter>
    </PermissionCard>
  )
}

/** Canonical confirmation tray pinned above the composer for all native permissions. */
export default function AgentSessionPermissions({ sessionId }: { sessionId: string }) {
  const requests: Record<string, ToolPermissionEntry> = useAppSelector((state) => state.toolPermissions?.requests ?? {})
  const pending = Object.values(requests)
    .filter((request) => request.status !== 'invoking' && request.toolCallId.startsWith(`${sessionId}:`))
    .sort((a, b) => a.createdAt - b.createdAt)
  if (!pending.length) return null
  return (
    <TrayWrapper data-session-permissions={sessionId}>
      <NarrowLayout reading>
        <CardStack>
          {pending.map((request) => (
            <SessionPermission key={request.requestId} request={request} />
          ))}
        </CardStack>
      </NarrowLayout>
    </TrayWrapper>
  )
}

const TrayWrapper = styled.div`
  max-height: 45vh;
  flex-shrink: 0;
  overflow-y: auto;
  padding: 6px 0 8px;
`

const CardStack = styled.div`
  display: flex;
  flex-direction: column;
  gap: 8px;
`

const PermissionCard = styled.div`
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px 14px;
  border-radius: var(--zen-radius-lg, 14px);
  border: 1px solid color-mix(in srgb, #d97706 28%, var(--zen-border));
  background: var(--zen-bg-elevated, var(--color-background-soft));
  box-shadow: var(--zen-shadow-sm, 0 4px 16px rgba(0, 0, 0, 0.06));
`

const CardHeader = styled.div`
  display: flex;
  align-items: flex-start;
  gap: 10px;
`

const IconBadge = styled.span`
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  border-radius: 9px;
  background: color-mix(in srgb, #d97706 13%, transparent);
  color: #d97706;
  margin-top: 1px;
`

const CopyColumn = styled.div`
  min-width: 0;
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 4px;
`

const CardTitle = styled.div`
  font-size: 13.5px;
  font-weight: 600;
  line-height: 1.4;
  color: var(--zen-text-1, var(--color-text-1));
`

const CardDescription = styled.div`
  font-size: 12.5px;
  line-height: 1.55;
  color: var(--zen-text-2, var(--color-text-2));
`

const TargetPill = styled.div`
  margin-top: 4px;
  padding: 4px 9px;
  border-radius: var(--zen-radius-sm, 7px);
  border: 1px solid var(--zen-border, var(--color-border));
  background: var(--zen-bg-subtle, var(--color-background));
  color: var(--zen-text-1, var(--color-text-1));
  font-size: 12px;
  line-height: 1.45;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 100%;
`

const TechnicalPreview = styled.pre`
  margin: 0;
  max-height: 140px;
  overflow: auto;
  white-space: pre-wrap;
  word-break: break-all;
  padding: 8px 10px;
  border-radius: var(--zen-radius-sm, 8px);
  border: 1px solid var(--zen-border, var(--color-border));
  background: var(--zen-code-bg, var(--color-background));
  color: var(--zen-text-2, var(--color-text-2));
  font-family: var(--code-font-family, monospace);
  font-size: 11.5px;
  line-height: 1.45;
`

const CardFooter = styled.div`
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
`

const DetailsToggle = styled.button`
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 4px;
  border: 0;
  background: transparent;
  color: var(--zen-text-3, var(--color-text-3));
  font-size: 12px;
  cursor: pointer;
  border-radius: 6px;
  transition: color 140ms ease;

  &:hover {
    color: var(--zen-text-1, var(--color-text-1));
  }

  svg {
    transition: transform 140ms ease;
  }
`
