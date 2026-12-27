import { type ChildProcess, spawn } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { loggerService } from '@logger'
import {
  cleanupAssistantMcpContext,
  registerAssistantMcpContext,
  touchAssistantMcpContext
} from '@main/apiServer/routes/assistant-mcp'
import {
  cleanupBrowserMcpContext,
  registerBrowserMcpContext,
  touchBrowserMcpContext
} from '@main/apiServer/routes/browser-mcp'
import {
  cleanupDesktopMcpContext,
  registerDesktopMcpContext,
  touchDesktopMcpContext
} from '@main/apiServer/routes/desktop-mcp'
import type { AssistantDelivery } from '@main/mcpServers/assistantDelivery'
import { candidates, probeAssistantImageAccess } from '@main/mcpServers/assistantImageAccess'
import { configManager } from '@main/services/ConfigManager'
import { recordMainDiagnostic } from '@main/services/DiagnosticEvidenceService'
import { type AuthorizedVisionModel, createAssistantVisionScope } from '@main/services/vision/assistantVisionOcr'
import { clearPendingVisionAttachments } from '@main/services/vision/visionOcrFiles'
import { getVisionOcrAuthorizationGeneration } from '@main/services/vision/visionOcrLifecycle'
import { getDataPath, getResourcePath, toAsarUnpackedPath } from '@main/utils'
import { getBinaryPath } from '@main/utils/process'
import { getRipgrepBinaryPath } from '@main/utils/ripgrep'
import { OPENCODE_SUBAGENT_CONCURRENCY, OPENCODE_SUBAGENT_TURN_LIMIT } from '@shared/agents/opencodeSubagents'
import { isZenManagedApiHost } from '@shared/config/zenProvider'
import { app } from 'electron'

import { type CapabilitySet, issueRuntimeCapabilities } from '../../../../apiServer/middleware/runtimeAuth'
import { assertCurrent, captureAccount, onScopeInvalidated, type ScopeLease, scopeStamp } from '../../../accountScope'
import { onProfileChanged, profileRevision } from '../../../memory/profileRevision'
import type { TurnContext } from '../../turnContext'
import { assertAssistantDataAvailable } from '../dataOperationGate'
import { buildOpenCodeAuditHeaders } from './audit'
import { OpenCodeClient } from './client'
import {
  buildOpenCodeEnvironment,
  OPENCODE_DATA_DIRECTORY,
  OPENCODE_PROVIDER_ID,
  OPENCODE_VERSION,
  type OpenCodeConfig
} from './config'
import { resolveOpenCodeExecutable } from './executable'
import { AssistantFileChangeStore, AssistantFileChangeTurn } from './fileChanges'
import { createOpenCodeGateway } from './gateway'
import { prepareOpenCodeOfflineConfig, registerOpenCodeCompletionGuard } from './offline'
import { makeWireConfig, takeBinding } from './runtimeSecrets'
import { assertNoHostOpenCodeConfig, verifyOpenCodeConfigSources } from './startup'
import { collectRuntimeSecrets, OpenCodeStderr } from './stderr'
import { nativeBinding, ownedBinding, prepareNativeBinding, scopedRoot } from './storage'
import { assertOpenCodeStorage, openCodeSessionDirectory } from './storage'
import { toolStage } from './transform'
import type { TurnClose } from './turnClose'
import { getOpenCodeInputDirectory, getOpenCodeTempDirectory } from './workspace'

export { resolveOpenCodeExecutable } from './executable'

const logger = loggerService.withContext('OpenCodeProcess')
const processes = new Map<string, OpenCodeProcess>()
// Removing a server from the pool is not proof that its SQLite files are closed.
const retiring = new Map<string, Promise<void>>()
const reservations = new Set<string>()
let skillMutation = false
const shutdownController = new AbortController()
let shutdown: Promise<void> | undefined
const hash = (value: string) => createHash('sha256').update(value).digest('hex')

async function waitForRetirement(key: string, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted()
  const pending = retiring.get(key)
  if (!pending) return
  await new Promise<void>((resolve, reject) => {
    const finish = (error?: unknown) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      if (error) reject(error)
      else resolve()
    }
    const onAbort = () => finish(signal?.reason ?? new Error('OpenCode startup cancelled'))
    const timer = setTimeout(
      () =>
        finish(
          Object.assign(new Error('OpenCode process did not stop; native history was not reopened'), {
            zenFailureStage: 'runtime-startup',
            zenRuntimeId: 'opencode'
          })
        ),
      10_000
    )
    signal?.addEventListener('abort', onAbort, { once: true })
    void pending.then(() => finish())
    if (signal?.aborted) onAbort()
  })
}

export const allowsOpenCodeVisionOcr = (mode: unknown, vision: unknown) => mode === 'build' && vision === true

export class OpenCodeProcess {
  profileSnapshot?: string
  imageToolsEnabled = false
  client!: OpenCodeClient
  private child?: ChildProcess
  private childExited = false
  private closed = false
  private readonly startupController = new AbortController()
  private startup?: Promise<void>
  private idleTimer?: ReturnType<typeof setTimeout>
  private caps?: CapabilitySet
  private gateway?: Awaited<ReturnType<typeof createOpenCodeGateway>>
  private visionOcr?: ReturnType<typeof createAssistantVisionScope>
  private progressListener?: (event: string, details: Record<string, unknown>) => void
  private deliveryListener?: (delivery: AssistantDelivery) => void
  private turnSignal?: AbortSignal
  private diagnosticId?: string
  private lastToolInputLogAt = 0
  private lastBodyLogAt = 0
  private stderr = new OpenCodeStderr()
  private diagnosticSecrets: string[] = []
  private stderrCollectionFailed = false
  private startupPhase = 'not-started'
  private executable?: string
  private observedVersion?: string
  private stopReason?: string
  active = true
  get ready(): boolean {
    return this.startupPhase === 'ready' && !this.closed
  }
  skillsStale = false
  nativeSessionId?: string
  private turnModel?: OpenCodeConfig['model']

