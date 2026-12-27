import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'

import { captureScope } from '../src/main/services/accountScope'
import { OpenCodeClient, type OpenCodeEvent } from '../src/main/services/agents/services/opencode/client'
import {
  buildOpenCodeEnvironment,
  OPENCODE_VERSION,
  type OpenCodeConfig
} from '../src/main/services/agents/services/opencode/config'
import type { TransportEvent } from '../src/main/services/agents/services/opencode/gateway'
import {
  prepareOpenCodeOfflineConfig,
  registerOpenCodeCompletionGuard
} from '../src/main/services/agents/services/opencode/offline'
import { makeWireConfig, takeBinding } from '../src/main/services/agents/services/opencode/runtimeSecrets'
import {
  assertNoHostOpenCodeConfig,
  verifyOpenCodeConfigSources
} from '../src/main/services/agents/services/opencode/startup'
import { newOpenCodeMessageId } from '../src/main/services/agents/services/opencode/turnInput'
import { admitRoot, beginRoot } from '../src/main/services/agents/turnContext'

export async function smokeGateway(
  config: OpenCodeConfig,
  signal: AbortSignal,
  record: TransportEvent = () => {},
  sessionId = 'fixture',
  dailyModel?: string,
  cache = false,
  previewDirectory?: string
) {
  const { createOpenCodeGateway } = await import('../src/main/services/agents/services/opencode/gateway')
  const scope = await captureScope({ sessionId })
  const binding = takeBinding(config, scope)
  assert.equal(new URL(binding.baseURL).hostname, '127.0.0.1')
  const gateway = await createOpenCodeGateway({
    binding,
    previewDirectory,
    record,
    dailyModel,
    approvedModels: Object.keys(config.providers['zen-selected'].models),
    session: cache ? { sessionId, modelId: binding.model } : undefined
  })
  const wire = makeWireConfig(config, gateway, {
    bearer: (p) => 'fixture-' + (typeof p === 'string' ? p : 'integration'),
    revoke: () => {}
  })
  assert(!binding.apiKey || !JSON.stringify(wire).includes(binding.apiKey))
  assert(!JSON.stringify(wire).includes('fixture-application-secret'))
  return {
    ...gateway,
    wire,
    open: (ctx = beginRoot(admitRoot(sessionId), scope, signal)) => gateway.beginTurn(ctx),
    newTurn: () => beginRoot(admitRoot(sessionId), scope, signal)
  }
}

export function smokeArguments() {
  const args = process.argv.slice(2).filter((arg) => arg !== '--')
  const modes = args.filter((arg) => arg.startsWith('--'))
  const paths = args.filter((arg) => !arg.startsWith('--'))
  assert(modes.length <= 1 && paths.length <= 1, 'Expected at most one scenario and a resources directory')
  return { mode: modes[0], resources: paths[0] ? path.resolve(paths[0]) : undefined }
}

function resolveBinary(resources?: string) {
  const platform = process.platform === 'win32' ? 'windows' : process.platform
  const target = platform + '-' + process.arch
  const binary = process.platform === 'win32' ? 'opencode.exe' : 'opencode'
  if (resources) return path.join(resources, 'opencode', target, binary)
  const require = createRequire(__filename)
  const wrapper = require.resolve('@opencode/cli/package.json')
  assert.equal(JSON.parse(readFileSync(wrapper, 'utf8')).version, OPENCODE_VERSION)
  const platformRequire = createRequire(wrapper)
  for (const suffix of process.arch === 'x64' ? ['-baseline', ''] : ['']) {
    try {
      const manifest = platformRequire.resolve('@opencode/cli-' + target + suffix + '/package.json')
      const executable = path.join(path.dirname(manifest), 'bin', binary)
      if (JSON.parse(readFileSync(manifest, 'utf8')).version === OPENCODE_VERSION && existsSync(executable))
        return executable
    } catch {
      // Try the next supported CPU package.
    }
  }
  throw new Error('Pinned OpenCode binary missing for ' + target)
}

