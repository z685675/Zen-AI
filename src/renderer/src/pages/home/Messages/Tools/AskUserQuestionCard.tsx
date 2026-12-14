import { loggerService } from '@logger'
import { useAppDispatch, useAppSelector } from '@renderer/store'
import { selectPendingPermission, toolPermissionsActions } from '@renderer/store/toolPermissions'
import type { NormalToolResponse } from '@renderer/types'
import { cn } from '@renderer/utils'
import { Button, Checkbox, Input, Radio, Tag } from 'antd'
import { CheckCircle, CheckCircle2, ChevronDown, ChevronLeft, ChevronRight, HelpCircle, Send } from 'lucide-react'
import type { ReactNode } from 'react'
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { SkeletonValue } from './MessageAgentTools/GenericTools'
import { type AskUserQuestionItem, parseAskUserQuestionToolInput } from './MessageAgentTools/types'

const logger = loggerService.withContext('AskUserQuestionCard')

/** Special value used to indicate "Other" option with custom input */
const OTHER_OPTION_VALUE = '__other__'

// ==================== Sub Components ====================

interface CardHeaderProps {
  currentIndex: number
  totalQuestions: number
  extra?: ReactNode
  summary?: string
  collapsed: boolean
  bodyId: string
  onToggle: () => void
}

function CardHeader({ currentIndex, totalQuestions, extra, summary, collapsed, bodyId, onToggle }: CardHeaderProps) {
  const { t } = useTranslation()
  return (
    <button
      type="button"
      aria-expanded={!collapsed}
      aria-controls={bodyId}
      onClick={onToggle}
      className="-mx-2 -my-1 flex w-[calc(100%+1rem)] cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-start transition-colors hover:bg-(--color-hover)">
      <HelpCircle aria-hidden className="h-4.5 w-4.5 shrink-0 text-(--color-primary)" />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="font-semibold text-default-700 text-sm">{t('agent.askUserQuestion.title')}</span>
        {summary && <span className="truncate text-default-500 text-xs">{summary}</span>}
      </span>
      <span className="shrink-0 text-default-500 text-xs tabular-nums">
        <SkeletonValue value={totalQuestions > 0 ? `${currentIndex + 1} / ${totalQuestions}` : null} width="40px" />
        {extra}
      </span>
      <ChevronDown
        aria-hidden
        size={14}
        className={cn('shrink-0 text-default-400 motion-safe:transition-transform', !collapsed && 'rotate-180')}
      />
    </button>
  )
}

interface NavigationProps {
  showPrevious?: boolean
  isFirst: boolean
  onPrevious: () => void
  /** The right-side button (Next or Submit) */
  rightButton: ReactNode
}

function Navigation({ showPrevious = true, isFirst, onPrevious, rightButton }: NavigationProps) {
  const { t } = useTranslation()
  return (
    <div
      className={cn(
        'flex items-center border-default-200 border-t pt-3',
        showPrevious ? 'justify-between' : 'justify-end'
      )}>
      {showPrevious && (
        <Button icon={<ChevronLeft size={16} />} disabled={isFirst} onClick={onPrevious} className="flex items-center">
          {t('agent.askUserQuestion.previous')}
        </Button>
      )}
      {rightButton}
    </div>
  )
}

interface OptionItemProps {
  label: string
  description?: string
  isSelected: boolean
  /** The form control element (Radio or Checkbox) to render */
  control: ReactNode
  onClick?: () => void
  index?: number
}

function OptionItem({ label, description, isSelected, control, onClick, index }: OptionItemProps) {
  return (
    <div
      className={cn(
        'flex cursor-pointer items-start gap-2.5 rounded-lg border px-2.5 py-2 transition-all',
        'hover:border-(--color-primary) hover:bg-primary/10',
        isSelected ? 'border-(--color-primary) bg-primary/10 shadow-xs' : 'border-default-200 bg-default-50'
      )}
      onClick={(event) => {
        if (!(event.target instanceof Element) || !event.target.closest('label')) onClick?.()
      }}>
      {control}
      {index !== undefined && (
        <kbd
          className={cn(
            'grid h-5 min-w-5 shrink-0 place-items-center rounded-md border font-medium text-[11px] tabular-nums transition-colors',
            isSelected
              ? 'border-(--color-primary) bg-(--color-primary) text-white'
              : 'border-(--color-border) bg-(--color-background-mute) text-(--color-text-2)'
          )}>
          {index + 1}
        </kbd>
      )}
      <div className="min-w-0 flex-1">
        <div className={cn('text-sm', isSelected && 'font-medium')}>{label}</div>
        {description && <div className="mt-0.5 text-default-500 text-xs">{description}</div>}
      </div>
    </div>
  )
}