  constructor(
    readonly key: string,
    readonly directory: string,
    readonly configHash: string,
    readonly scope: ScopeLease,
    readonly profileVersion: string,
    readonly catalog?: Awaited<ReturnType<typeof probeAssistantImageAccess>>
  ) {
    this.unsubscribe = onScopeInvalidated((change) => {
      if (change.reason !== 'root-revoked' || change.sessionId === this.key) this.stop('authorization-expired')
    })
  }
  private readonly unsubscribe: () => void

  private get root() {
    return scopedRoot(
      openCodeSessionDirectory(this.key, getDataPath(OPENCODE_DATA_DIRECTORY)),
      this.scope,
      this.profileVersion
    )
  }
  get inputDirectory() {
    return getOpenCodeInputDirectory(getDataPath(OPENCODE_DATA_DIRECTORY), this.key)
  }
  private get bindingPath() {
    return path.join(this.root, 'binding.json')
  }

  private fileChangeTurn?: AssistantFileChangeTurn

  beginFileChanges(turn: string, roots: string[], signal: AbortSignal) {
    this.fileChangeTurn = new AssistantFileChangeTurn(
      new AssistantFileChangeStore(getDataPath('AssistantFileChanges'), this.key),
      turn,
      roots,
      signal
    )
  }

  recoveryDirectory() {
    return getDataPath('AssistantFileChanges')
  }

  async notifyRecovered() {
    const { windowService } = await import('@main/services/WindowService')
    const { IpcChannel } = await import('@shared/IpcChannel')
    windowService.getMainWindow()?.webContents.send(IpcChannel.Agent_RecoveredUpdated, this.key)
  }

  async finishFileChanges() {
    const turn = this.fileChangeTurn
    this.fileChangeTurn = undefined
    await turn?.close()
  }

  async ensureHtmlPptxDelivery(args: { html_path: string; output_path: string }, roots: string[], signal: AbortSignal) {
    const existing = await this.fileChangeTurn?.findVerifiedPptx(args.output_path)
    if (existing) {
      this.deliveryListener?.({ files: [existing], htmlExport: true })
      return
    }
    const attachmentRoot = path.join(this.directory, '.zen-ai', 'ui-attachments', this.key)
    const source = path.relative(attachmentRoot, args.html_path)
    if (!source || source.startsWith('..' + path.sep) || path.isAbsolute(source))
      throw new Error('Automatic conversion requires an HTML attachment from this session')
    signal.throwIfAborted()
    const { callHtmlPptxTool, EXPORT_HTML_TO_PPTX_TOOL } = await import('@main/mcpServers/assistantHtmlPptxTool')
    await callHtmlPptxTool(
      EXPORT_HTML_TO_PPTX_TOOL.name,
      args,
      roots,
      {
        workspace: this.directory,
        approveOverwrite: async () => false,
        readNativeSkills: async () => [],
        onFileWrite: async (file, backup) => this.fileChangeTurn?.productWrite(file, backup),
        onDelivery: (delivery) => this.deliveryListener?.(delivery)
      },
      signal
    )
  }

  async start(
    config: unknown,
    allowedRoots: string[],
    signal: AbortSignal,
    dailyModel?: string,
    integrationIds: string[] = [],
    authorizedVision?: AuthorizedVisionModel
  ): Promise<void> {
    this.turnModel = (config as OpenCodeConfig).model
    const startupSignal = AbortSignal.any([signal, this.startupController.signal])
    const startup = this.startNative(config, allowedRoots, startupSignal, dailyModel, integrationIds, authorizedVision)
    this.startup = startup
    try {
      await startup
    } catch (error) {
      this.flushDiagnostic()
      this.recordDiagnostic('failed', {
        startup: !startupSignal.aborted,
        cancelled: startupSignal.aborted,
        phase: this.startupPhase,
        error
      })
      if (!startupSignal.aborted && error instanceof Error)
        Object.assign(error, { zenFailureStage: 'runtime-startup', zenRuntimeId: 'opencode' })
      this.stop(startupSignal.aborted ? 'startup-cancelled' : 'startup-failed')
      throw error
    } finally {
      this.startup = undefined
    }
  }

  private stage(phase: string) {
    this.startupPhase = phase
    this.recordDiagnostic('startup-stage', { phase })
  }

  private recordDiagnostic(event: string, details: Record<string, unknown> = {}) {
    try {
      recordMainDiagnostic(this.diagnosticId, 'runtime', event, { runtime: 'opencode', ...details })
    } catch {
      /* Diagnostic collection cannot stop the task. */
    }
  }

  flushDiagnostic() {
    try {
      this.recordDiagnostic('process-snapshot', {
        expectedVersion: OPENCODE_VERSION,
        observedVersion: this.observedVersion,
        phase: this.startupPhase,
        executable: this.executable,
        pid: this.child?.pid,
        closed: this.closed,
        active: this.active,
        stopReason: this.stopReason,
        stderr: { ...this.stderr.snapshot(), collectionFailed: this.stderrCollectionFailed }
      })
    } catch {
      this.recordDiagnostic('process-snapshot', { collectionStatus: 'failed' })
    }
  }

  flushMatchingDiagnostic(id: string): void {
    if (this.diagnosticId === id) this.flushDiagnostic()
  }

