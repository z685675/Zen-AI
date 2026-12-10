import { useAgentWorkspace } from '@renderer/context/AgentWorkspaceProvider'
import { getContextTelemetry } from '@renderer/services/context/ContextTelemetryService'
import { EVENT_NAMES, EventEmitter } from '@renderer/services/EventService'
import type { ContextTelemetry } from '@renderer/types'
import {
  type Message,
  type MessageBlock,
  MessageBlockStatus,
  MessageBlockType,
  type ToolMessageBlock
} from '@renderer/types/newMessage'
import type { OpenCodeSubagentProgress } from '@shared/agents/opencodeSubagents'
import { memo, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import styled, { keyframes } from 'styled-components'

import { getToolDisplayInfo } from '../Tools/toolDisplay'

interface InlineLiveStatusProps {
  message: Message
  blocks: readonly MessageBlock[]
  subagents?: OpenCodeSubagentProgress[]
}

const ACTIVE_TOOL_STATUSES = new Set(['pending', 'invoking', 'streaming'])

function ensureEllipsis(text: string): string {
  const trimmed = text.trim()
  if (!trimmed) return trimmed
  return /[….]$/u.test(trimmed) ? trimmed : `${trimmed}…`
}

function formatElapsedSeconds(elapsedMs: number): string {
  const totalSeconds = Math.max(0, Math.floor(elapsedMs / 1000))
  if (totalSeconds < 60) return `${totalSeconds}s`
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return `${minutes}m ${String(seconds).padStart(2, '0')}s`
}

function isToolInFlight(block: ToolMessageBlock): boolean {
  const rawStatus = block.metadata?.rawMcpToolResponse?.status
  if (rawStatus) return ACTIVE_TOOL_STATUSES.has(rawStatus)
  return (
    block.status === MessageBlockStatus.PENDING ||
    block.status === MessageBlockStatus.PROCESSING ||
    block.status === MessageBlockStatus.STREAMING
  )
}

function InlineLiveStatus({ message, blocks, subagents = [] }: InlineLiveStatusProps) {
  const { t, i18n } = useTranslation()
  const workspace = useAgentWorkspace()
  const isZh = (i18n?.language ?? 'zh').toLowerCase().startsWith('zh')
  const [nativeStatus, setNativeStatus] = useState<string | undefined>(() =>
    workspace !== 'legacy' ? getContextTelemetry(message.topicId)?.detail : undefined
  )
  const fallbackStartRef = useRef<number>(Date.now())
  const [now, setNow] = useState<number>(Date.now)

  useEffect(() => {
    setNativeStatus(workspace !== 'legacy' ? getContextTelemetry(message.topicId)?.detail : undefined)
    if (workspace === 'legacy') return
    const unsubscribe = EventEmitter.on(EVENT_NAMES.CONTEXT_STATUS_UPDATED, (value: ContextTelemetry) => {
      if (value.conversationId === message.topicId) {
        setNativeStatus(value.detail)
      }
    })
    return () => unsubscribe()
  }, [message.topicId, workspace])

  const startedAt = useMemo(() => {
    const parsed = Date.parse(message.createdAt)
    return Number.isFinite(parsed) ? parsed : fallbackStartRef.current
  }, [message.createdAt])

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [])

  const statusLabel = useMemo(() => {
    if (nativeStatus?.trim()) {
      return ensureEllipsis(nativeStatus)
    }

    const activeTool = [...blocks]
      .reverse()
      .find((block): block is ToolMessageBlock => block.type === MessageBlockType.TOOL && isToolInFlight(block))

    if (activeTool) {
      const toolResponse = activeTool.metadata?.rawMcpToolResponse
      const tool = toolResponse?.tool
      const toolName = tool?.name ?? activeTool.toolName
      const mcpTool =
        tool && 'serverName' in tool && typeof tool.serverName === 'string'
          ? { name: tool.name, serverName: tool.serverName }
          : undefined
      const info = getToolDisplayInfo(toolName, mcpTool)
      if (info.activeLabel) {
        return ensureEllipsis(info.activeLabel)
      }
    }

    const activeSubagents = subagents.filter((task) =>
      ['running', 'queued', 'waiting_permission', 'waiting_answer'].includes(task.status)
    )
    if (activeSubagents.length > 0) {
      if (activeSubagents.some((task) => task.status === 'waiting_permission')) {
        return ensureEllipsis(t('nativeSubagents.waiting_permission'))
      }
      if (activeSubagents.some((task) => task.status === 'waiting_answer')) {
        return ensureEllipsis(t('nativeSubagents.waiting_answer'))
      }
      return isZh
        ? `正在并行协作处理（${activeSubagents.length} 个子任务）…`
        : `${t('nativeSubagents.title')} (${activeSubagents.length})…`
    }

    const lastBlock = blocks[blocks.length - 1]
    if (
      lastBlock?.type === MessageBlockType.THINKING &&
      (lastBlock.status === MessageBlockStatus.STREAMING || lastBlock.status === MessageBlockStatus.PROCESSING)
    ) {
      return isZh ? '正在深度思考…' : `${t('nativeActivity.thinking')}…`
    }

    const hasTools = blocks.some((block) => block.type === MessageBlockType.TOOL)
    if (hasTools) {
      return isZh ? '正在整理结果…' : 'Preparing response…'
    }

    return isZh ? '正在处理中…' : 'Working…'
  }, [blocks, isZh, nativeStatus, subagents, t])

  const elapsedMs = Math.max(0, now - startedAt)

  return (
    <StatusLine role="status" aria-live="polite" data-testid="inline-live-status">
      <PulseDot aria-hidden="true" />
      <ShimmerLabel>{statusLabel}</ShimmerLabel>
      {elapsedMs >= 1000 && <ElapsedTime aria-hidden="true">{formatElapsedSeconds(elapsedMs)}</ElapsedTime>}
    </StatusLine>
  )
}

