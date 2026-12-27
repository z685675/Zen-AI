import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import path from 'node:path'

import { loggerService } from '@logger'
import { touchAssistantMcpContext } from '@main/apiServer/routes/assistant-mcp'
import { touchBrowserMcpContext } from '@main/apiServer/routes/browser-mcp'
import { beginDesktopMcpTurn, touchDesktopMcpContext } from '@main/apiServer/routes/desktop-mcp'
import { validateModelId } from '@main/apiServer/utils'
import { DESKTOP_APPROVAL_TOOLS } from '@main/mcpServers/desktop/toolFilter'
import { recordMainDiagnostic } from '@main/services/DiagnosticEvidenceService'
import { getVisionOcrAuthorizationGeneration } from '@main/services/vision/visionOcrLifecycle'
import { t } from '@main/utils/locales'
import type { OpenCodeUsageObservation } from '@shared/agents/opencodeDiagnostics'
import { getOpenCodeAgentMode } from '@shared/agents/opencodeMode'
import { isOpenCodeInternalProgress } from '@shared/agents/opencodeProgress'
import { AGENT_HUMAN_WAIT_TIMEOUT_MS, AGENT_INACTIVITY_TIMEOUT_MS } from '@shared/agents/taskDeadline'
import { diagnosticText, sanitizeDiagnostic } from '@shared/diagnostics'
import { shouldShowModelDailyQuotaNotice } from '@shared/utils/modelDailyQuotaTurn'
import type { GetAgentSessionResponse } from '@types'
import type { TextStreamPart } from 'ai'

import { assertCurrent } from '../../../accountScope'
import type { AgentServiceInterface, AgentStream, AgentThinkingOptions } from '../../interfaces/AgentStreamInterface'
import { admitRoot, beginRoot, bindNativeMessage, watchTurnAuthorization } from '../../turnContext'
import { automationInstructions, getAutomationProfile } from '../automation/profile'
import { failAgentStreamBeforeStart } from '../claudecode/preflight'
import { promptForToolApproval } from '../claudecode/tool-permissions'
import { openCodeCompactionFailure } from './compactionGuard'
import { OPENCODE_VERSION } from './config'
import { resolveOpenCodeContext } from './context'
import { prepareOpenCodeInput } from './inputMaterial'
import {
  getOpenCodeSharedInstructions,
  getOpenCodeTurnRouting,
  matchesPptxDelivery,
  SCREEN_QUERY_AGENT
} from './instructions'
import { isNativePermissionRejection, OpenCodeLoopRecovery } from './loopRecovery'
import { OpenCodePerformance } from './performance'
import { permissionTool, watchOpenCodePermissions } from './permissions'
import { prepareOpenCodeRuntime } from './prepare'
import { type OpenCodeProcess } from './process'
import { nativeError, type NativeForm, type NativePermission, type OpenCodeEvent, subagentJob } from './protocol'
import { answerOpenCodeQuestion, questionCall } from './questions'
import { beginRecovery } from './recoveredOutputs'
import { OpenCodeSubagents } from './subagents'
import { createTaskDeadline } from './taskDeadline'
import { type NativeMessage, OpenCodeStreamState, toolStage } from './transform'
import { newOpenCodeMessageId, OpenCodeTurnInput } from './turnInput'
import { OpenCodeUsageTotals } from './usageObservation'

const logger = loggerService.withContext('OpenCodeService')
type Chunk = TextStreamPart<Record<string, any>>

export default class OpenCodeService implements AgentServiceInterface {
  async invoke(
    prompt: string,
    session: GetAgentSessionResponse,
    abortController: AbortController,
    _lastAgentSessionId?: string,
    thinkingOptions?: AgentThinkingOptions,
    images?: Array<{ data: string; media_type: string }>
  ): Promise<AgentStream> {
    const stream = new EventEmitter() as AgentStream
    if (!session.accessible_paths[0])
      return failAgentStreamBeforeStart(stream, new Error('No accessible workspace for new assistant'))
    const turn = thinkingOptions?.turn ?? admitRoot(session.id, abortController.signal)
    const visionAuthorizationGeneration = getVisionOcrAuthorizationGeneration()
    const modelInfo = await validateModelId(session.model)
    if (!modelInfo.valid || !modelInfo.provider || !modelInfo.modelId)
      return failAgentStreamBeforeStart(
        stream,
        new Error('Selected model is unavailable; configure a valid Provider/model')
      )
    const provider = modelInfo.provider
    // Preparation starts after listeners are attached; cancellation remains
    // effective while the native process/MCP inventory is being initialized.
    stream.settled = new Promise<void>((ready) => setImmediate(ready))
      .then(() =>
        this.run(
          stream,
          prompt,
          session,
          provider,
          modelInfo.modelId!,
          abortController,
          visionAuthorizationGeneration,
          { ...thinkingOptions, turn },
          images
        )
      )
      .catch((error) => {
        stream.emit('data', { type: 'error', error })
      })
    return stream
  }