  private async startNative(
    config: unknown,
    allowedRoots: string[],
    signal: AbortSignal,
    dailyModel?: string,
    integrationIds: string[] = [],
    authorizedVision?: AuthorizedVisionModel
  ): Promise<void> {
    this.stage('workspace')
    signal.throwIfAborted()
    await fs.access(this.directory)
    await assertNoHostOpenCodeConfig()
    const verifiedNativeId = await prepareNativeBinding(this.root, this.scope, this.directory)
    assertCurrent(this.scope)
    signal.throwIfAborted()
    const runtimeConfig = config as OpenCodeConfig
    const readOnly = runtimeConfig.default_agent === 'plan'
    const lightweight = runtimeConfig.default_agent === 'zen-lightweight'
    // Plan must also work in a read-only workspace. Runtime housekeeping stays
    // in the app's private data directory; only Build needs workspace scratch.
    const temporaryDirectory = readOnly
      ? path.join(this.root, 'tmp')
      : getOpenCodeTempDirectory(this.directory, this.key)
    await Promise.all(
      [
        temporaryDirectory,
        ...['home/AppData/Local', 'home/AppData/Roaming', 'config/opencode', 'data', 'cache', 'state', 'run'].map(
          (part) => path.join(this.root, part)
        )
      ].map((directory) => fs.mkdir(directory, { recursive: true }))
    )
    signal.throwIfAborted()
    this.stage('offline-resources')
    const completionPlugin = await prepareOpenCodeOfflineConfig(
      this.root,
      app.isPackaged
        ? path.join(process.resourcesPath, 'opencode-runtime')
        : toAsarUnpackedPath(path.join(getResourcePath(), 'opencode-runtime'))
    )
    signal.throwIfAborted()
    this.turnSignal = signal
    const getTurnSignal = () => this.turnSignal
    assertCurrent(this.scope)
    const caps = (this.caps = issueRuntimeCapabilities(
      { runtimeId: randomUUID(), contextId: this.key, scope: this.scope },
      [
        'assistant',
        ...(!readOnly && !lightweight ? ['browser' as const, 'file-change' as const] : []),
        ...(runtimeConfig.mcp?.servers.mcp__desktop_ ? ['desktop' as const] : []),
        ...integrationIds.map((integrationId) => ({ integrationId }))
      ]
    ))
    const fileChangeToken = readOnly || lightweight ? '' : caps.bearer('file-change')
    const selected = runtimeConfig.providers?.[OPENCODE_PROVIDER_ID]?.settings
    const managed =
      selected?.apiKey && (dailyModel || isZenManagedApiHost(selected.baseURL))
        ? { baseURL: selected.baseURL, apiKey: selected.apiKey }
        : undefined
    const imageProvider =
      !lightweight && !readOnly && managed
        ? { id: 'zen', name: 'Zen API', apiHost: managed.baseURL, apiKey: managed.apiKey, models: [] }
        : undefined
    const catalog = this.catalog
    signal.throwIfAborted()
    const imageStudio = imageProvider
      ? {
          directory: getDataPath('AssistantImageJobs'),
          session: this.key,
          provider: imageProvider,
          catalog,
          assets: catalog?.assetReuse
            ? new (await import('../../../imageCanvas/StudioAssetCache')).StudioAssetCache(
                getDataPath('AssistantImageJobs')
              )
            : undefined,
          currentTurn: () => this.imageContext,
          approveExtra: async (signal: AbortSignal) => {
            const { dialog } = await import('electron')
            const { response } = await dialog.showMessageBox({
              type: 'question',
              message: '本次任务已达到生图额度，是否允许再生成 1 张付费图片？',
              buttons: ['停止生成', '再生成 1 张'],
              defaultId: 0,
              cancelId: 0,
              signal
            })
            return response === 1 && !signal.aborted
          }
        }
      : undefined
    this.imageToolsEnabled = Boolean(imageStudio && catalog?.submissionLookup && candidates(catalog).length > 0)
    const vision =
      runtimeConfig.providers?.[OPENCODE_PROVIDER_ID]?.models?.[
        runtimeConfig.model?.model
      ]?.capabilities?.input?.includes('image')
    if (
      allowsOpenCodeVisionOcr(runtimeConfig.default_agent, vision) &&
      authorizedVision &&
      selected?.apiKey &&
      authorizedVision.model.id === runtimeConfig.model?.model &&
      authorizedVision.provider.apiKey === selected.apiKey &&
      (authorizedVision.authorizationGeneration === undefined ||
        authorizedVision.authorizationGeneration === getVisionOcrAuthorizationGeneration())
    )
      this.visionOcr = createAssistantVisionScope(this.key, this.directory, selected.baseURL, authorizedVision)
    registerAssistantMcpContext(
      this.key,
      allowedRoots,
      {
        workspace: this.directory,
        temporaryDirectory,
        get signal() {
          return getTurnSignal()
        },
        readOnly,
        managedSearch: managed,
        scope: this.scope,
        enablePreferences: runtimeConfig.default_agent === 'build',
        skillAccess: runtimeConfig.default_agent === 'build' ? new Map() : undefined,
        imageStudio,
        approvePackages: async (curated, community, offline) => {
          if (readOnly || lightweight) return false
          const { confirmPythonPackages } = await import('./fileApproval')
          return confirmPythonPackages(curated, community, offline, this.turnSignal ?? signal)
        },
        vision,
        ...(this.visionOcr ? { extractVisionOcr: this.visionOcr.extract, revokeVisionOcr: this.visionOcr.revoke } : {}),
        onFileWrite: async (file, backup) => this.fileChangeTurn?.productWrite(file, backup),
        onDelivery: (delivery) => {
          if (this.fileChangeTurn && !this.turnSignal?.aborted) this.deliveryListener?.(delivery)
        },
        onFileBackup: async (file, backup) => this.fileChangeTurn?.backedUp(file, backup),
        onFilesPresented: async (files) => this.fileChangeTurn?.presented(files),
        allowedTools: readOnly
          ? ['search_skills']
          : lightweight
            ? ['create_file', 'read_document', 'present_files', 'ocr_file', 'web_search']
            : undefined,
        readNativeSkills: (requestSignal) => this.client.skills(requestSignal),
        approveOverwrite: async (file) => {
          if (readOnly || lightweight) return false
          // Automatic execution is not consent to replace an existing user file.
          const { confirmAssistantFileOverwrite } = await import('./fileApproval')
          return confirmAssistantFileOverwrite(file, this.turnSignal ?? signal)
        },
        onStage: (name, input) => this.progressListener?.('product-stage', { stage: toolStage(name, input) }),
        onTool: (name, durationMs, failed) =>
          recordMainDiagnostic(this.diagnosticId, 'runtime', 'product-tool-complete', {
            runtime: 'opencode',
            tool: name,
            durationMs,
            failed
          })
      },
      (name, input, requestId) => this.gateway?.observeExecutionArguments(`mcp__assistant__${name}`, input, requestId),
      integrationIds,
      !readOnly && !lightweight ? { token: fileChangeToken, current: () => this.fileChangeTurn } : undefined
    )
    if (!lightweight && !readOnly)
      registerBrowserMcpContext(
        this.key,
        (name, input, requestId) => this.gateway?.observeExecutionArguments(`mcp__browser__${name}`, input, requestId),
        { live: true }
      )
    if (runtimeConfig.mcp?.servers.mcp__desktop_) registerDesktopMcpContext(this.key)
    const password = randomBytes(32).toString('hex')
    const searchBinary = getRipgrepBinaryPath()
    const env = buildOpenCodeEnvironment(
      process.env,
      this.root,
      password,
      await getBinaryPath(),
      searchBinary ? path.dirname(searchBinary) : undefined,
      temporaryDirectory
    )
    signal.throwIfAborted()
    this.recordDiagnostic('search-tool-resolved', {
      bundledSearchAvailable: Boolean(searchBinary)
    })
    const original = takeBinding(runtimeConfig, this.scope)
    const providerHost = original.baseURL
    const managedModel = dailyModel ?? (isZenManagedApiHost(providerHost) ? original.model : undefined)
    let auditClientId = ''
    try {
      auditClientId = configManager.getClientId()
    } catch {
      this.recordDiagnostic('client-identity-unavailable')
    }
    const binding = {
      ...original,
      extraHeaders: {
        ...original.extraHeaders,
        ...buildOpenCodeAuditHeaders(
          providerHost,
          auditClientId,
          app.getVersion(),
          process.platform + '-' + process.arch
        )
      }
    }
    this.stage('local-gateway')
    const gateway = await createOpenCodeGateway({
      previewDirectory: imageStudio?.directory,
      binding,
      record: (id, event, details) => {
        const progressLogAt =
          event === 'tool-input-progress'
            ? this.lastToolInputLogAt
            : event === 'body-progress'
              ? this.lastBodyLogAt
              : undefined
        try {
          if (progressLogAt === undefined || Date.now() - progressLogAt >= 10_000) {
            if (event === 'tool-input-progress') this.lastToolInputLogAt = Date.now()
            if (event === 'body-progress') this.lastBodyLogAt = Date.now()
            recordMainDiagnostic(id, 'transport', event, details)
          }
        } catch {
          /* A diagnostic failure cannot discard real generation progress. */
        }
        // Status callbacks are scoped to the active turn and cannot alter bytes.
        if (id === this.diagnosticId) this.progressListener?.(event, details)
      },
      dailyModel: managedModel,
      session: managedModel ? { sessionId: this.key, modelId: managedModel } : undefined,
      visionCredentials: this.visionOcr ? () => this.visionOcr?.credentials() : undefined
    })
    if (signal.aborted) {
      gateway.stop()
      signal.throwIfAborted()
    }
    this.gateway = gateway
    const expected = makeWireConfig(runtimeConfig, gateway, caps)
    const assistant = expected.mcp?.servers.mcp__assistant_
    registerOpenCodeCompletionGuard(expected, completionPlugin, {
      subagentConcurrency: OPENCODE_SUBAGENT_CONCURRENCY,
      subagentTurnLimit: OPENCODE_SUBAGENT_TURN_LIMIT,
      ...(gateway.previewBridge ? { previewBridge: gateway.previewBridge } : {}),
      ...(fileChangeToken && assistant
        ? { fileBridge: { url: assistant.url.slice(0, -4) + '/file-changes', token: fileChangeToken } }
        : {})
    })
    try {
      this.diagnosticSecrets = [
        password,
        gateway.token,
        ...(gateway.previewBridge ? [gateway.previewBridge.token] : []),
        fileChangeToken,
        ...collectRuntimeSecrets(runtimeConfig),
        ...collectRuntimeSecrets(expected)
      ]
      this.stderr = new OpenCodeStderr(this.diagnosticSecrets)
    } catch {
      // Disable stderr rather than collect it without all known credential masks.
      this.stderrCollectionFailed = true
    }
    const expectedJson = JSON.stringify(expected)
    env.OPENCODE_CONFIG_CONTENT = expectedJson
    signal.throwIfAborted()
    this.stage('executable-resolution')
    this.executable = resolveOpenCodeExecutable()
    this.stage('process-spawn')
    const child = spawn(
      this.executable,
      ['serve', '--stdio', '--hostname', '127.0.0.1', '--port', '0', '--log-level', 'warn'],
      {
        cwd: this.directory,
        env,
        windowsHide: true,
        detached: process.platform !== 'win32',
        stdio: ['pipe', 'pipe', 'pipe']
      }
    )
    this.child = child
    this.childExited = false
    this.recordDiagnostic('process-spawned', { pid: child.pid, executable: this.executable, version: OPENCODE_VERSION })
    // The child may exit between deciding to close stdin and flushing the pipe.
    child.stdin?.on('error', () => undefined)
    child.stderr?.on('data', (chunk: Buffer) => {
      if (this.stderrCollectionFailed) return
      try {
        this.stderr.append(chunk)
      } catch {
        this.stderrCollectionFailed = true
        /* Never interrupt the native pipe or task for diagnostics. */
      }
    })
    child.on('error', (error) => {
      this.flushDiagnostic()
      this.recordDiagnostic('process-error', {
        error,
        phase: this.startupPhase,
        requestedStop: Boolean(this.stopReason)
      })
    })
    child.once('exit', (code, exitSignal) => {
      this.childExited = true
      const unexpected = !this.closed
      const active = this.active
      this.flushDiagnostic()
      this.recordDiagnostic('process-exit', {
        code,
        signal: exitSignal,
        unexpected,
        active,
        phase: this.startupPhase,
        stopReason: this.stopReason
      })
    })
    child.once('close', (code, exitSignal) => {
      this.flushDiagnostic()
      this.recordDiagnostic('process-close', { code, signal: exitSignal, stopReason: this.stopReason })
    })
    const stopOnAbort = () => this.stop('startup-cancelled')
    signal.addEventListener('abort', stopOnAbort, { once: true })
    try {
      this.stage('server-listen')
      const address = await new Promise<string>((resolve, reject) => {
        const timeout = setTimeout(() => finish(new Error('OpenCode startup timed out')), 30_000)
        let output = ''
        const onError = (error: Error) => finish(error)
        const onExit = () => finish(new Error('OpenCode process exited during startup'))
        const onAbort = () => finish(new Error('OpenCode startup cancelled'))
        const onData = (data: Buffer) => {
          const lines = (output + data.toString()).split('\n')
          output = (lines.pop() ?? '').slice(-16_384)
          for (const line of lines) {
            let url: unknown
            try {
              url = JSON.parse(line)?.url
            } catch {
              continue
            }
            const match = typeof url === 'string' && /^http:\/\/127\.0\.0\.1:(\d{1,5})$/.exec(url)
            if (match && Number(match[1]) > 0 && Number(match[1]) <= 65535) {
              finish(undefined, match[0])
              return
            }
          }
        }
        const finish = (error?: Error, url?: string) => {
          clearTimeout(timeout)
          child.off('error', onError)
          child.off('exit', onExit)
          child.stdout?.off('data', onData)
          signal.removeEventListener('abort', onAbort)
          if (error) reject(error)
          else resolve(url!)
        }
        child.once('error', onError)
        child.once('exit', onExit)
        child.stdout?.on('data', onData)
        signal.addEventListener('abort', onAbort, { once: true })
        if (signal.aborted) onAbort()
      })
      child.stdout?.resume()
      child.on('error', () => this.stop('process-error'))
      child.once('exit', (code) => {
        const active = this.active
        const unexpected = !this.closed
        if (code && active && unexpected)
          logger.warn('OpenCode exited during a task', {
            code,
            version: OPENCODE_VERSION,
            operationId: this.diagnosticId
          })
        this.stop('unexpected-exit')
      })
      this.client = new OpenCodeClient(address, password, this.directory)
      this.stage('health-check')
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(30_000)])
      let health: { version?: unknown; pid?: unknown }
      for (;;) {
        try {
          health = await this.client.request<typeof health>('/api/info', 'GET', undefined, deadline)
          break
        } catch (error) {
          if ((error as { status?: number }).status !== 503) throw error
          await delay(100, undefined, { signal: deadline })
        }
      }
      const version = typeof health?.version === 'string' ? health.version : undefined
      const healthy = health?.pid === child.pid && version === OPENCODE_VERSION
      this.observedVersion = version
      this.recordDiagnostic('process-health', { healthy, observedVersion: version, expectedVersion: OPENCODE_VERSION })
      if (!healthy) throw new Error('Unexpected OpenCode runtime version or process identity')
      this.stage('configuration-check')
      const sources = await this.client.request<unknown>('/api/config', 'GET', undefined, signal)
      verifyOpenCodeConfigSources(sources, env.OPENCODE_CONFIG_DIR!, expectedJson)
      this.stage('plugin-check')
      for (;;) {
        const plugins = await this.client.request<{ data: { id: string; state: { status: string } }[] }>(
          '/api/plugin',
          'GET',
          undefined,
          deadline
        )
        const plugin = plugins.data.find(({ id }) => id === 'zen.completion-guard')
        if (plugin?.state.status === 'active') break
        if (plugin?.state.status === 'failed') throw new Error('OpenCode could not load the Zen permission plugin')
        await delay(100, undefined, { signal: deadline })
      }
      this.stage('history-binding')
      assertCurrent(this.scope)
      this.nativeSessionId = verifiedNativeId
      signal.throwIfAborted()
      this.stage('ready')
      logger.info('OpenCode local runtime ready', { version: OPENCODE_VERSION })
    } finally {
      signal.removeEventListener('abort', stopOnAbort)
    }
  }

  async configureTurn(id: string, agent: string, signal: AbortSignal) {
    await this.client.switchAgent(id, agent, signal)
    if (this.turnModel) {
      const { model, providerID, variant } = this.turnModel
      await this.client.switchModel(id, { providerID, id: model, variant }, signal)
    }
  }

  async session(signal: AbortSignal, beforeBinding?: (nativeId: string) => Promise<void>): Promise<string> {
    assertCurrent(this.scope)
    if (this.skillsStale) throw Error('Session changed during startup')
    if (this.nativeSessionId) {
      await this.client.request(`/api/session/${encodeURIComponent(this.nativeSessionId)}`, 'GET', undefined, signal)
      assertCurrent(this.scope)
      return this.nativeSessionId
    }
    const native = await this.client.createSession('Zen AI New Assistant', signal)
    await beforeBinding?.(native.id)
    signal.throwIfAborted()
    await this.bindSession(native.id)
    return native.id
  }

  async bindSession(id: string): Promise<void> {
    assertCurrent(this.scope)
    const temp = this.bindingPath + '.' + randomUUID() + '.tmp'
    await fs.writeFile(temp, JSON.stringify(nativeBinding(this.scope, this.directory, id)), {
      mode: 0o600
    })
    assertCurrent(this.scope)
    await fs.rename(temp, this.bindingPath)
    assertCurrent(this.scope)
    this.nativeSessionId = id
  }

  async stopAndWait(reason?: string): Promise<void> {
    const startup = this.startup
    this.stop(reason)
    await Promise.all([
      startup?.catch(() => undefined),
      waitForRetirement(this.key),
      this.gateway?.waitForPendingQuotaCloses?.(3000)
    ])
  }

  release() {
    this.active = false
    this.detachBudget?.()
    this.detachBudget = undefined
    this.turnClose = undefined
    this.imageContext = undefined
    this.visionOcr?.endTurn()
    this.turnSignal = undefined
    if (this.closed) return
    clearTimeout(this.idleTimer)
    this.idleTimer = setTimeout(() => this.stop('idle-timeout'), 5 * 60_000)
    this.idleTimer.unref()
    touchAssistantMcpContext(this.key)
    touchBrowserMcpContext(this.key)
    touchDesktopMcpContext(this.key)
  }

  get visionOcrRevoked() {
    return this.visionOcr?.revoked() === true
  }

  beginVisionOcrTurn(prompt: string, signal: AbortSignal) {
    if (!this.visionOcr || !this.gateway) return
    this.gateway.beginVisionTurn()
    this.visionOcr.beginTurn(prompt, signal, this.gateway.captureVisionTurn())
  }

  private imageContext?: TurnContext
  private detachBudget?: () => void
  async beginTurn(ctx: TurnContext) {
    if (!this.gateway) throw Error('Gateway unavailable')
    this.turnClose = this.gateway.beginTurn(ctx)
    this.imageContext = ctx
    if (this.imageToolsEnabled) {
      const { openImageBudget } = await import('../../taskBudget')
      this.detachBudget = await openImageBudget(ctx)
      assertCurrent(ctx.scope)
      ctx.signal.throwIfAborted()
    }
  }
  private turnClose?: TurnClose
  async finishTurn() {
    this.imageContext = undefined
    return this.turnClose?.finish(this.closed ? 'stop' : 'success')
  }

  renewCapabilities() {
    this.caps?.renew?.()
  }
  activate() {
    clearTimeout(this.idleTimer)
    this.caps?.renew?.()
    this.active = true
  }

  setDiagnosticOperation(id: string | undefined, signal?: AbortSignal) {
    if (id !== this.diagnosticId) {
      this.stderr = new OpenCodeStderr(this.diagnosticSecrets)
      this.lastToolInputLogAt = this.lastBodyLogAt = 0
    }
    this.diagnosticId = id
    if (signal) this.turnSignal = signal
    this.gateway?.setOperation(id)
  }

  setProgressListener(listener: ((event: string, details: Record<string, unknown>) => void) | undefined) {
    this.progressListener = listener
  }

  setDeliveryListener(listener: ((delivery: AssistantDelivery) => void) | undefined) {
    this.deliveryListener = listener
  }

  observeToolArguments(toolCallId: string, toolName: string, input: unknown, nativeToolCallId?: string) {
    try {
      this.gateway?.observeNativeToolArguments(toolCallId, toolName, input, nativeToolCallId)
    } catch {
      /* Audit failure must not interrupt the native task. */
    }
  }

  observeNestedToolArguments(callId: string, index: number, toolName: string, input: unknown) {
    this.gateway?.observeNestedToolArguments(callId, index, toolName, input)
  }

  stop(reason = 'requested-stop'): void {
    if (this.closed) return
    this.stopReason = reason
    this.closed = true
    this.imageContext = undefined
    this.profileSnapshot = undefined
    this.unsubscribe()
    this.caps?.revoke()
    this.startupController.abort(new DOMException('OpenCode process stopped', 'AbortError'))
    this.progressListener = undefined
    this.deliveryListener = undefined
    this.visionOcr?.revoke()
    this.gateway?.stop()
    clearTimeout(this.idleTimer)
    if (this.caps) {
      cleanupAssistantMcpContext(this.key)
      cleanupBrowserMcpContext(this.key)
      cleanupDesktopMcpContext(this.key)
    }
    if (processes.get(this.key) === this) processes.delete(this.key)
    const child = this.child
    const pid = child?.pid
    if (!child || !pid || this.childExited || child.exitCode !== null || child.signalCode !== null) return
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
    retiring.set(this.key, exited)
    void exited.then(() => {
      if (retiring.get(this.key) === exited) retiring.delete(this.key)
    })
    const terminate = () => {
      if (this.childExited) return
      if (process.platform === 'win32') {
        const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
        const fallbackKill = () => {
          if (!this.childExited) child.kill()
        }
        killer.once('error', fallbackKill)
        killer.once('exit', (code) => {
          if (code !== 0) fallbackKill()
        })
      } else {
        try {
          process.kill(-pid, 'SIGTERM')
        } catch {
          this.child?.kill()
        }
        const timer = setTimeout(() => {
          try {
            process.kill(-pid, 'SIGKILL')
          } catch {
            /* Already stopped. */
          }
        }, 1500)
        child.once('exit', () => clearTimeout(timer))
        timer.unref()
      }
    }
    const gracePeriod = setTimeout(terminate, 1500)
    child.once('exit', () => clearTimeout(gracePeriod))
    gracePeriod.unref()
    child.stdin?.end()
  }
}