export async function startSmokeRuntime(options: {
  root: string
  workspace: string
  resources?: string
  config: OpenCodeConfig
  signal: AbortSignal
  previewBridge?: { url: string; token: string }
  fileBridge?: { url: string; token: string }
  environment?: NodeJS.ProcessEnv
  toolBinDir?: string
  temporaryDirectory?: string
  subagentConcurrency?: number
  subagentTurnLimit?: number
}) {
  const { root, workspace, resources, config } = options
  const binary = resolveBinary(resources)
  const password = randomBytes(24).toString('hex')
  await assertNoHostOpenCodeConfig()
  const plugin = await prepareOpenCodeOfflineConfig(
    root,
    resources ? path.join(resources, 'opencode-runtime') : path.resolve(__dirname, '../resources/opencode-runtime')
  )
  registerOpenCodeCompletionGuard(config, plugin, {
    ...(options.previewBridge ? { previewBridge: options.previewBridge } : {}),
    ...(options.fileBridge ? { fileBridge: options.fileBridge } : {}),
    subagentConcurrency: options.subagentConcurrency ?? 2,
    subagentTurnLimit: options.subagentTurnLimit ?? 16
  })
  const env = buildOpenCodeEnvironment(
    process.env,
    root,
    password,
    options.toolBinDir,
    undefined,
    options.temporaryDirectory
  )
  for (const name of Object.keys(env)) if (/^(?:https?|all|no)_proxy$/i.test(name)) delete env[name]
  // All configured services use loopback. Reject accidental proxy-aware outbound requests.
  const expectedConfig = JSON.stringify(config)
  Object.assign(env, {
    HTTP_PROXY: 'http://127.0.0.1:1',
    HTTPS_PROXY: 'http://127.0.0.1:1',
    ALL_PROXY: 'http://127.0.0.1:1',
    NO_PROXY: '127.0.0.1,localhost,::1',
    ...options.environment,
    OPENCODE_CONFIG_CONTENT: expectedConfig
  })
  await mkdir(env.TMPDIR!, { recursive: true })
  const started = performance.now()
  const child = spawn(binary, ['serve', '--stdio', '--hostname', '127.0.0.1', '--port', '0', '--log-level', 'warn'], {
    cwd: workspace,
    env,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe']
  })
  child.stdin.on('error', () => undefined)
  let stderr = ''
  child.stderr.on('data', (data) => {
    stderr = (stderr + data).slice(-12_000)
  })
  const exit = new Promise<void>((resolve) => child.once('close', () => resolve()))
  const stop = async () => {
    child.stdin.end()
    await Promise.race([exit, delay(2500, undefined, { ref: false })])
    if (child.exitCode === null && child.signalCode === null) {
      child.kill()
      await exit
    }
  }
  const deadline = AbortSignal.any([options.signal, AbortSignal.timeout(25_000)])
  try {
    const address = await new Promise<string>((resolve, reject) => {
      const lines = createInterface({ input: child.stdout })
      const abort = () => reject(deadline.reason)
      child.once('error', reject)
      lines.once('close', () => reject(new Error('OpenCode stdio closed before readiness')))
      deadline.addEventListener('abort', abort, { once: true })
      lines.on('line', (line) => {
        try {
          const { url } = JSON.parse(line)
          if (typeof url !== 'string' || !/^http:\/\/127\.0\.0\.1:\d+$/.test(url)) return
          deadline.removeEventListener('abort', abort)
          resolve(url)
        } catch {
          // Only the JSON readiness line may set the server address.
        }
      })
    })
    const client = new OpenCodeClient(address, password, workspace)
    for (;;) {
      try {
        const info = await client.request<{ version: string; pid: number }>('/api/info', 'GET', undefined, deadline)
        assert.equal(info.version, OPENCODE_VERSION)
        assert.equal(info.pid, child.pid)
        break
      } catch (error) {
        if ((error as { status?: number }).status !== 503) throw error
        await delay(100, undefined, { signal: deadline })
      }
    }
    const sources = await client.request('/api/config', 'GET', undefined, deadline)
    verifyOpenCodeConfigSources(sources, env.OPENCODE_CONFIG_DIR!, expectedConfig)
    await assert.rejects(
      client.request('/api/pair', 'POST', undefined, deadline),
      (error: unknown) => (error as { status?: number }).status === 403,
      'The local runtime must refuse to create a pairing code'
    )
    for (;;) {
      const { data } = await client.request<{ data: { id: string; state: { status: string } }[] }>(
        '/api/plugin',
        'GET',
        undefined,
        deadline
      )
      const pluginStatus = data.find(({ id }) => id === 'zen.completion-guard')?.state.status
      if (pluginStatus === 'active') break
      assert.notEqual(pluginStatus, 'failed', 'Zen plugin failed to activate')
      await delay(100, undefined, { signal: deadline })
    }
    return {
      address,
      binary,
      client,
      password,
      pluginStatus: 'active' as const,
      stop,
      startupMs: Math.round(performance.now() - started)
    }
  } catch (error) {
    await stop()
    throw new Error('OpenCode failed to start: ' + stderr, { cause: error })
  }
}

export const executionTerminal = (event: OpenCodeEvent) =>
  /^session\.execution\.(?:succeeded|failed|interrupted)$/.test(event.type)

export async function observeTurn(
  client: OpenCodeClient,
  id: string,
  submit: () => Promise<unknown>,
  signal: AbortSignal,
  onEvent?: (event: OpenCodeEvent) => Promise<void>
) {
  const watcher = new AbortController()
  const stream = client.events(AbortSignal.any([signal, watcher.signal, AbortSignal.timeout(45_000)]))
  const events: OpenCodeEvent[] = []
  try {
    await stream.next()
    const observe = (async () => {
      for await (const event of stream) {
        if ((event.data.form?.sessionID ?? event.data.sessionID) !== id) continue
        events.push(event)
        await onEvent?.(event)
        if (executionTerminal(event)) return event
      }
      throw new Error('OpenCode event stream closed before the session completed')
    })()
    const [terminal] = await Promise.all([observe, submit()])
    await client.waitForIdle(id, signal)
    return { terminal, events }
  } finally {
    watcher.abort()
    await stream.return(undefined).catch(() => undefined)
  }
}

export function smokePrompt(client: OpenCodeClient, id: string, text: string, signal: AbortSignal) {
  return client.prompt(id, { id: newOpenCodeMessageId(), text }, signal)
}