  private async run(
    stream: AgentStream,
    prompt: string,
    session: GetAgentSessionResponse,
    provider: NonNullable<Awaited<ReturnType<typeof validateModelId>>['provider']>,
    modelId: string,
    abortController: AbortController,
    visionAuthorizationGeneration: number,
    options?: AgentThinkingOptions,
    images?: Array<{ data: string; media_type: string }>
  ) {
    let observedClose = false
    const signal = abortController.signal
    const eventController = new AbortController()
    const permissionSignal = AbortSignal.any([signal, eventController.signal])
    let recovery: Awaited<ReturnType<typeof beginRecovery>>
    let runtime: OpenCodeProcess | undefined
    let turnInput: OpenCodeTurnInput | undefined
    let subagents: OpenCodeSubagents | undefined
    let nativeId: string | undefined
    let completed = false
    let hasReplyText = false
    let permissions = 0
    let activeQuestions = 0
    let admissionError: unknown
    let permissionError: unknown
    let transportFailure: Record<string, unknown> | undefined
    let admitted = false
    let observedBusy = false
    const startedAt = performance.now()
    const timing = new OpenCodePerformance()
    const usageTotals = new OpenCodeUsageTotals()
    let firstOutputRecorded = false
    let stopPermissionWatcher: (() => void) | undefined
    const unfinishedTools = new Set<string>()
    let currentStatus: string | undefined
    let compacting = false
    let compactionFailure: NativeMessage['error']
    let steps = 0
    let lastContextProgressLog: number | undefined
    let contextProgressCharacters = 0
    const pendingPermissions = new Set<string>()
    const pendingQuestions = new Set<string>()
    const approvalControllers = new Map<string, AbortController>()
    const permissionTasks = new Set<Promise<void>>()
    const loopRecovery = new OpenCodeLoopRecovery()
    const deadline = createTaskDeadline((kind) =>
      abortController.abort(
        Object.assign(
          new Error(
            kind === 'human-wait'
              ? 'Waiting for user action exceeded the 30 minute safety limit; saved task state was preserved'
              : 'New assistant made no meaningful progress for 15 minutes; saved task state was preserved'
          ),
          {
            code: kind === 'human-wait' ? 'agent_human_wait_timeout' : 'agent_inactivity_timeout',
            zenFailureStage: 'local-task-deadline',
            timeoutMs: kind === 'human-wait' ? AGENT_HUMAN_WAIT_TIMEOUT_MS : AGENT_INACTIVITY_TIMEOUT_MS,
            phase: currentStatus,
            progressEvidence: timing.snapshot('failed').activity
          }
        )
      )
    )
    const browserWaits = new Set<string>()
    const emit = (chunk: Chunk) => {
      if (chunk.type === 'text-delta' && chunk.text.trim()) hasReplyText = true
      if (chunk.type === 'tool-call' || chunk.type === 'tool-result' || chunk.type === 'tool-error') {
        const metadata = chunk.providerMetadata?.opencode as
          | {
              toolStartedAt?: number
              toolFinishedAt?: number
              toolExitCode?: number | null
              nativeToolName?: string
              nativeToolCallId?: string
            }
          | undefined
        if (chunk.type === 'tool-call')
          runtime?.observeToolArguments?.(
            chunk.toolCallId,
            metadata?.nativeToolName ?? chunk.toolName,
            chunk.input,
            metadata?.nativeToolCallId
          )
        if (metadata?.toolStartedAt !== undefined)
          recordMainDiagnostic(options?.diagnosticId, 'runtime', 'native-tool-timing', {
            runtime: 'opencode',
            toolName: chunk.toolName,
            toolCallId: chunk.toolCallId,
            phase: chunk.type,
            ...(metadata.toolExitCode === undefined ? {} : { exitCode: metadata.toolExitCode }),
            nativeStartedAt: new Date(metadata.toolStartedAt).toISOString(),
            ...(metadata.toolFinishedAt === undefined
              ? {}
              : {
                  nativeFinishedAt: new Date(metadata.toolFinishedAt).toISOString(),
                  nativeDurationMs: Math.max(0, metadata.toolFinishedAt - metadata.toolStartedAt)
                }),
            observationDelayMs: Math.max(0, Date.now() - (metadata.toolFinishedAt ?? metadata.toolStartedAt))
          })
      }
      if (chunk.type === 'raw' && isOpenCodeInternalProgress(chunk.rawValue)) {
        deadline.progress()
        contextProgressCharacters += chunk.rawValue.characters
        const now = performance.now()
        if (
          lastContextProgressLog === undefined ||
          now - lastContextProgressLog >= 10_000 ||
          chunk.rawValue.kind === 'completed'
        ) {
          lastContextProgressLog = now
          recordMainDiagnostic(options?.diagnosticId, 'runtime', 'context-progress', {
            runtime: 'opencode',
            kind: chunk.rawValue.kind,
            characters: contextProgressCharacters,
            elapsedMs: Math.round(now - startedAt)
          })
        }
      }
      if (
        chunk.type === 'tool-call' ||
        chunk.type === 'tool-result' ||
        chunk.type === 'tool-error' ||
        ((chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') && chunk.text.length > 0)
      )
        deadline.progress()
      if (chunk.type === 'tool-call' && /(?:read|ocr_file)/.test(chunk.toolName)) recovery?.markRead(chunk.input)
      if (chunk.type === 'tool-call') unfinishedTools.add(chunk.toolCallId)
      else if (chunk.type === 'tool-result' || chunk.type === 'tool-error') unfinishedTools.delete(chunk.toolCallId)
      if (
        chunk.type === 'tool-call' &&
        chunk.toolName.includes('browser') &&
        chunk.toolName.includes('wait_for_user')
      ) {
        browserWaits.add(chunk.toolCallId)
        deadline.wait(`browser:${chunk.toolCallId}`)
      } else if (
        (chunk.type === 'tool-result' || chunk.type === 'tool-error') &&
        browserWaits.delete(chunk.toolCallId)
      ) {
        deadline.continue(`browser:${chunk.toolCallId}`)
      }
      return stream.emit('data', { type: 'chunk', chunk })
    }
    const publishDiagnostics = (outcome: 'completed' | 'failed' | 'cancelled') => {
      const snapshot = usageTotals.snapshot(provider.id, modelId, timing.snapshot(outcome))
      emit({ type: 'raw', rawValue: { type: 'opencode_diagnostics', diagnostics: snapshot } })
      return snapshot
    }
    const status = (value: string) => {
      // Native busy updates describe activity, not completion of the summary.
      if (compacting && (value === 'busy' || value === 'waiting_model')) value = 'compacting'
      if (permissions > 0 && ['busy', 'waiting_model', 'compacting', 'waiting_permission'].includes(value))
        value = activeQuestions > 0 ? 'waiting_answer' : 'waiting_permission'
      if (value === currentStatus) return
      currentStatus = value
      timing.changeStage(value)
      recordMainDiagnostic(options?.diagnosticId, 'runtime', 'task-stage', {
        runtime: 'opencode',
        stage: value,
        elapsedMs: Math.round(performance.now() - startedAt)
      })
      emit({ type: 'raw', rawValue: { type: 'opencode_status', status: value, runtime_id: 'opencode' } })
    }
    const stage = (value: string) => {
      if (!permissions && !activeQuestions && !compacting && !signal.aborted && !completed) status(value)
    }
    const cancel = () => {
      eventController.abort(signal.reason)
      runtime?.stop(signal.reason instanceof Error ? 'task-aborted' : 'user-cancelled')
    }
    const unwatch = watchTurnAuthorization(session.id, abortController)
    signal.addEventListener('abort', cancel, { once: true })
    const retryStarted = { at: 0 }
    let retryTimeout: ReturnType<typeof setTimeout> | undefined
    const clearRetryBudget = () => {
      clearTimeout(retryTimeout)
      retryTimeout = undefined
      retryStarted.at = 0
    }
    let desktopTurn: ReturnType<typeof beginDesktopMcpTurn>
    const heartbeat = setInterval(() => {
      try {
        runtime?.renewCapabilities?.()
      } catch {
        runtime?.stop('authorization-expired')
      }
      touchAssistantMcpContext(session.id)
      touchBrowserMcpContext(session.id)
      touchDesktopMcpContext(session.id)
    }, 60_000)
    try {
      signal.throwIfAborted()
      status('connecting')
      recordMainDiagnostic(options?.diagnosticId, 'runtime', 'transport-config', {
        runtime: 'opencode',
        version: OPENCODE_VERSION,
        apiHost: provider.apiHost,
        providerId: provider.id,
        modelId,
        transport: 'opencode-native-provider',
        toolArgumentAuditVersion: 1,
        loopRecoveryVersion: 1
      })
      let { usableInput } = resolveOpenCodeContext(
        provider.models.find((model) => model.id === modelId) ?? { id: modelId }
      )
      if (options?.turn) assertCurrent(options.turn.stamp)
      runtime = await prepareOpenCodeRuntime(session, signal, {
        provider,
        modelId,
        visionAuthorizationGeneration,
        effort: options?.effort,
        diagnosticId: options?.diagnosticId,
        onStarting: () => status('starting'),
        onInputBudget: (tokens) => {
          usableInput = tokens
        }
      })
      timing.preparationMs = performance.now() - startedAt
      deadline.progress()
      runtime.setDiagnosticOperation(options?.diagnosticId, signal)
      const verifiedPptx = new Set<string>()
      const build =
        !getAutomationProfile(session) && getOpenCodeAgentMode(session.configuration?.permission_mode) === 'build'
      if (build)
        runtime.setDeliveryListener?.(({ files, final, htmlExport }) => {
          if (signal.aborted || !files.length) return
          if (htmlExport)
            for (const file of files) {
              if (file.format === 'pptx' && file.verified) verifiedPptx.add(file.path)
            }
          // Only trusted MCP receipts reach here. Never inspect Code Mode stdout for paths.
          const toolCallId = 'delivery:' + randomUUID()
          const toolName = 'mcp__assistant__present_files'
          const input = { file_paths: files.map((file) => file.path), ...(final ? { final: true } : {}) }
          emit({ type: 'tool-call', toolCallId, toolName, input })
          emit({
            type: 'tool-result',
            toolCallId,
            toolName,
            input,
            output: { status: 'ready', files, ...(final ? { final: true } : {}) }
          })
        })
      runtime.setProgressListener((event, details) => {
        if (event === 'product-stage' && typeof details.stage === 'string') {
          stage(details.stage)
          return
        }
        if (event === 'usage-observed') usageTotals.observe(details as unknown as OpenCodeUsageObservation)
        timing.transport(event, details)
        if (event === 'tool-input-progress' && typeof details.characters === 'number' && details.characters > 0)
          deadline.progress()
        // Only keep the latest attempt's evidence. A recovered request must not
        // turn a later tool/server failure into a stale local network diagnosis.
        if (
          [
            'quota-check-started',
            'quota-check-complete',
            'request-started',
            'headers-received',
            'body-complete'
          ].includes(event)
        )
          transportFailure = undefined
        else if (event === 'failed' || event === 'quota-refused')
          transportFailure = sanitizeDiagnostic(details) as Record<string, unknown>
        if (event === 'request-started' && currentStatus !== 'compacting' && currentStatus !== 'waiting_permission')
          status('waiting_model')
      })
      status('restoring')
      nativeId = await runtime.session(signal, async (id) => {
        const { continueOpenCodeV1 } = await import('./upgrade')
        await continueOpenCodeV1(session, runtime!, id, usableInput, signal)
      })
      const observeNested = (id: string, index: number, tool: string, input: unknown) => {
        runtime?.observeNestedToolArguments?.(id, index, tool, input)
        if (/(?:read|ocr_file)/.test(tool)) recovery?.markRead(input)
        stage(toolStage(tool, input))
      }
      subagents = new OpenCodeSubagents(
        runtime.client,
        nativeId,
        session.id,
        signal,
        (tasks) => emit({ type: 'raw', rawValue: { type: 'opencode_subagents', tasks } }),
        observeNested
      )
      deadline.progress()
      stream.sdkSessionId = nativeId
      emit({ type: 'start' })
      emit({ type: 'raw', rawValue: { type: 'init', session_id: nativeId, runtime_id: 'opencode' } })
      const [existing, nativeSession] = await Promise.all([
        runtime.client.messages(nativeId, signal),
        runtime.client.getSession(nativeId, signal)
      ])
      const state = new OpenCodeStreamState(
        nativeId,
        session.id,
        new Set(existing.map((item) => item.info.id)),
        observeNested,
        nativeSession.tokens,
        stage
      )

      let iterator = runtime.client.events(AbortSignal.any([signal, eventController.signal]))
      // Do not submit a task until the event channel is ready.
      const first = await iterator.next()
      if (first.done || first.value.type !== 'server.connected')
        throw new Error('OpenCode event stream handshake failed')
      const messageId = newOpenCodeMessageId()
      if (!options?.turn) throw Error('Missing trusted turn admission')
      const turn = beginRoot(options.turn, runtime.scope, signal)
      bindNativeMessage(turn, nativeId, messageId)
      await runtime.beginTurn(turn)
      if (build) runtime.beginVisionOcrTurn?.(prompt, signal)
      if (!getAutomationProfile(session) && getOpenCodeAgentMode(session.configuration?.permission_mode) !== 'plan')
        runtime.beginFileChanges?.(messageId, session.accessible_paths, signal)
      desktopTurn = beginDesktopMcpTurn(session.id, signal)
      emit({ type: 'raw', rawValue: { type: 'opencode_turn', user_message_id: messageId, session_id: nativeId } })
      if (build && runtime.directory) recovery = await beginRecovery(runtime.directory, prompt)
      let routing = getOpenCodeTurnRouting(build ? prompt : '', Boolean(desktopTurn))
      const system = getAutomationProfile(session)
        ? automationInstructions(getAutomationProfile(session)!)
        : [
            getOpenCodeSharedInstructions(
              session,
              Boolean(desktopTurn),
              runtime.profileSnapshot,
              runtime.imageToolsEnabled
            ),
            routing.hint
          ]
            .filter(Boolean)
            .join('\n\n')
      const prepareText = async (text: string) => {
        // Lightweight automation intentionally has no native read tool.
        if (getAutomationProfile(session)) return text
        const prepared = await prepareOpenCodeInput({
          text,
          directory: runtime!.inputDirectory,
          usableInput,
          system,
          signal
        })
        if (prepared.material)
          recordMainDiagnostic(options?.diagnosticId, 'runtime', 'large-input-materialized', {
            runtime: 'opencode',
            bytes: prepared.material.bytes,
            segments: prepared.material.segments
          })
        return prepared.text
      }
      const agent = getAutomationProfile(session)
        ? 'zen-lightweight'
        : routing.screenSize
          ? SCREEN_QUERY_AGENT
          : getOpenCodeAgentMode(session.configuration?.permission_mode)
      await runtime.configureTurn(nativeId, agent, signal)
      signal.throwIfAborted()
      await runtime.client.setInstructions(nativeId, 'zen-session', system, signal)
      status('submitting')
      const submission = runtime.client
        .prompt(
          nativeId,
          {
            id: messageId,
            text: await prepareText(prompt),
            files: (images ?? []).map((image) => ({ uri: 'data:' + image.media_type + ';base64,' + image.data }))
          },
          signal
        )
        .catch((error) => {
          admissionError = error
          eventController.abort('submission status uncertain')
        })
      turnInput = new OpenCodeTurnInput(
        session.id,
        messageId,
        runtime.client,
        nativeId,
        signal,
        (receipt) => {
          recordMainDiagnostic(options?.diagnosticId, 'runtime', 'user-input-received', {
            runtime: 'opencode',
            inputId: receipt.id,
            state: receipt.state,
            nativeMessageId: receipt.nativeMessageId
          })
        },
        async (text) => {
          if (routing.screenSize) await runtime!.configureTurn(nativeId!, 'build', signal)
          routing = getOpenCodeTurnRouting('', false)
          return prepareText(text)
        },
        turn
      )
      let awaitingNativeRun = false
      let idlePending = false
      let wakeIdle: (() => void) | undefined
      const trackPermission = (task: Promise<void>) => {
        permissionTasks.add(task)
        void task.finally(() => {
          permissionTasks.delete(task)
          if (idlePending && !permissionTasks.size) wakeIdle?.()
        })
      }
      const reconcile = async (atIdle = false) => {
        awaitingNativeRun = false
        await turnInput?.settle()
        const messages = await runtime!.client.messages(nativeId!, signal)
        if (atIdle && loopRecovery.waiting) {
          if (permissionError) throw permissionError
          const recovery = await loopRecovery.resume({
            client: runtime!.client,
            sessionId: nativeId!,
            history: messages,
            previousMessages: state.previousMessages,
            signal,
            onSubmitted: (id) => turnInput?.continued(id)
          })
          if (recovery) {
            awaitingNativeRun = true
            transportFailure = undefined
            status('busy')
            recordMainDiagnostic(options?.diagnosticId, 'runtime', 'doom-loop-continued', {
              runtime: 'opencode',
              ...recovery
            })
            return false
          }
        }
        turnInput?.reconcile(messages)
        const turnStart = messages.findIndex((item) => item.info.id === messageId)
        if (turnStart >= 0) admitted = true
        for (const entry of messages) {
          const chunks = state.restore(entry)
          timing.chunks(chunks)
          for (const chunk of chunks) emit(chunk)
        }
        if (!atIdle || !admitted) return false
        subagents?.reconcileNotifications(messages)
        if (subagents?.unfinished || subagents?.pendingResult(messages)) {
          awaitingNativeRun = true
          return false
        }
        const current = messages.slice(Math.max(0, turnStart))
        const lastIdle = current.findLast(({ row }) => row.type === 'idle')?.row
        const refusal = current.findLast(({ row }) => row.type === 'assistant')
        if (refusal?.row.finish === 'content-filter') throw this.nativeError(refusal.info.error)
        if (lastIdle?.outcome === 'failed') throw this.nativeError(nativeError(lastIdle.error))
        if (lastIdle?.outcome === 'interrupted' && !loopRecovery.latestMessageId)
          throw this.nativeError(
            nativeError(lastIdle.error ?? { type: 'interrupted', message: 'OpenCode execution was interrupted' })
          )
        const lastInput = current.findLastIndex(({ row }) => row.type === 'user' || row.type === 'synthetic')
        const lastAssistant = current.findLastIndex(({ info }) => info.role === 'assistant' && !!info.time?.completed)
        const latest = current[lastAssistant]
        const last = current[lastInput]
        const needsFinalAnswer =
          last?.row.type === 'synthetic' &&
          (last.row.metadata?.source === 'subagent' || last.info.id === loopRecovery.latestMessageId)
        if (
          lastAssistant < lastInput ||
          !latest ||
          (needsFinalAnswer && !latest.parts.some((part) => part.type === 'text' && part.text?.trim()))
        ) {
          const running = await runtime!.client.activeSessions(signal)
          if (running[nativeId!]) {
            awaitingNativeRun = true
            turnInput?.ready(true)
            return false
          }
          if (needsFinalAnswer)
            throw Object.assign(new Error('OpenCode did not provide a final answer after the continuation'), {
              code: 'agent_missing_final_answer',
              zenFailureStage: 'agent-runtime'
            })
        }
        if (latest?.info.error && !loopRecovery.recoveredMessage(latest.info.id))
          throw this.nativeError(latest.info.error)
        const failedCompaction = openCodeCompactionFailure(current, compactionFailure)
        if (failedCompaction) throw this.nativeError(failedCompaction)
        turnInput?.reconcile(messages, true)
        return Boolean(latest && state.hasVisibleOutput)
      }
      const noteIdle = () => {
        idlePending = true
        turnInput?.ready(false)
      }
      const settleIdle = async () => {
        if (permissionError) throw permissionError
        if (permissionTasks.size) return
        idlePending = false
        const reconciled = await reconcile(true)
        if (permissionError) throw permissionError
        // The independent permission watcher can discover another prompt during reconciliation.
        if (permissionTasks.size) idlePending = true
        else completed = reconciled
      }
      const permission = async (props: NativePermission) => {
        if (permissionSignal.aborted || completed || pendingPermissions.has(props.id)) return
        pendingPermissions.add(props.id)
        if (getAutomationProfile(session)) {
          await runtime!.client.replyPermission(
            props.sessionID,
            props.id,
            'reject',
            'Background entry requires desktop authorization',
            signal
          )
          throw Object.assign(new Error('Background task requires desktop authorization'), {
            code: 'automation_needs_desktop'
          })
        }
        permissions++
        const approvalController = new AbortController()
        approvalControllers.set(props.id, approvalController)
        const approvalSignal = AbortSignal.any([permissionSignal, approvalController.signal])
        deadline.wait('permission:' + props.id)
        clearRetryBudget()
        status('waiting_permission')
        const name = permissionTool(props.action)
        const desktopTool = name.startsWith('mcp__desktop__') ? name.slice('mcp__desktop__'.length) : undefined
        const permissionToolCallId =
          (subagents?.toolCallPrefix(props.sessionID) ?? session.id) +
          ':' +
          (props.source?.id ?? 'permission:' + props.id)
        subagents?.waitingFor(props.sessionID, 'waiting_permission')
        recordMainDiagnostic(options?.diagnosticId, 'runtime', 'permission-requested', {
          runtime: 'opencode',
          permission: name,
          requestId: props.id,
          toolCallId: permissionToolCallId,
          linkedTool: Boolean(props.source?.id)
        })
        try {
          const approvalScope =
            desktopTool === 'run_script'
              ? 'This script may operate the foreground desktop.'
              : desktopTool === 'bring_to_front'
                ? 'This approves foreground desktop input for this assistant turn. It can move focus or the pointer until the turn ends or you stop desktop control.'
                : undefined
          const result = await promptForToolApproval(
            name,
            approvalScope
              ? { approval_scope: approvalScope, input: props.metadata, patterns: props.resources }
              : {
                  ...props.metadata,
                  patterns: props.resources,
                  ...(name === 'bash' ? { command: props.resources.join('\n') } : {})
                },
            { signal: approvalSignal, toolCallId: permissionToolCallId }
          )
          if (approvalSignal.aborted) return
          if (
            props.sessionID === nativeId &&
            props.action === 'doom_loop' &&
            result.behavior === 'deny' &&
            result.decisionSource === 'response'
          ) {
            loopRecovery.reject(props.id, String(props.metadata?.tool ?? ''), props.metadata?.input)
            for (const [id, controller] of approvalControllers) {
              if (id !== props.id) controller.abort('Interrupted repeated-operation approval')
            }
            await subagents?.cancelBackground()
            turnInput?.ready(false)
          }
          const desktopApproval = desktopTool !== undefined && DESKTOP_APPROVAL_TOOLS.includes(desktopTool)
          const revoke =
            desktopApproval && result.behavior === 'allow' && result.decisionSource === 'response'
              ? desktopTurn?.approve(desktopTool)
              : undefined
          const decision = result.behavior === 'allow' && (!desktopApproval || revoke) ? 'once' : 'reject'
          try {
            await runtime!.client.replyPermission(
              props.sessionID,
              props.id,
              decision,
              result.behavior === 'deny' ? result.message : undefined,
              approvalSignal
            )
          } catch (error) {
            revoke?.()
            throw error
          }
          recordMainDiagnostic(options?.diagnosticId, 'runtime', 'permission-resolved', {
            runtime: 'opencode',
            permission: name,
            requestId: props.id,
            toolCallId: permissionToolCallId,
            behavior: decision === 'once' ? 'allow' : 'deny'
          })
        } catch (error) {
          if (!approvalSignal.aborted) throw error
        } finally {
          approvalControllers.delete(props.id)
          permissions--
          subagents?.waitingFor(props.sessionID, 'running')
          deadline.continue('permission:' + props.id)
          if (!permissionSignal.aborted) status(permissions > 0 ? 'waiting_permission' : 'busy')
        }
      }
      const requestPermission = (props: NativePermission) => {
        if (loopRecovery.waiting) return
        const task = permission(props).catch((error) => {
          if (permissionSignal.aborted) return
          permissionError = error
          eventController.abort('permission reply failed')
        })
        trackPermission(task)
      }
      const requestQuestion = (props: NativeForm) => {
        if (completed || permissionSignal.aborted || pendingQuestions.has(props.id)) return
        pendingQuestions.add(props.id)
        const key = `question:${props.id}`
        const task = (async () => {
          const callID = questionCall(props)
          if (getAutomationProfile(session) || !callID) {
            await runtime!.client.cancelForm(props.sessionID, props.id, permissionSignal)
            return
          }
          permissions++
          activeQuestions++
          const questionController = new AbortController()
          approvalControllers.set(key, questionController)
          const questionSignal = AbortSignal.any([permissionSignal, questionController.signal])
          deadline.wait(key)
          clearRetryBudget()
          status('waiting_answer')
          subagents?.waitingFor(props.sessionID, 'waiting_answer')
          try {
            await answerOpenCodeQuestion({
              question: props,
              client: runtime!.client,
              signal: questionSignal,
              toolCallId: `${subagents?.toolCallPrefix(props.sessionID) ?? session.id}:${callID}`,
              ask: promptForToolApproval
            })
          } catch (error) {
            if (!questionSignal.aborted) throw error
          } finally {
            approvalControllers.delete(key)
            permissions--
            activeQuestions--
            deadline.continue(key)
            subagents?.waitingFor(props.sessionID, 'running')
            if (!permissionSignal.aborted) status(permissions ? 'waiting_permission' : 'busy')
          }
        })().catch((error) => {
          if (!permissionSignal.aborted) {
            permissionError = error
            eventController.abort('question reply failed')
          }
        })
        trackPermission(task)
      }
      const seenEvents = new Set<string>()
      const handle = async (event: OpenCodeEvent) => {
        const props = event.data
        const job = subagentJob(event)
        if (job) {
          await subagents?.observe(job)
          return
        }
        const eventSession = event.type === 'form.created' ? props.form?.sessionID : props.sessionID
        if (typeof eventSession !== 'string' || !subagents?.owns(eventSession)) return
        if (seenEvents.has(event.id)) return
        seenEvents.add(event.id)
        if (seenEvents.size > 8192) seenEvents.delete(seenEvents.values().next().value!)
        if (event.type === 'permission.asked') requestPermission(props as NativePermission)
        if (event.type === 'form.created') requestQuestion(props.form)
        if (event.type === 'permission.replied')
          approvalControllers.get(props.requestID)?.abort('Native permission settled')
        if (event.type === 'form.replied' || event.type === 'form.cancelled')
          approvalControllers.get('question:' + props.id)?.abort('Native form settled')
        if (event.type === 'session.step.started' && ++steps > 100)
          throw new Error('OpenCode step limit exceeded; saved task state was preserved')
        if (event.type === 'session.tool.input.delta' && typeof props.delta === 'string' && props.delta.length)
          deadline.progress()
        if (eventSession !== nativeId) {
          const childChunks = subagents.child(event, eventSession)
          timing.chunks(childChunks)
          for (const chunk of childChunks) {
            if (['tool-call', 'tool-result', 'tool-error'].includes(chunk.type)) emit(chunk)
            else if ((chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') && chunk.text.trim())
              deadline.progress()
          }
          return
        }
        timing.nativeEvent()
        switch (event.type) {
          case 'session.inbox.delivered':
            if (props.inboxID === messageId) admitted = true
            turnInput?.ready(admitted)
            break
          case 'session.execution.started':
            observedBusy = true
            idlePending = false
            status('busy')
            break
          case 'session.execution.succeeded':
            if (observedBusy && admitted) noteIdle()
            break
          case 'session.execution.failed':
            throw this.nativeError(state.contentFilterError ?? nativeError(props.error))
          case 'session.execution.interrupted':
            if (loopRecovery.waiting) noteIdle()
            else
              throw this.nativeError({
                name: 'OpenCodeInterrupted',
                data: { message: 'OpenCode execution interrupted (' + props.reason + ')' }
              })
            break
          case 'session.compaction.started':
            compacting = true
            compactionFailure = undefined
            clearRetryBudget()
            status('compacting')
            break
          case 'session.compaction.failed':
            compacting = false
            compactionFailure = nativeError(props.error)
            status('busy')
            break
          case 'session.compaction.ended':
            compacting = false
            emit({
              type: 'raw',
              rawValue: { type: 'opencode_internal_progress', stage: 'compacting', kind: 'completed', characters: 0 }
            })
            status('busy')
            break
          case 'session.retry.scheduled':
            if (compacting || permissions > 0) break
            idlePending = false
            timing.retry()
            if (!retryTimeout)
              retryTimeout = setTimeout(
                () =>
                  abortController.abort(new Error('Upstream retry budget exhausted; native task state was preserved')),
                120_000
              )
            retryStarted.at ||= Date.now()
            if (props.attempt > 3 || Date.now() - retryStarted.at > 120_000)
              throw new Error('Upstream retry budget exhausted; native task state was preserved')
            status('retrying')
            break
        }
        const chunks = state.consume(event)
        for (const chunk of chunks) {
          if (chunk.type === 'tool-result') loopRecovery.observeSuccess(chunk.toolName)
          if (chunk.type !== 'tool-result' && chunk.type !== 'tool-error') continue
          const input = chunk.input as { code?: unknown } | undefined
          const code = typeof input?.code === 'string' ? input.code : ''
          const result = chunk.type === 'tool-error' ? chunk.error : chunk.output
          const brokenExportPath =
            code.includes('export_html_to_pptx') &&
            typeof result === 'string' &&
            /SyntaxError: Bad (?:character )?escape sequence/.test(result)
          const wrongRoute =
            (routing.browser && chunk.toolName === 'bash') ||
            (routing.screenSize && chunk.toolName === 'execute' && /mcp__desktop_/.test(code)) ||
            (routing.htmlExport &&
              chunk.toolName === 'execute' &&
              (brokenExportPath || /require\s*\(|pptxgen/i.test(code)))
          const recover =
            (wrongRoute && loopRecovery.observeRoutingMismatch(chunk.toolName, chunk.input, routing.hint)) ||
            (chunk.type === 'tool-error' && loopRecovery.observeFailure(chunk.toolName, chunk.input))
          if (recover) {
            turnInput?.ready(false)
            await subagents.cancelBackground()
            for (const controller of approvalControllers.values()) controller.abort('Interrupted repeated tool loop')
            await runtime!.client.interrupt(nativeId, signal)
            recordMainDiagnostic(
              options?.diagnosticId,
              'runtime',
              wrongRoute ? 'tool-routing-loop-skipped' : 'invalid-tool-loop-skipped',
              {
                runtime: 'opencode',
                toolName: chunk.toolName
              }
            )
          }
        }
        if (compacting && chunks.some((chunk) => ['tool-call', 'text-delta', 'reasoning-delta'].includes(chunk.type))) {
          // A missed compaction-completed event must not leave real answers or
          // tool execution labelled as context preparation after reconnection.
          compacting = false
          status('busy')
        }
        timing.chunks(chunks)
        if (
          !firstOutputRecorded &&
          chunks.some((chunk) => ['tool-call', 'text-delta', 'reasoning-delta'].includes(chunk.type))
        ) {
          firstOutputRecorded = true
          recordMainDiagnostic(options?.diagnosticId, 'runtime', 'first-task-output', {
            runtime: 'opencode',
            elapsedMs: Math.round(performance.now() - startedAt)
          })
        }
        if (
          chunks.some(
            (chunk) => chunk.type === 'tool-call' || chunk.type === 'text-delta' || chunk.type === 'reasoning-delta'
          )
        ) {
          transportFailure = undefined
          clearRetryBudget()
        }
        for (const chunk of chunks) emit(chunk)
      }
      stopPermissionWatcher = watchOpenCodePermissions({
        client: runtime.client,
        sessionId: nativeId,
        ownsSession: (id) => subagents!.owns(id),
        onQuestion: requestQuestion,
        signal: permissionSignal,
        hasUnfinishedTools: () => (unfinishedTools.size > 0 || !!subagents?.unfinished) && permissions === 0,
        onPermission: (pending) => {
          if (!pendingPermissions.has(pending.id))
            recordMainDiagnostic(options?.diagnosticId, 'runtime', 'permission-event-recovered', {
              runtime: 'opencode',
              permission: pending.action
            })
          requestPermission(pending)
        },
        onError: (error) => {
          // A transient local inspection failure does not replay or stop the
          // task. Keep it visible in diagnostics; the task deadline is bounded.
          recordMainDiagnostic(options?.diagnosticId, 'runtime', 'permission-sync-failed', {
            runtime: 'opencode',
            error
          })
        }
      })
      let eventReconnects = 0
      while (!completed) {
        let semanticFailure = false
        try {
          let nextEvent: ReturnType<typeof iterator.next> | undefined
          while (!completed) {
            if (idlePending && !permissionTasks.size) {
              semanticFailure = true
              await settleIdle()
              if (completed) break
              if (!idlePending && !awaitingNativeRun)
                throw new Error('The new assistant returned an empty or incomplete result')
              semanticFailure = false
            }
            nextEvent ??= iterator.next()
            // Admission waits for child completion events. Continue consuming SSE while
            // waiting for replies, and wake here even if the acknowledgement is the last activity.
            let next: Awaited<typeof nextEvent> | undefined
            if (idlePending) {
              const idleReady = new Promise<undefined>((resolve) => {
                wakeIdle = () => resolve(undefined)
              })
              try {
                next = await Promise.race([nextEvent, idleReady])
              } finally {
                wakeIdle = undefined
              }
              if (!next) continue
            } else next = await nextEvent
            nextEvent = undefined
            if (next.done) throw new Error('OpenCode event stream ended before task completion')
            semanticFailure = true
            await handle(next.value)
            semanticFailure = false
          }
          eventController.abort('event observation complete')
          await iterator.return(undefined)
        } catch (error) {
          if (permissionError || signal.aborted || semanticFailure || eventController.signal.aborted) {
            eventController.abort('event observation stopped')
            await iterator.return(undefined).catch(() => undefined)
            throw permissionError || admissionError || error
          }
          // A broken local event connection is not a failed upstream task.
          // Reattach to the same execution without resubmitting its prompt.
          const nativeStatus = await runtime.client.activeSessions(signal)
          if (!nativeStatus[nativeId]) {
            await subagents.refresh()
            noteIdle()
            if (!subagents.unfinished) await Promise.all([...permissionTasks])
            await settleIdle()
            if (completed) break
            if (!idlePending && !awaitingNativeRun) throw admissionError || error
          } else idlePending = false
          if (eventReconnects >= 2) throw error
          eventReconnects++
          iterator = runtime.client.events(AbortSignal.any([signal, eventController.signal]))
          let resumeEvents = false
          try {
            const connected = await iterator.next()
            if (connected.done || connected.value.type !== 'server.connected')
              throw new Error('OpenCode event stream reconnection failed')
            // Subscribe BEFORE reading durable state so updates in the recovery
            // window are queued. State translation deduplicates the overlap.
            await reconcile()
            await subagents.refresh()
            const [waiting, forms, after] = await Promise.all([
              runtime.client.permissions(signal),
              runtime.client.forms(signal),
              runtime.client.activeSessions(signal)
            ])
            for (const pending of waiting) {
              if (subagents.owns(pending.sessionID)) requestPermission(pending)
            }
            for (const form of forms) {
              if (subagents.owns(form.sessionID)) requestQuestion(form)
            }
            observedBusy = true
            if (!after[nativeId]) {
              noteIdle()
              await settleIdle()
              if (!completed && !idlePending && !awaitingNativeRun)
                throw new Error('The new assistant returned an empty or incomplete result')
            } else idlePending = false
            recordMainDiagnostic(options?.diagnosticId, 'runtime', 'event-stream-reconnected', {
              runtime: 'opencode',
              attempt: eventReconnects
            })
            resumeEvents = !completed
          } finally {
            // A completed reconciliation may leave a newly subscribed generator
            // suspended at its handshake rather than inside a for-await loop.
            if (!resumeEvents) await iterator.return(undefined)
          }
        }
      }
      await submission
      signal.throwIfAborted()
      if (!completed || !state.hasVisibleOutput)
        throw admissionError || new Error('The new assistant completed without a visible result')
      for (const chunk of state.closeParts()) emit(chunk)
      if (eventReconnects > 0 || !usageTotals.hasCompleteUsage) {
        const recovered = (await subagents?.reconcile()) ?? []
        timing.chunks(recovered)
        for (const chunk of recovered) emit(chunk)
      }
      const htmlExport = routing.htmlExport
      if (htmlExport && ![...verifiedPptx].some((file) => matchesPptxDelivery(file, htmlExport.output_path))) {
        try {
          await runtime.ensureHtmlPptxDelivery(htmlExport, session.accessible_paths, signal)
        } catch (cause) {
          throw Object.assign(new Error(t('agent.pptxDelivery.failed'), { cause }), {
            code: 'agent_pptx_not_delivered',
            zenFailureStage: 'agent-runtime'
          })
        }
      }
      const delivered =
        htmlExport && [...verifiedPptx].find((file) => matchesPptxDelivery(file, htmlExport.output_path))
      if (delivered && !hasReplyText) {
        const id = randomUUID()
        const text = t('agent.pptxDelivery.completed').replace('{{file}}', () => path.basename(delivered))
        emit({ type: 'text-start', id })
        emit({ type: 'text-delta', id, text })
        emit({ type: 'text-end', id, providerMetadata: { text: { value: text } } })
      }
      await runtime?.finishFileChanges?.()
      observedClose = true
      const quotaResult = await runtime?.finishTurn?.()
      signal.throwIfAborted()
      if (runtime?.scope) assertCurrent(runtime.scope)
      const results =
        quotaResult?.items.flatMap((item) =>
          item.state === 'settled' && shouldShowModelDailyQuotaNotice(item.result) ? [item.result] : []
        ) ?? []
      if (results.length) emit({ type: 'raw', rawValue: { type: 'model_daily_quota', results } })
      runtime?.flushDiagnostic()
      const diagnostics = publishDiagnostics('completed')
      emit({
        type: 'finish',
        totalUsage: usageTotals.completeUsage(sumUsage([state.usage(), ...(subagents?.usages() ?? [])])),
        finishReason: 'stop',
        rawFinishReason: 'session.execution.succeeded'
      })
      status('idle')
      recordMainDiagnostic(options?.diagnosticId, 'runtime', 'complete', {
        runtime: 'opencode',
        performance: diagnostics.performance,
        usageDiagnostics: diagnostics
      })
      stream.emit('data', { type: 'complete' })
    } catch (error) {
      subagents?.close(signal.aborted ? 'cancelled' : 'failed')
      runtime?.flushDiagnostic()
      runtime?.stop(signal.aborted ? 'task-aborted' : 'task-failed')
      await runtime?.finishFileChanges?.()
      if (recovery && runtime) {
        try {
          const paths = await recovery.finish(runtime.recoveryDirectory(), session.id)
          if (paths.length) await runtime.notifyRecovered()
        } catch {
          logger.warn('Could not index interrupted outputs')
        }
      }
      if (signal.aborted && !(signal.reason instanceof Error)) {
        const diagnostics = publishDiagnostics('cancelled')
        recordMainDiagnostic(options?.diagnosticId, 'runtime', 'complete', {
          runtime: 'opencode',
          performance: diagnostics.performance,
          usageDiagnostics: diagnostics
        })
        stream.emit('data', { type: 'cancelled' })
      } else {
        const diagnostics = publishDiagnostics('failed')
        const failure =
          signal.aborted && signal.reason instanceof Error
            ? signal.reason
            : error instanceof Error
              ? error
              : new Error(String(error))
        if (transportFailure && !('zenFailureStage' in failure && failure.zenFailureStage === 'local-permission')) {
          Object.assign(failure, {
            zenTransportFailure: transportFailure,
            zenRequestUrl: transportFailure.url,
            zenFailureStage:
              transportFailure.phase === 'quota-admission'
                ? 'quota-admission'
                : transportFailure.receivedResponse
                  ? 'provider-stream'
                  : 'provider-connect'
          })
        }
        recordMainDiagnostic(options?.diagnosticId, 'runtime', 'failed', {
          runtime: 'opencode',
          error: failure,
          performance: diagnostics.performance,
          usageDiagnostics: diagnostics,
          startup: 'zenFailureStage' in failure && failure.zenFailureStage === 'runtime-startup'
        })
        logger.warn('New assistant task stopped', { name: failure.name })
        stream.emit('data', { type: 'error', error: failure })
      }
    } finally {
      subagents?.close(completed ? 'cancelled' : signal.aborted ? 'cancelled' : 'failed')
      turnInput?.close()
      stopPermissionWatcher?.()
      deadline.dispose()
      clearTimeout(retryTimeout)
      clearInterval(heartbeat)
      eventController.abort('turn finished')
      unwatch()
      signal.removeEventListener('abort', cancel)
      runtime?.setProgressListener(undefined)
      runtime?.setDeliveryListener?.(undefined)
      try {
        if (desktopTurn) await desktopTurn.finish().catch(() => logger.warn('Desktop MCP turn cleanup failed'))
        if (!observedClose) await runtime?.finishTurn?.()
      } finally {
        runtime?.release()
      }
    }
  }

  private nativeError(error: { name?: string; data?: { message?: string; statusCode?: number } } | undefined): Error {
    return Object.assign(new Error(diagnosticText(error?.data?.message || 'OpenCode native task failed')), {
      name: error?.name || 'OpenCodeError',
      status: error?.data?.statusCode,
      ...(error?.name === 'provider.content-filter' ? { finishReason: 'content-filter' } : {}),
      zenFailureStage: isNativePermissionRejection(error) ? 'local-permission' : 'agent-runtime',
      ...(isNativePermissionRejection(error) ? { code: 'agent_permission_denied' } : {}),
      zenRuntimeId: 'opencode'
    })
  }
}

function sumUsage(values: ReturnType<OpenCodeStreamState['usage']>[]) {
  const sum = (read: (value: (typeof values)[number]) => number | undefined) =>
    values.reduce((total, value) => total + (read(value) ?? 0), 0)
  return {
    inputTokens: sum((value) => value.inputTokens),
    outputTokens: sum((value) => value.outputTokens),
    totalTokens: sum((value) => value.totalTokens),
    inputTokenDetails: {
      noCacheTokens: sum((value) => value.inputTokenDetails?.noCacheTokens),
      cacheReadTokens: sum((value) => value.inputTokenDetails?.cacheReadTokens),
      cacheWriteTokens: sum((value) => value.inputTokenDetails?.cacheWriteTokens)
    },
    outputTokenDetails: {
      textTokens: sum((value) => value.outputTokenDetails?.textTokens),
      reasoningTokens: sum((value) => value.outputTokenDetails?.reasoningTokens)
    }
  }
}