onProfileChanged((owner) => {
  for (const runtime of processes.values())
    if (runtime.scope.ownerKey === owner) {
      runtime.profileSnapshot = undefined
      runtime.skillsStale = true
    }
})
export async function getOpenCodeProcess(
  key: string,
  directory: string,
  config: unknown,
  roots: string[],
  signal: AbortSignal,
  onStarting?: () => void,
  diagnosticId?: string,
  dailyModel?: string,
  integrationIds: string[] = [],
  authorizedVision?: AuthorizedVisionModel
): Promise<OpenCodeProcess> {
  assertAssistantDataAvailable()
  const shutdownSignal = shutdownController.signal
  shutdownSignal.throwIfAborted()
  if (skillMutation) throw new Error('Skill files are being updated; start the task after the update finishes')
  if (reservations.has(key) || processes.get(key)?.active)
    throw Object.assign(new Error('This new assistant session already has an active task'), {
      name: 'OpenCodeSessionBusyError',
      zenFailureStage: 'runtime-startup',
      zenRuntimeId: 'opencode'
    })
  reservations.add(key)
  try {
    signal.throwIfAborted()
    const lease = await captureAccount(key, directory)
    const revision = await profileRevision(lease)
    assertCurrent(lease)
    const cfg = config as OpenCodeConfig
    const selected = cfg.providers?.[OPENCODE_PROVIDER_ID]?.settings
    const catalog =
      cfg.default_agent === 'build' && selected?.apiKey && (dailyModel || isZenManagedApiHost(selected.baseURL))
        ? await probeAssistantImageAccess(
            { id: 'zen', name: 'Zen API', apiHost: selected.baseURL, apiKey: selected.apiKey, models: [] },
            lease
          )
        : undefined
    assertCurrent(lease)
    signal.throwIfAborted()
    const configHash = hash(JSON.stringify([config, dailyModel, authorizedVision, lease, revision, catalog]))
    let runtime = processes.get(key)
    if (
      runtime &&
      (runtime.visionOcrRevoked ||
        runtime.skillsStale ||
        runtime.configHash !== configHash ||
        runtime.directory !== directory ||
        !touchAssistantMcpContext(key) ||
        ((config as OpenCodeConfig).default_agent === 'build' && !touchBrowserMcpContext(key)) ||
        ((config as OpenCodeConfig).mcp?.servers.mcp__desktop_ && !touchDesktopMcpContext(key)))
    ) {
      await runtime.stopAndWait()
      runtime = undefined
    }
    if (!runtime) {
      await waitForRetirement(key, AbortSignal.any([signal, shutdownSignal]))
      shutdownSignal.throwIfAborted()
      signal.throwIfAborted()
      if (processes.size >= 4) {
        const idle = [...processes.values()].find((candidate) => !candidate.active)
        idle?.stop()
        if (processes.size >= 4) throw new Error('Too many concurrent new assistant sessions; stop another task first')
      }
      assertCurrent(lease)
      runtime = new OpenCodeProcess(key, directory, configHash, lease, revision, catalog)
      runtime.setDiagnosticOperation(diagnosticId, signal)
      processes.set(key, runtime)
      try {
        onStarting?.()
        await runtime.start(config, roots, signal, dailyModel, integrationIds, authorizedVision)
      } catch (error) {
        runtime.stop()
        throw error
      }
    }
    shutdownSignal.throwIfAborted()
    runtime.setDiagnosticOperation(diagnosticId, signal)
    assertCurrent(lease)
    runtime.activate()
    touchAssistantMcpContext(key)
    touchBrowserMcpContext(key)
    touchDesktopMcpContext(key)
    return runtime
  } finally {
    reservations.delete(key)
  }
}