interface OptionsListProps {
  options: Array<{ label: string; description?: string }>
  selected: string[]
  hasCustomInput: boolean
  multiSelect?: boolean
  onSelect: (label: string, checked?: boolean) => void
  otherLabel: string
  allowCustom?: boolean
}

function OptionsList({
  options,
  selected,
  hasCustomInput,
  multiSelect,
  onSelect,
  otherLabel,
  allowCustom = true
}: OptionsListProps) {
  const renderOptionItem = (option: { label: string; description?: string }, index?: number) => {
    const isOther = index === undefined
    const label = isOther ? otherLabel : option.label
    const value = isOther ? OTHER_OPTION_VALUE : option.label
    const isSelected = isOther ? hasCustomInput : selected.includes(option.label)

    return (
      <OptionItem
        key={value}
        index={index}
        label={label}
        description={isOther ? undefined : option.description}
        isSelected={isSelected}
        control={
          multiSelect ? (
            <Checkbox
              aria-label={label}
              checked={isSelected}
              className="mt-0.5"
              onChange={(event) => onSelect(value, event.target.checked)}
            />
          ) : (
            <Radio aria-label={label} value={value} className="mt-0.5" />
          )
        }
        onClick={() => onSelect(value, multiSelect ? !isSelected : undefined)}
      />
    )
  }

  const optionItems = (
    <>
      {options.map((option, index) => renderOptionItem(option, index))}
      {allowCustom && renderOptionItem({ label: '' })}
    </>
  )

  return (
    <div className="max-h-64 space-y-2 overflow-y-auto">
      {multiSelect ? (
        optionItems
      ) : (
        <Radio.Group
          value={hasCustomInput ? OTHER_OPTION_VALUE : selected[0]}
          onChange={(e) => onSelect(e.target.value)}
          className="w-full">
          <div className="space-y-2">{optionItems}</div>
        </Radio.Group>
      )}
    </div>
  )
}

// ==================== Completed Mode Content ====================

interface CompletedContentProps {
  question: AskUserQuestionItem
  answer?: string
}

function CompletedContent({ question, answer }: CompletedContentProps) {
  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2">
        <Tag color={answer ? 'processing' : 'default'} className="m-0">
          <SkeletonValue value={question?.header} width="60px" />
        </Tag>
        {answer && <CheckCircle2 className="h-4 w-4 text-(--color-primary)" />}
      </div>
      <div className="text-default-700 text-sm">
        <SkeletonValue value={question?.question} width="100%" />
      </div>
      {answer && (
        <div className="flex items-center gap-2 rounded-lg border border-primary/30 bg-primary/10 p-2">
          <CheckCircle2 className="h-4 w-4 shrink-0 text-(--color-primary)" />
          <span className="text-(--color-primary) text-sm">{answer}</span>
        </div>
      )}
    </div>
  )
}

// ==================== Pending Mode Content ====================

interface PendingContentProps {
  question: AskUserQuestionItem
  selected: string[]
  hasCustomInput: boolean
  customInputValue: string
  isAnswered: boolean
  /**
   * Unified handler for option selection.
   * - Single-select: onSelect(label) - replaces current selection
   * - Multi-select: onSelect(label, checked) - adds/removes from selection
   */
  onSelect: (label: string, checked?: boolean) => void
  onCustomInputChange: (value: string) => void
}

