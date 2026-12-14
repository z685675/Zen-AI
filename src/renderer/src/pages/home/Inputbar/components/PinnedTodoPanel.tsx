import { todoDisplayText } from '@renderer/store/messageBlock'
import { CheckCircle2, ChevronDown, Circle, Loader2, MinusCircle, X } from 'lucide-react'
import { useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import styled from 'styled-components'

import type { TodoItem } from '../../Messages/Tools/MessageAgentTools/types'
import { useActiveTodos } from '../hooks/useActiveTodos'

const statusLabels = {
  pending: 'agent.todo.status.pending',
  in_progress: 'agent.todo.status.in_progress',
  completed: 'agent.todo.status.completed',
  cancelled: 'agent.todo.status.cancelled'
} as const

function TodoStatusIcon({ status }: { status: TodoItem['status'] }) {
  switch (status) {
    case 'completed':
      return <CheckCircle2 size={14} aria-hidden className="text-(--color-status-success)" />
    case 'cancelled':
      return <MinusCircle size={14} aria-hidden className="text-(--color-text-3)" />
    case 'in_progress':
      return <Loader2 size={14} aria-hidden className="text-(--color-primary) motion-safe:animate-spin" />
    default:
      return <Circle size={14} aria-hidden className="text-(--color-text-3)" />
  }
}

export function PinnedTodoPanel({ topicId }: { topicId: string }) {
  const { t } = useTranslation()
  const plan = useActiveTodos(topicId)
  const listId = useId()
  const [dismissed, setDismissed] = useState<Record<string, string>>({})
  const [openKey, setOpenKey] = useState<string>()

  if (!plan || dismissed[topicId] === plan.blockId) return null

  const { todos, activeTodo, activeText, completedCount, cancelledCount, totalCount, turnId, blockId } = plan
  const settled = completedCount + cancelledCount
  const done = settled === totalCount
  const layoutKey = JSON.stringify([topicId, turnId, done ? 'done' : 'working'])
  const expanded = openKey === layoutKey
  const counts = { completed: completedCount, skipped: cancelledCount, total: totalCount }
  const summary = done
    ? t(cancelledCount ? 'agent.todo.panel.settled' : 'agent.todo.panel.completed', counts)
    : activeText || t('agent.todo.panel.title', counts)

  return (
    <Panel>
      <Header>
        <Toggle
          type="button"
          aria-controls={listId}
          aria-expanded={expanded}
          onClick={() => setOpenKey(expanded ? undefined : layoutKey)}>
          <ChevronDown size={15} aria-hidden data-expanded={expanded} />
          <TodoStatusIcon status={activeTodo?.status ?? (cancelledCount ? 'cancelled' : 'completed')} />
          <Summary title={summary} aria-live="polite">
            {summary}
          </Summary>
        </Toggle>
        <Progress
          role="progressbar"
          aria-label={t('agent.todo.panel.progress')}
          aria-valuetext={t(cancelledCount ? 'agent.todo.panel.progressWithSkipped' : 'agent.todo.panel.title', counts)}
          aria-valuemin={0}
          aria-valuenow={settled}
          aria-valuemax={totalCount}>
          <Fill
            $completedPercent={(100 * completedCount) / totalCount}
            $settledPercent={(100 * settled) / totalCount}
            $done={done && !cancelledCount}
          />
        </Progress>
        {!done && (
          <Ratio aria-hidden>
            {completedCount}/{totalCount}
          </Ratio>
        )}
        <Close
          type="button"
          aria-label={t('agent.todo.panel.dismiss')}
          onClick={() => setDismissed((previous) => ({ ...previous, [topicId]: blockId }))}>
          <X size={14} aria-hidden />
        </Close>
      </Header>
      <ListRegion id={listId} $expanded={expanded} aria-hidden={!expanded}>
        <List>
          {todos.map((todo, index) => (
            <Row
              key={todo.id ?? index}
              $active={todo.status === 'in_progress'}
              $muted={todo.status === 'cancelled' || todo.status === 'completed'}>
              <TodoStatusIcon status={todo.status} />
              <span className={todo.status === 'cancelled' ? 'line-through' : undefined}>{todoDisplayText(todo)}</span>
              <span className="sr-only">{t(statusLabels[todo.status])}</span>
            </Row>
          ))}
        </List>
      </ListRegion>
    </Panel>
  )
}

const Panel = styled.div`
  width: 100%;
  border: 1px solid color-mix(in srgb, var(--color-border) 88%, transparent);
  border-radius: 13px;
  background: color-mix(in srgb, var(--color-background-soft) 90%, transparent);
  backdrop-filter: blur(12px);
  box-shadow: 0 2px 10px rgba(0, 0, 0, 0.04);
  color: var(--color-text-1);
  overflow: hidden;
`

const Header = styled.div`
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 4px 8px;
`

const Toggle = styled.button`
  min-width: 0;
  flex: 1;
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 5px 6px;
  border-radius: 8px;
  font-size: 12.5px;
  font-weight: 500;
  text-align: start;
  cursor: pointer;
  transition: background-color 140ms ease;

  > svg { flex-shrink: 0; }
  > svg[data-expanded] {
    color: var(--color-text-3);
    transition: transform 160ms ease;
  }
  > svg[data-expanded='true'] { transform: rotate(180deg); }
  &:hover { background: var(--color-hover); }
`

const Summary = styled.span`
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
`

const Progress = styled.span`
  flex: 0 1 76px;
  min-width: 28px;
  height: 5px;
  border-radius: 999px;
  overflow: hidden;
  background: color-mix(in srgb, var(--color-border) 75%, transparent);
`

const Fill = styled.span<{ $completedPercent: number; $settledPercent: number; $done: boolean }>`
  display: block;
  height: 100%;
  border-radius: 999px;
  background: linear-gradient(
    to right,
    ${({ $done }) => ($done ? 'var(--color-status-success)' : 'var(--color-primary)')}
      ${({ $completedPercent }) => $completedPercent}%,
    var(--color-text-3) ${({ $completedPercent }) => $completedPercent}%,
    var(--color-text-3) ${({ $settledPercent }) => $settledPercent}%,
    transparent ${({ $settledPercent }) => $settledPercent}%
  );
  transition: background 200ms ease;
`

const Ratio = styled.span`
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--color-background-mute);
  color: var(--color-text-2);
  font-size: 11px;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
`

const Close = styled.button`
  display: grid;
  place-items: center;
  width: 24px;
  height: 24px;
  border-radius: 7px;
  color: var(--color-text-3);
  cursor: pointer;
  transition:
    background-color 140ms ease,
    color 140ms ease;
  &:hover {
    color: var(--color-text-1);
    background: var(--color-hover);
  }
`

const ListRegion = styled.div<{ $expanded: boolean }>`
  display: grid;
  grid-template-rows: ${({ $expanded }) => ($expanded ? '1fr' : '0fr')};
  transition: grid-template-rows 160ms ease;
  @media (prefers-reduced-motion: reduce) { transition: none; }
`

const List = styled.ul`
  min-height: 0;
  max-height: 200px;
  overflow-y: auto;
`

const Row = styled.li<{ $active: boolean; $muted: boolean }>`
  display: flex;
  align-items: baseline;
  gap: 8px;
  padding: 7px 14px;
  border-top: 1px solid color-mix(in srgb, var(--color-border) 70%, transparent);
  font-size: 12.5px;
  font-weight: ${({ $active }) => ($active ? 500 : 400)};
  background: ${({ $active }) =>
    $active ? 'color-mix(in srgb, var(--color-primary) 7%, transparent)' : 'transparent'};
  color: ${({ $muted }) => ($muted ? 'var(--color-text-3)' : 'var(--color-text-1)')};
  > svg { flex-shrink: 0; align-self: flex-start; margin-top: 2px; }
  > span { overflow-wrap: anywhere; }
`