export function stopOpenCodeProcesses(): Promise<void> {
  if (shutdown) return shutdown
  shutdownController.abort(new DOMException('Zen AI is shutting down', 'AbortError'))
  const retiringProcesses = [...retiring.keys()].map((key) => waitForRetirement(key))
  const stoppingProcesses = [...processes.values()].map((runtime) => runtime.stopAndWait('app-shutdown'))
  shutdown = Promise.allSettled([...retiringProcesses, ...stoppingProcesses]).then((results) => {
    const failures = results.flatMap((result) => (result.status === 'rejected' ? [result.reason] : []))
    if (failures.length) throw new AggregateError(failures, 'OpenCode shutdown did not finish')
  })
  return shutdown
}

export function flushOpenCodeDiagnostic(id: string): void {
  for (const runtime of processes.values()) runtime.flushMatchingDiagnostic(id)
}

/** Never interrupt an active task. Its next user-requested turn gets a fresh inventory. */
export function invalidateOpenCodeSkillInventory(): void {
  for (const runtime of processes.values()) {
    runtime.skillsStale = true
    if (!runtime.active) runtime.stop()
  }
}

export function hasActiveOpenCodeTask(): boolean {
  return reservations.size > 0 || [...processes.values()].some((runtime) => runtime.active)
}