function PendingContent({
  question,
  selected,
  hasCustomInput,
  customInputValue,
  isAnswered,
  onSelect,
  onCustomInputChange
}: PendingContentProps) {
  const { t } = useTranslation()

  return (
    <div className="space-y-3">
      {/* Header Tag */}
      <div className="flex items-center gap-2">
        <Tag color="processing" className="m-0">
          <SkeletonValue value={question?.header} width="60px" />
        </Tag>
        {question?.multiSelect && (
          <Tag color="processing" className="m-0">
            {t('agent.askUserQuestion.multiSelect')}
          </Tag>
        )}
        {isAnswered && <CheckCircle className="h-4 w-4 text-(--color-primary)" />}
      </div>

      {/* Question */}
      <div className="font-medium text-default-700 text-sm">
        <SkeletonValue value={question?.question} width="100%" />
      </div>

      {/* Options */}
      {question?.options ? (
        <OptionsList
          options={question.options}
          selected={selected}
          hasCustomInput={hasCustomInput}
          multiSelect={question.multiSelect}
          onSelect={onSelect}
          otherLabel={t('agent.askUserQuestion.other')}
          allowCustom={question.allowCustom}
        />
      ) : (
        <div className="space-y-2">
          <SkeletonValue value={null} width="100%" />
          <SkeletonValue value={null} width="100%" />
        </div>
      )}

      {/* Custom input field */}
      {hasCustomInput && (
        <Input
          className="mt-2"
          placeholder={t('agent.askUserQuestion.customPlaceholder')}
          value={customInputValue}
          onChange={(e) => onCustomInputChange(e.target.value)}
          autoFocus
        />
      )}
    </div>
  )
}