export default memo(InlineLiveStatus)

const pulseHalo = keyframes`
  0%, 100% {
    transform: scale(0.92);
    box-shadow: 0 0 0 0 color-mix(in srgb, var(--color-primary) 42%, transparent);
    opacity: 0.85;
  }
  50% {
    transform: scale(1.06);
    box-shadow: 0 0 0 5px color-mix(in srgb, var(--color-primary) 0%, transparent);
    opacity: 1;
  }
`

const textShimmer = keyframes`
  0% {
    background-position: 180% 0;
  }
  100% {
    background-position: -80% 0;
  }
`

const StatusLine = styled.div`
  display: inline-flex;
  align-items: center;
  gap: 8px;
  margin-top: 10px;
  margin-bottom: 4px;
  min-height: 22px;
  max-width: 100%;
  user-select: none;
  pointer-events: none;
`

const PulseDot = styled.span`
  flex: none;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--color-primary);
  animation: ${pulseHalo} 1.8s cubic-bezier(0.4, 0, 0.6, 1) infinite;

  @media (prefers-reduced-motion: reduce) {
    animation: none;
  }
`

const ShimmerLabel = styled.span`
  font-size: 12.5px;
  font-weight: 500;
  line-height: 1.45;
  letter-spacing: 0.01em;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--zen-text-2);
  background: linear-gradient(
    90deg,
    var(--zen-text-3) 0%,
    var(--zen-text-2) 35%,
    var(--zen-text-1) 50%,
    var(--zen-text-2) 65%,
    var(--zen-text-3) 100%
  );
  background-size: 240% 100%;
  -webkit-background-clip: text;
  background-clip: text;
  -webkit-text-fill-color: transparent;
  animation: ${textShimmer} 2.4s linear infinite;

  @media (prefers-reduced-motion: reduce) {
    animation: none;
    background: none;
    -webkit-text-fill-color: currentColor;
  }
`

const ElapsedTime = styled.span`
  flex: none;
  font-family: var(--code-font-family);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  color: var(--zen-text-3);
  opacity: 0.85;
`