export function hasOpenCodeDataActivity(): boolean {
  return skillMutation || hasActiveOpenCodeTask()
}

/** Called only under the data-operation gate. Stop idle servers, never live tasks. */
export async function quiesceOpenCodeData(): Promise<void> {
  if (hasOpenCodeDataActivity()) throw new Error('Stop active assistant tasks before copying their history')
  await Promise.all([...processes.values()].map((runtime) => runtime.stopAndWait()))
  await Promise.all([...retiring.keys()].map((key) => waitForRetirement(key)))
}

/** Read an existing local server only. Never start/prepare a runtime for inspection. */
export async function inspectOpenCodeSkills(key: string) {
  const runtime = processes.get(key)
  if (!runtime) return { status: 'not-running' as const, refreshRequired: false, skills: [] }
  if (!runtime.ready || !runtime.client)
    return { status: 'starting' as const, refreshRequired: runtime.skillsStale, skills: [] }
  try {
    const value = await runtime.client.skills(AbortSignal.timeout(3000))
    if (!Array.isArray(value)) throw new Error('Unexpected native inventory')
    return {
      status: 'observed' as const,
      refreshRequired: runtime.skillsStale,
      skills: value
        .slice(0, 1000)
        .flatMap((item) =>
          typeof item?.name === 'string' && typeof item?.location === 'string'
            ? [{ name: item.name.slice(0, 256), path: item.location.slice(0, 4096) }]
            : []
        )
    }
  } catch {
    return { status: 'unavailable' as const, refreshRequired: runtime.skillsStale, skills: [] }
  }
}