// ==================== Main Component ====================
export function AskUserQuestionCard({ toolResponse }: { toolResponse: NormalToolResponse }) {
  const { t } = useTranslation()
  const dispatch = useAppDispatch()
  const request = useAppSelector((state) => selectPendingPermission(state.toolPermissions, toolResponse.toolCallId))

  const isPending =
    toolResponse.status === 'pending' &&
    !!request &&
    ['pending', 'submitting-allow', 'submitting-deny'].includes(request.status)

  // Parse from available sources - prefer request.input when pending, fall back to toolResponse.arguments
  const { questions, answers } = useMemo(() => {
    const source = isPending ? request.input : (request?.resolvedInput ?? toolResponse.arguments)
    const parsed = parseAskUserQuestionToolInput(source)

    // Debug: log data source
    if (!parsed?.questions?.length) {
      logger.debug('AskUserQuestion: no questions parsed', {
        isPending,
        status: toolResponse.status,
        hasRequestInput: !!request?.input,
        hasArguments: !!toolResponse.arguments,
        source
      })
    }

    return {
      questions: parsed?.questions ?? [],
      answers: parsed?.answers ?? {}
    }
  }, [isPending, request?.input, request?.resolvedInput, toolResponse.arguments, toolResponse.status])

  const [currentIndex, setCurrentIndex] = useState(0)
  // Use question index as key to avoid collision when questions have identical text
  const [selectedAnswers, setSelectedAnswers] = useState<Record<number, string[]>>({})
  const [customInputs, setCustomInputs] = useState<Record<number, string>>({})
  const [showCustomInput, setShowCustomInput] = useState<Record<number, boolean>>({})
  const [submittedAnswers, setSubmittedAnswers] = useState<Record<string, string>>({})
  const [collapsed, setCollapsed] = useState(false)
  const cardRef = useRef<HTMLDivElement>(null)
  const responding = useRef(false)
  const bodyId = useId()

  const displayAnswers = Object.keys(answers).length > 0 ? answers : submittedAnswers

  const isSubmitting = request?.status === 'submitting-allow'
  const currentQuestion = questions[currentIndex]
  const totalQuestions = questions.length
  const isFirstQuestion = currentIndex === 0
  const isLastQuestion = currentIndex === totalQuestions - 1

  const isCurrentAnswered = useMemo(() => {
    if (!currentQuestion) return false
    const selected = selectedAnswers[currentIndex] ?? []
    const custom = customInputs[currentIndex]?.trim()
    return selected.length > 0 || (showCustomInput[currentIndex] && !!custom)
  }, [currentQuestion, currentIndex, selectedAnswers, customInputs, showCustomInput])

  const allAnswered = useMemo(() => {
    return questions.every((_, idx) => {
      const selected = selectedAnswers[idx] ?? []
      const custom = customInputs[idx]?.trim()
      return selected.length > 0 || (showCustomInput[idx] && custom)
    })
  }, [questions, selectedAnswers, customInputs, showCustomInput])

  const handleSelect = useCallback(
    (questionIndex: number, label: string, checked?: boolean) => {
      const isMulti = questions[questionIndex]?.multiSelect

      if (label === OTHER_OPTION_VALUE) {
        const showOther = checked ?? true
        setShowCustomInput((prev) => ({ ...prev, [questionIndex]: showOther }))
        if (!showOther) setCustomInputs((prev) => ({ ...prev, [questionIndex]: '' }))
        if (!isMulti) setSelectedAnswers((prev) => ({ ...prev, [questionIndex]: [] }))
        return
      }

      if (isMulti) {
        setSelectedAnswers((prev) => {
          const current = prev[questionIndex] ?? []
          return checked
            ? { ...prev, [questionIndex]: [...current, label] }
            : { ...prev, [questionIndex]: current.filter((l) => l !== label) }
        })
      } else {
        setShowCustomInput((prev) => ({ ...prev, [questionIndex]: false }))
        setSelectedAnswers((prev) => ({ ...prev, [questionIndex]: [label] }))
        setCustomInputs((prev) => ({ ...prev, [questionIndex]: '' }))
      }
    },
    [questions]
  )

  const handlePrevious = useCallback(() => {
    if (!isFirstQuestion) setCurrentIndex((prev) => prev - 1)
  }, [isFirstQuestion])

  const handleNext = useCallback(() => {
    if (!isLastQuestion) setCurrentIndex((prev) => prev + 1)
  }, [isLastQuestion])

  const handleSubmit = useCallback(async () => {
    if (request?.status !== 'pending' || !allAnswered || !questions.length || responding.current) return
    responding.current = true

    const collectedAnswers: Record<string, string> = {}
    const nativeAnswers: string[][] = []
    questions.forEach((q, idx) => {
      const selected = selectedAnswers[idx] ?? []
      const custom = customInputs[idx]?.trim()
      nativeAnswers.push(showCustomInput[idx] && custom ? (q.multiSelect ? [...selected, custom] : [custom]) : selected)

      if (showCustomInput[idx] && custom) {
        collectedAnswers[q.question] = q.multiSelect && selected.length > 0 ? [...selected, custom].join(', ') : custom
      } else if (selected.length > 0) {
        collectedAnswers[q.question] = selected.join(', ')
      }
    })

    setSubmittedAnswers(collectedAnswers)
    dispatch(toolPermissionsActions.submissionSent({ requestId: request.requestId, behavior: 'allow' }))

    try {
      const response = await window.api.agentTools.respondToPermission({
        requestId: request.requestId,
        behavior: 'allow' as const,
        updatedInput: {
          ...request.input,
          answers: collectedAnswers,
          ...(request.toolName === 'question' ? { nativeAnswers } : {})
        }
      })

      if (!response?.success) throw new Error('Response rejected by main process')
    } catch (error) {
      logger.error('Failed to submit AskUserQuestion answers', { error })
      window.toast?.error?.(t('agent.toolPermission.error.sendFailed'))
      dispatch(toolPermissionsActions.submissionFailed({ requestId: request.requestId }))
    } finally {
      responding.current = false
    }
  }, [allAnswered, dispatch, request, questions, selectedAnswers, customInputs, showCustomInput, t])

  const handleDismiss = async () => {
    if (request?.status !== 'pending' || responding.current) return
    responding.current = true
    dispatch(toolPermissionsActions.submissionSent({ requestId: request.requestId, behavior: 'deny' }))
    try {
      const response = await window.api.agentTools.respondToPermission({
        requestId: request.requestId,
        behavior: 'deny',
        message:
          'User dismissed the clarification. Continue with available information and disclose any necessary assumptions.'
      })
      if (!response?.success) throw new Error('Response rejected by main process')
    } catch (error) {
      logger.error('Failed to dismiss question', { error })
      dispatch(toolPermissionsActions.submissionFailed({ requestId: request.requestId }))
      window.toast?.error?.(t('agent.toolPermission.error.sendFailed'))
    } finally {
      responding.current = false
    }
  }

  useEffect(() => {
    if (!isPending || request?.status !== 'pending' || !currentQuestion) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.repeat ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey
      )
        return
      const target = event.target instanceof Element ? event.target : document.activeElement
      if (
        target?.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"]')
      )
        return
      const pendingCards = document.querySelectorAll('[data-question-shortcuts]')
      const owner = target?.closest('[data-question-shortcuts]') ?? pendingCards.item(pendingCards.length - 1)
      if (owner !== cardRef.current) return

      if (/^[1-9]$/.test(event.key)) {
        const option = currentQuestion.options[Number(event.key) - 1]
        if (!option) return
        event.preventDefault()
        handleSelect(currentIndex, option.label, !(selectedAnswers[currentIndex] ?? []).includes(option.label))
      } else if (event.key === 'Enter' && isCurrentAnswered) {
        const action = target?.closest('button, a[href], [role="button"]')
        if (action && action.getAttribute('aria-controls') !== bodyId) return
        if (isLastQuestion && !allAnswered) return
        event.preventDefault()
        if (isLastQuestion) void handleSubmit()
        else handleNext()
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [
    allAnswered,
    bodyId,
    currentIndex,
    currentQuestion,
    handleNext,
    handleSelect,
    handleSubmit,
    isCurrentAnswered,
    isLastQuestion,
    isPending,
    request?.status,
    selectedAnswers
  ])

  if (isPending && (questions.length === 0 || !currentQuestion)) {
    return (
      <div className="rounded-xl border border-default-200 bg-default-100 px-4 py-3 text-default-500 text-sm">
        {t('agent.toolPermission.waiting')}
      </div>
    )
  }

  const answeredCount = Object.keys(displayAnswers).length
  const currentAnswer = currentQuestion ? displayAnswers[currentQuestion.question] : undefined
  const selectedSummary = [
    ...(selectedAnswers[currentIndex] ?? []),
    showCustomInput[currentIndex] ? customInputs[currentIndex]?.trim() : undefined
  ]
    .filter(Boolean)
    .join(', ')

  const submitButton = (
    <Button
      type="primary"
      icon={<Send size={16} />}
      loading={isSubmitting}
      disabled={!allAnswered || isSubmitting || request?.status !== 'pending'}
      onClick={handleSubmit}>
      {t('agent.askUserQuestion.submit')}
    </Button>
  )

  function renderRightButton(): ReactNode {
    if (isPending && isLastQuestion) {
      return submitButton
    }
    if (isPending) {
      return (
        <Button
          type="primary"
          disabled={!isCurrentAnswered}
          onClick={handleNext}
          iconPosition="end"
          icon={<ChevronRight size={16} />}>
          {t('agent.askUserQuestion.next')}
        </Button>
      )
    }
    return (
      <Button
        disabled={isLastQuestion}
        onClick={handleNext}
        className="flex items-center"
        iconPosition="end"
        icon={<ChevronRight size={16} />}>
        {t('agent.askUserQuestion.next')}
      </Button>
    )
  }

  return (
    <div
      ref={cardRef}
      data-question-shortcuts={isPending && request?.status === 'pending' ? '' : undefined}
      className="w-full max-w-xl rounded-xl border border-default-200 bg-default-100 px-4 py-3 shadow-sm">
      <div className="flex flex-col gap-3">
        <CardHeader
          currentIndex={currentIndex}
          totalQuestions={totalQuestions}
          collapsed={collapsed}
          bodyId={bodyId}
          onToggle={() => setCollapsed((previous) => !previous)}
          summary={
            collapsed
              ? isPending
                ? selectedSummary || t('agent.askUserQuestion.pendingSummary')
                : currentAnswer
              : undefined
          }
          extra={
            !isPending && answeredCount > 0 ? ` · ${answeredCount} ${t('agent.askUserQuestion.answered')}` : undefined
          }
        />
        <div id={bodyId} hidden={collapsed} className={cn(!collapsed && 'flex flex-col gap-3')}>
          {isPending && toolResponse.tool.name === 'question' && (
            <Button size="small" className="self-end" disabled={request?.status !== 'pending'} onClick={handleDismiss}>
              {t('common.cancel')}
            </Button>
          )}

          {isPending ? (
            <PendingContent
              question={currentQuestion}
              selected={selectedAnswers[currentIndex] ?? []}
              hasCustomInput={showCustomInput[currentIndex] ?? false}
              customInputValue={customInputs[currentIndex] ?? ''}
              isAnswered={isCurrentAnswered}
              onSelect={(label, checked) => handleSelect(currentIndex, label, checked)}
              onCustomInputChange={(value) => setCustomInputs((prev) => ({ ...prev, [currentIndex]: value }))}
            />
          ) : (
            <CompletedContent question={currentQuestion} answer={currentAnswer} />
          )}

          {(totalQuestions > 1 || isPending) && (
            <Navigation
              showPrevious={totalQuestions > 1}
              isFirst={isFirstQuestion}
              onPrevious={handlePrevious}
              rightButton={renderRightButton()}
            />
          )}
        </div>
      </div>
    </div>
  )
}

export default AskUserQuestionCard