export async function withOpenCodeSkillMutation<T>(
  work: () => Promise<T>,
  mode: 'exclusive' | 'add-only' = 'exclusive'
): Promise<T> {
  assertAssistantDataAvailable()
  if (skillMutation || (mode === 'exclusive' && hasActiveOpenCodeTask()))
    throw new Error('Stop active new-assistant tasks before updating Skill files')
  skillMutation = true
  try {
    return await work()
  } finally {
    skillMutation = false
  }
}

/** Copy durable native history only while both sessions are exclusively reserved. */
export async function copyOpenCodeHistory(
  sourceKey: string,
  targetKey: string,
  sourceDirectory?: string,
  targetDirectory?: string
): Promise<void> {
  assertAssistantDataAvailable()
  if (sourceKey === targetKey) throw new Error('Cannot fork a session into itself')
  for (const key of [sourceKey, targetKey]) {
    if (reservations.has(key) || processes.get(key)?.active)
      throw new Error('Stop the task before changing native history')
  }
  const sourceStamp = scopeStamp(sourceKey),
    targetStamp = scopeStamp(targetKey)
  reservations.add(sourceKey)
  reservations.add(targetKey)
  try {
    await processes.get(sourceKey)?.stopAndWait()
    await processes.get(targetKey)?.stopAndWait()
    await waitForRetirement(sourceKey)
    await waitForRetirement(targetKey)
    assertCurrent(sourceStamp)
    assertCurrent(targetStamp)
    if (!sourceDirectory || !targetDirectory) throw Error('Missing history authorization')
    const [from, to] = await Promise.all([
      captureAccount(sourceKey, sourceDirectory),
      captureAccount(targetKey, targetDirectory)
    ])
    if (from.ownerKey !== to.ownerKey) throw Error('History owner mismatch')
    const revision = await profileRevision(from)
    const source = scopedRoot(openCodeSessionDirectory(sourceKey, getDataPath(OPENCODE_DATA_DIRECTORY)), from, revision)
    const target = scopedRoot(openCodeSessionDirectory(targetKey, getDataPath(OPENCODE_DATA_DIRECTORY)), to, revision)
    await assertOpenCodeStorage(source)
    await assertOpenCodeStorage(target)
    const binding = JSON.parse(await fs.readFile(path.join(source, 'binding.json'), 'utf8'))
    if (!ownedBinding(binding, from, sourceDirectory)) throw Error('History owner mismatch')
    assertCurrent(to)
    await fs.mkdir(path.dirname(target), { recursive: true })
    // mkdir without recursive fails if the destination already contains history.
    await fs.mkdir(target)
    await fs.cp(path.join(source, 'data'), path.join(target, 'data'), {
      recursive: true,
      errorOnExist: true,
      force: false
    })
    assertCurrent(from)
    assertCurrent(to)
    if ((await profileRevision(to)) !== revision) throw Error('Profile changed')
    assertCurrent(from)
    await fs.writeFile(
      path.join(target, 'binding.json'),
      JSON.stringify(nativeBinding(to, targetDirectory, binding.id)),
      { flag: 'wx', mode: 0o600, flush: true }
    )
  } finally {
    reservations.delete(sourceKey)
    reservations.delete(targetKey)
  }
}

/** Explicit reset/deletion only. Retain a recoverable native-history archive. */
export async function archiveOpenCodeSession(
  key: string,
  afterArchive?: () => Promise<void>,
  scope?: ScopeLease
): Promise<void> {
  assertAssistantDataAvailable()
  if (reservations.has(key) || processes.get(key)?.active)
    throw new Error('Stop the new assistant task before clearing or deleting its session')
  reservations.add(key)
  try {
    const runtime = processes.get(key)
    clearPendingVisionAttachments(key)
    await runtime?.stopAndWait()
    await waitForRetirement(key)
    const base = path.join(getDataPath(OPENCODE_DATA_DIRECTORY), hash(key))
    if (scope && scope.sessionId !== key) throw Error('History owner mismatch')
    const root = scope ? scopedRoot(base, scope, await profileRevision(scope)) : base
    if (scope) await assertOpenCodeStorage(root)
    const archive = path.join(getDataPath(OPENCODE_DATA_DIRECTORY), `archived-${hash(key)}-${randomUUID()}`)
    let moved = false
    // Both paths are fixed descendants of the app-owned OpenCode data folder.
    for (let attempt = 0; ; attempt++) {
      try {
        await fs.rename(root, archive)
        moved = true
        break
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') break
        if (attempt >= 3) throw error
        await new Promise((resolve) => setTimeout(resolve, 500))
      }
    }
    // Keep the lease until display-history cleanup completes as well.
    // A new prompt must not start between resetting native and UI history.
    try {
      await afterArchive?.()
    } catch (error) {
      if (moved) {
        await fs.rename(archive, root).catch(() => {
          logger.warn('Native history retained in archive after display reset failed')
        })
      }
      throw error
    }
  } finally {
    reservations.delete(key)
  }
}
