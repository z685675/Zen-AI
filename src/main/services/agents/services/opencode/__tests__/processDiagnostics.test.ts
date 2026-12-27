import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'

import type { Model, Provider } from '@types'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { getOpenCodeTempDirectory } from '../workspace'

const mocks = vi.hoisted(() => ({
  spawn: vi.fn(),
  execFile: vi.fn(),
  access: vi.fn(),
  lstat: vi.fn(),
  read: vi.fn(),
  mkdir: vi.fn(),
  resolve: vi.fn(),
  record: vi.fn(),
  request: vi.fn(),
  gateway: vi.fn(),
  gatewayStop: vi.fn(),
  nativeArguments: vi.fn(),
  executionArguments: vi.fn(),
  approve: vi.fn()
}))
vi.mock('node:child_process', () => ({ spawn: mocks.spawn, execFile: mocks.execFile }))
vi.mock('node:fs/promises', () => ({
  realpath: async (value: string) => value,
  default: {
    access: mocks.access,
    readFile: mocks.read,
    mkdir: mocks.mkdir,
    lstat: mocks.lstat,
    realpath: async (value: string) => value
  }
}))
vi.mock('@main/utils', () => ({
  getDataPath: (name: string) => `/owned/${name}`,
  getResourcePath: () => '/resources',
  toAsarUnpackedPath: (path: string) => path
}))
vi.mock('@main/services/DiagnosticEvidenceService', () => ({ recordMainDiagnostic: mocks.record }))
vi.mock('@main/mcpServers/assistantImageAccess', () => ({ probeAssistantImageAccess: vi.fn(async () => undefined) }))
vi.mock('@main/services/ConfigManager', () => ({ configManager: { getClientId: () => 'test-installation' } }))
vi.mock('@main/utils/process', () => ({ getBinaryPath: async () => '/owned/tools' }))
vi.mock('@main/apiServer/routes/assistant-mcp', () => ({
  registerAssistantMcpContext: vi.fn(),
  cleanupAssistantMcpContext: vi.fn(),
  touchAssistantMcpContext: () => true
}))
vi.mock('@main/apiServer/routes/browser-mcp', () => ({
  registerBrowserMcpContext: vi.fn(),
  cleanupBrowserMcpContext: vi.fn(),
  touchBrowserMcpContext: () => true
}))
vi.mock(import('../offline'), async (original) => ({
  ...(await original()),
  prepareOpenCodeOfflineConfig: vi.fn(async () => '/owned/zen-runtime')
}))
vi.mock('../executable', () => ({ resolveOpenCodeExecutable: mocks.resolve }))
vi.mock('../gateway', () => ({ createOpenCodeGateway: mocks.gateway }))
vi.mock('../fileApproval', () => ({ confirmAssistantFileOverwrite: mocks.approve }))
vi.mock('../client', () => ({
  OpenCodeClient: class {
    request = mocks.request
    skills = (signal?: AbortSignal) => mocks.request('/api/skill', 'GET', undefined, signal)
  }
}))

let child: EventEmitter & {
  stdin: PassThrough
  stdout: PassThrough
  stderr: PassThrough
  pid: number
  exitCode: null
  signalCode: null
  kill: ReturnType<typeof vi.fn>
}
const children = new Map<number, typeof child>()
let terminateChild: (pid: number) => void
let launch: 'listen' | 'error' | 'exit' | 'wait' = 'listen'
const config = () => ({
  default_agent: 'build',
  model: { providerID: 'zen-selected', model: 'mock' },
  plugins: ['-opencode.browser'],
  providers: {
    'zen-selected': {
      package: '@opencode/ai/providers/openai-compatible',
      settings: {
        baseURL: 'http://localhost/v1',
        apiKey: 'opaque-api-secret'
      },
      headers: { 'X-Custom': 'opaque-header-secret' }
    }
  },
  mcp: {
    servers: {
      zen: {
        url: 'http://127.0.0.1:1/v1/assistant/session/mcp',
        headers: { Authorization: 'Bearer opaque-mcp-secret' }
      }
    }
  },
  permissions: [{ action: '*', resource: '*', effect: 'deny' }]
})

beforeEach(() => {
  vi.resetModules()
  vi.clearAllMocks()
  launch = 'listen'
  mocks.record.mockImplementation(() => undefined)
  mocks.access.mockResolvedValue(undefined)
  mocks.lstat.mockRejectedValue(Object.assign(new Error('missing host config'), { code: 'ENOENT' }))
  mocks.mkdir.mockResolvedValue(undefined)
  mocks.read.mockRejectedValue(Object.assign(new Error('missing binding'), { code: 'ENOENT' }))
  mocks.resolve.mockReturnValue('/owned/runtime/opencode')
  mocks.approve.mockResolvedValue(true)
  mocks.gateway.mockResolvedValue({
    baseURL: 'http://127.0.0.1:9876/v1',
    token: 'opaque-gateway-secret',
    stop: mocks.gatewayStop,
    observeNativeToolArguments: mocks.nativeArguments,
    observeExecutionArguments: mocks.executionArguments,
    setOperation: vi.fn()
  })
  children.clear()
  let pid = 987654
  terminateChild = (id) => {
    const stopped = children.get(id)
    queueMicrotask(() => stopped?.emit('exit', null, 'SIGTERM'))
  }
  vi.spyOn(process, 'kill').mockImplementation((id) => {
    terminateChild(Math.abs(id))
    return true
  })
  mocks.spawn.mockImplementation((executable: string, args: string[]) => {
    if (executable === 'taskkill') {
      terminateChild(Number(args[1]))
      return new EventEmitter()
    }
    const spawned = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      pid: pid++,
      exitCode: null,
      signalCode: null,
      kill: vi.fn()
    })
    child = spawned
    children.set(spawned.pid, spawned)
    spawned.once('exit', () => children.delete(spawned.pid))
    queueMicrotask(() => {
      if (launch === 'listen') {
        spawned.stdout.write('{"url":"http://127.0.')
        spawned.stdout.write('0.1:12345"}\r\n')
      }
      if (launch === 'error') spawned.emit('error', Object.assign(new Error('EACCES'), { code: 'EACCES' }))
      if (launch === 'exit') {
        spawned.stderr.write('opaque-api-secret startup failed\n')
        spawned.emit('exit', 7, null)
      }
    })
    return spawned
  })
  mocks.execFile.mockImplementation((_file, _args, _options, callback) => {
    callback(null, '\r\n    SystemRoot    REG_SZ    C:\\Windows\r\n')
  })
  mocks.request.mockImplementation(async (route: string) => {
    if (route === '/api/info') return { pid: child.pid, version: '2.5.1' }
    if (route === '/api/plugin') return { data: [{ id: 'zen.completion-guard', state: { status: 'active' } }] }
    if (route === '/api/config') {
      const { env } = mocks.spawn.mock.calls.filter((call) => call[0] !== 'taskkill').at(-1)![2]
      return [
        { type: 'directory', path: env.OPENCODE_CONFIG_DIR },
        { type: 'document', info: JSON.parse(env.OPENCODE_CONFIG_CONTENT) }
      ]
    }
  })
})
afterEach(async () => {
  const mod = await import('../process')
  const shutdown = mod.stopOpenCodeProcesses()
  for (const running of children.values()) running.emit('exit', null, 'SIGTERM')
  await shutdown
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const events = (id: string) => mocks.record.mock.calls.filter((call) => call[0] === id)
const start = async (key = 'session', id = 'turn-1', signal = new AbortController().signal) => {
  const mod = await import('../process')
  return mod.getOpenCodeProcess(key, '/workspace', config(), ['/workspace'], signal, undefined, id)
}

describe('OpenCode operation-scoped lifecycle evidence', () => {
  it('waits for gateway setup during shutdown, closes the late gateway and never spawns a child', async () => {
    const creating = Promise.withResolvers<void>()
    const gateway = Promise.withResolvers<{ baseURL: string; token: string; stop: typeof mocks.gatewayStop }>()
    mocks.gateway.mockImplementationOnce(() => {
      creating.resolve()
      return gateway.promise
    })
    const startup = start()
    const rejected = expect(startup).rejects.toMatchObject({ name: 'AbortError' })
    await creating.promise

    const { stopOpenCodeProcesses } = await import('../process')
    const shutdown = stopOpenCodeProcesses()
    expect(stopOpenCodeProcesses()).toBe(shutdown)
    const finished = vi.fn()
    void shutdown.then(finished)
    await Promise.resolve()
    expect(finished).not.toHaveBeenCalled()

    gateway.resolve({ baseURL: 'http://127.0.0.1:9876/v1', token: 'fixture', stop: mocks.gatewayStop })
    await rejected
    await shutdown
    expect(mocks.gatewayStop).toHaveBeenCalledOnce()
    expect(mocks.spawn).not.toHaveBeenCalled()
  })

  it('waits for an already running child to exit before completing shutdown', async () => {
    await start()
    const exited = Promise.withResolvers<void>()
    terminateChild = (pid) => {
      void exited.promise.then(() => children.get(pid)?.emit('exit', null, 'SIGTERM'))
    }
    const { stopOpenCodeProcesses } = await import('../process')
    const shutdown = stopOpenCodeProcesses()
    expect(child.stdin.writableEnded).toBe(true)
    const finished = vi.fn()
    void shutdown.then(finished)
    await Promise.resolve()
    expect(finished).not.toHaveBeenCalled()
    expect(mocks.gatewayStop).toHaveBeenCalledOnce()

    exited.resolve()
    await shutdown
    expect(finished).toHaveBeenCalledOnce()
  })

  it('uses an authenticated isolated stdio child with the v2 permission gate and data root', async () => {
    const runtime = await start()
    const [, args, options] = mocks.spawn.mock.calls[0]
    expect(args).toEqual(['serve', '--stdio', '--hostname', '127.0.0.1', '--port', '0', '--log-level', 'warn'])
    expect(options.stdio).toEqual(['pipe', 'pipe', 'pipe'])
    expect(options.env.OPENCODE_DB.replaceAll('\\', '/')).toMatch(
      /\/owned\/OpenCodeV2\/.+\/scope-[a-f0-9]{64}\/data\/opencode\.db$/
    )
    expect(options.env.OPENCODE_PASSWORD).toMatch(/^[a-f0-9]{64}$/)
    expect(JSON.stringify([args, options.env])).not.toMatch(
      /opaque-(api|header|mcp)-secret|ZEN_FILE_CHANGES_(AUTH|TOKEN)/
    )
    expect(options.env.OPENCODE_CONFIG_PROJECT_DISABLE).toBe('1')
    expect(JSON.parse(options.env.OPENCODE_CONFIG_CONTENT)).toMatchObject({
      providers: { 'zen-selected': { settings: { baseURL: 'http://127.0.0.1:9876/v1' } } },
      permissions: [{ action: '*', resource: '*', effect: 'deny' }],
      plugins: [
        '-opencode.browser',
        { package: '/owned/zen-runtime', options: { mode: 'build', subagentConcurrency: 2, subagentTurnLimit: 16 } }
      ]
    })
    runtime.release()
  })

  it('refuses a system-managed configuration before starting native discovery on Linux', async () => {
    const { assertNoHostOpenCodeConfig } = await import('../startup')
    mocks.lstat.mockResolvedValueOnce({})
    await expect(assertNoHostOpenCodeConfig('linux')).rejects.toThrow('cannot isolate')
    expect(mocks.lstat).toHaveBeenCalledWith('/etc/opencode')
    expect(mocks.read).not.toHaveBeenCalled()
  })

  it.each(['', 'opencode.json', 'opencode.jsonc'])(
    'blocks a Windows managed directory or file (%j) on the registry system drive',
    async (name) => {
      const { assertNoHostOpenCodeConfig } = await import('../startup')
      vi.stubEnv('ProgramData', 'X:\\private')
      try {
        mocks.execFile.mockImplementationOnce((_file, _args, _options, callback) =>
          callback(null, '    SystemRoot    REG_SZ    D:\\Windows\r\n')
        )
        const candidate = 'D:\\ProgramData\\opencode' + (name ? '\\' + name : '')
        mocks.lstat.mockImplementation(async (file) => {
          if (file === candidate) return {}
          throw Object.assign(new Error('missing'), { code: 'ENOENT' })
        })
        await expect(assertNoHostOpenCodeConfig('win32')).rejects.toThrow('cannot isolate')
        expect(mocks.lstat).toHaveBeenCalledWith(candidate)
        expect(mocks.lstat).not.toHaveBeenCalledWith('X:\\private\\opencode\\' + name)
      } finally {
        vi.unstubAllEnvs()
      }
    }
  )

  it('fails closed when Windows system configuration cannot be verified', async () => {
    const { assertNoHostOpenCodeConfig } = await import('../startup')
    mocks.execFile.mockImplementationOnce((_file, _args, _options, callback) =>
      callback(new Error('Registry unavailable'))
    )
    await expect(assertNoHostOpenCodeConfig('win32')).rejects.toThrow('Could not verify isolation')
    expect(mocks.lstat).not.toHaveBeenCalled()
  })

  it('rejects a listener when its pid doesn’t match the owned native child', async () => {
    mocks.request.mockResolvedValueOnce({ pid: 987653, version: '2.5.1' })
    await expect(start()).rejects.toThrow('runtime version or process identity')
    expect(mocks.request).not.toHaveBeenCalledWith('/api/config', expect.anything(), undefined, expect.anything())
  })

  it('stops before binding history when a second configuration document overrides the private one', async () => {
    const request = mocks.request.getMockImplementation()!
    mocks.request.mockImplementation(async (route, ...args) => {
      const response = await request(route, ...args)
      return route === '/api/config'
        ? [...response, { type: 'document', path: '/host/opencode.json', info: {} }]
        : response
    })
    await expect(start()).rejects.toThrow('configuration sources')
    expect(mocks.read).not.toHaveBeenCalled()
  })

  it('forwards nested MCP deliveries only during an active, uncancelled file turn', async () => {
    const { registerAssistantMcpContext } = await import('@main/apiServer/routes/assistant-mcp')
    const controller = new AbortController()
    const runtime = await start('session', 'turn-1', controller.signal)
    const product = vi.mocked(registerAssistantMcpContext).mock.calls.at(-1)![2]!
    const listener = vi.fn()
    const delivery = {
      files: [{ path: '/workspace/office.dxf', size: 42, format: 'dxf', verified: false }],
      final: true
    }
    runtime.setDeliveryListener(listener)
    try {
      product.onDelivery?.(delivery)
      expect(listener).not.toHaveBeenCalled()
      runtime.beginFileChanges('turn-1', ['/workspace'], controller.signal)
      product.onDelivery?.(delivery)
      expect(listener).toHaveBeenCalledExactlyOnceWith(delivery)
      controller.abort()
      product.onDelivery?.(delivery)
      expect(listener).toHaveBeenCalledTimes(1)
    } finally {
      await runtime.finishFileChanges()
      runtime.setDeliveryListener(undefined)
      runtime.release()
    }
  })
  it('observes native and both MCP boundary arguments without confusing JSON-RPC IDs with call IDs', async () => {
    const { registerAssistantMcpContext } = await import('@main/apiServer/routes/assistant-mcp')
    const { registerBrowserMcpContext } = await import('@main/apiServer/routes/browser-mcp')
    const runtime = await start()
    runtime.observeToolArguments('session:call-a', 'mcp__assistant__create_file', {}, 'call-a')
    expect(registerBrowserMcpContext).toHaveBeenLastCalledWith('session', expect.any(Function), { live: true })
    expect(mocks.nativeArguments).toHaveBeenCalledWith('session:call-a', 'mcp__assistant__create_file', {}, 'call-a')
    vi.mocked(registerAssistantMcpContext).mock.calls.at(-1)![3]!('create_file', {}, 'rpc-a')
    vi.mocked(registerBrowserMcpContext).mock.calls.at(-1)![1]!('navigate', { url: 'https://example.test/' }, 'rpc-b')
    expect(mocks.executionArguments).toHaveBeenCalledWith('mcp__assistant__create_file', {}, 'rpc-a')
    expect(mocks.executionArguments).toHaveBeenCalledWith(
      'mcp__browser__navigate',
      { url: 'https://example.test/' },
      'rpc-b'
    )
    mocks.nativeArguments.mockImplementationOnce(() => {
      throw new Error('observer failed')
    })
    expect(() => runtime.observeToolArguments('session:call-b', 'read', {})).not.toThrow()
    runtime.release()
  })
  it('binds cache identity and search credentials to the selected new-api provider before rewriting loopback', async () => {
    const { registerAssistantMcpContext } = await import('@main/apiServer/routes/assistant-mcp')
    const { getOpenCodeProcess } = await import('../process')
    const runtime = await getOpenCodeProcess(
      'managed',
      '/workspace',
      config(),
      ['/workspace'],
      new AbortController().signal,
      undefined,
      'turn-1',
      'mock'
    )
    expect(mocks.gateway.mock.calls[0][0]).toMatchObject({
      binding: { baseURL: 'http://localhost/v1', apiKey: 'opaque-api-secret' },
      record: expect.any(Function),
      dailyModel: 'mock',
      session: { sessionId: 'managed', modelId: 'mock' }
    })
    const product = vi.mocked(registerAssistantMcpContext).mock.calls.at(-1)![2]!
    expect(product.managedSearch).toEqual(config().providers['zen-selected'].settings)
    expect(product.enablePreferences).toBe(true)
    expect(product.imageStudio?.catalog).toBeUndefined()
    expect(runtime.imageToolsEnabled).toBe(false)
    runtime.release()
  })
  it('uses the same workspace temporary directory for native tools and product tools without expanding roots', async () => {
    const { registerAssistantMcpContext } = await import('@main/apiServer/routes/assistant-mcp')
    const runtime = await start()
    const temporaryDirectory = getOpenCodeTempDirectory('/workspace', 'session')
    const launch = mocks.spawn.mock.calls.find((call) => call[0] !== 'taskkill')![2]
    expect(launch.cwd).toBe('/workspace')
    expect(launch.env).toMatchObject({ TEMP: temporaryDirectory, TMP: temporaryDirectory, TMPDIR: temporaryDirectory })
    expect(mocks.mkdir).toHaveBeenCalledWith(temporaryDirectory, { recursive: true })
    expect(registerAssistantMcpContext).toHaveBeenCalledWith(
      'session',
      ['/workspace'],
      expect.objectContaining({ workspace: '/workspace', temporaryDirectory }),
      expect.any(Function),
      [],
      expect.objectContaining({ token: expect.any(String), current: expect.any(Function) })
    )
    runtime.release()
  })
  it.each([
    ['build', true, true],
    ['build', false, false],
    ['plan', true, false],
    ['zen-lightweight', true, false]
  ])('only injects the controlled vision callback for eligible %s processes', async (mode, vision, expected) => {
    const { registerAssistantMcpContext } = await import('@main/apiServer/routes/assistant-mcp')
    const { getOpenCodeProcess } = await import('../process')
    const { getOpenCodeInputDirectory } = await import('../workspace')
    const input = config()
    const runtime = await getOpenCodeProcess(
      'vision-session',
      '/workspace',
      {
        ...input,
        default_agent: mode,
        providers: {
          'zen-selected': {
            ...input.providers['zen-selected'],
            models: { mock: { capabilities: { input: vision ? ['text', 'image'] : ['text'] } } }
          }
        }
      },
      ['/workspace'],
      new AbortController().signal,
      undefined,
      undefined,
      undefined,
      [],
      {
        provider: {
          id: 'test',
          type: 'openai',
          apiKey: 'opaque-api-secret',
          apiHost: 'http://localhost/v1'
        } as Provider,
        model: { id: 'mock', provider: 'test' } as Model,
        workspaceRoots: ['/workspace']
      }
    )
    const product = vi.mocked(registerAssistantMcpContext).mock.calls[0]?.[2]
    expect(typeof product?.extractVisionOcr === 'function').toBe(expected)
    if (expected) {
      const childConfig = mocks.spawn.mock.calls.find((call) => call[0] !== 'taskkill')![2].env.OPENCODE_CONFIG_CONTENT
      expect(childConfig).not.toContain('extractVisionOcr')
      product?.revokeVisionOcr?.()
      expect(runtime.visionOcrRevoked).toBe(true)
      await expect(
        product?.extractVisionOcr?.({ file: getOpenCodeInputDirectory('/workspace', 'vision-session') })
      ).rejects.toMatchObject({ code: 'turn_invalid' })
    }
    runtime.release()
  })

  it('keeps runtime temporary files outside the user workspace in Plan without granting tools that private path', async () => {
    const { registerAssistantMcpContext } = await import('@main/apiServer/routes/assistant-mcp')
    const { getOpenCodeProcess } = await import('../process')
    const runtime = await getOpenCodeProcess(
      'plan-session',
      '/workspace',
      { ...config(), default_agent: 'plan' },
      ['/workspace'],
      new AbortController().signal
    )
    const temporaryDirectory = getOpenCodeTempDirectory('/workspace', 'plan-session')
    expect(mocks.mkdir).not.toHaveBeenCalledWith(temporaryDirectory, { recursive: true })
    const launch = mocks.spawn.mock.calls.find((call) => call[0] !== 'taskkill')![2]
    expect(launch.env.TMPDIR).not.toBe(temporaryDirectory)
    expect(mocks.mkdir).toHaveBeenCalledWith(launch.env.TMPDIR, { recursive: true })
    expect(registerAssistantMcpContext).toHaveBeenCalledWith(
      'plan-session',
      ['/workspace'],
      expect.objectContaining({ readOnly: true, enablePreferences: false }),
      expect.any(Function),
      [],
      undefined
    )
    runtime.release()
  })
  it('waits for the previous child to exit before reopening the same native history', async () => {
    const mod = await import('../process')
    const runtime = await start()
    const previous = child
    terminateChild = () => {}
    runtime.release()
    runtime.stop()
    const next = mod.getOpenCodeProcess('session', '/workspace', config(), ['/workspace'], new AbortController().signal)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(mocks.spawn.mock.calls.filter((call) => call[0] !== 'taskkill')).toHaveLength(1)
    previous.emit('exit', 0, null)
    const replacement = await next
    expect(replacement).not.toBe(runtime)
    expect(mocks.spawn.mock.calls.filter((call) => call[0] !== 'taskkill')).toHaveLength(2)
    replacement.release()
  })

  it('does not reopen native history if process termination cannot be confirmed', async () => {
    vi.useFakeTimers()
    const mod = await import('../process')
    const runtime = await start()
    const previous = child
    terminateChild = () => {}
    runtime.release()
    runtime.stop()
    const next = mod.getOpenCodeProcess('session', '/workspace', config(), [], new AbortController().signal)
    const assertion = expect(next).rejects.toMatchObject({
      zenFailureStage: 'runtime-startup',
      zenRuntimeId: 'opencode'
    })
    await vi.advanceTimersByTimeAsync(10_000)
    await assertion
    expect(mocks.spawn.mock.calls.filter((call) => call[0] !== 'taskkill')).toHaveLength(1)
    previous.emit('exit', 0, null)
  })

  it('still requires explicit overwrite confirmation in automatic mode and rejects it in plan mode', async () => {
    const { registerAssistantMcpContext } = await import('@main/apiServer/routes/assistant-mcp')
    const { getOpenCodeProcess } = await import('../process')
    for (const mode of ['build', 'plan']) {
      const runtime = await getOpenCodeProcess(
        'overwrite-boundary',
        '/workspace',
        { ...config(), default_agent: mode },
        ['/workspace'],
        new AbortController().signal
      )
      const product = vi.mocked(registerAssistantMcpContext).mock.calls.at(-1)![2]!
      const result = await product.approveOverwrite('/workspace/original.xlsx')
      expect(result).toBe(mode === 'build')
      runtime.release()
      runtime.stop()
      mocks.spawn.mockClear()
    }
    expect(mocks.approve).toHaveBeenCalledOnce()
    expect(mocks.approve).toHaveBeenCalledWith('/workspace/original.xlsx', expect.any(AbortSignal))
  })
  it('starts independently of background provisioning and includes the private tool directory', async () => {
    const runtime = await start()
    const options = mocks.spawn.mock.calls.find((call) => call[0] !== 'taskkill')![2]
    expect(options.env.PATH.split(process.platform === 'win32' ? ';' : ':')[0]).toBe('/owned/tools')
    expect(mocks.spawn.mock.calls.filter((call) => call[0] !== 'taskkill')).toHaveLength(1)
    runtime.release()
  })
  it('does not start a runtime for Skill inspection and reads only the existing local inventory', async () => {
    const mod = await import('../process')
    expect(await mod.inspectOpenCodeSkills('unstarted')).toMatchObject({ status: 'not-running', skills: [] })
    expect(mocks.spawn).not.toHaveBeenCalled()
    const runtime = await start()
    const previous = mocks.request.getMockImplementation()!
    mocks.request.mockImplementation(async (route, ...args) =>
      route === '/api/skill' ? [{ name: 'xlsx', location: '/skills/xlsx/SKILL.md' }] : previous(route, ...args)
    )
    expect(await mod.inspectOpenCodeSkills('session')).toMatchObject({
      status: 'observed',
      skills: [{ name: 'xlsx', path: '/skills/xlsx/SKILL.md' }]
    })
    runtime.skillsStale = true
    expect((await mod.inspectOpenCodeSkills('session')).refreshRequired).toBe(true)
    const count = events('turn-1').filter((event) => event[2] === 'process-snapshot').length
    mod.flushOpenCodeDiagnostic('other-turn')
    expect(events('turn-1').filter((event) => event[2] === 'process-snapshot')).toHaveLength(count)
    mod.flushOpenCodeDiagnostic('turn-1')
    expect(events('turn-1').filter((event) => event[2] === 'process-snapshot')).toHaveLength(count + 1)
    mocks.request.mockRejectedValue(new Error('local unavailable'))
    expect(await mod.inspectOpenCodeSkills('session')).toMatchObject({ status: 'unavailable', skills: [] })
    expect(mocks.spawn.mock.calls.filter((call) => call[0] !== 'taskkill')).toHaveLength(1)
  })
  it('binds diagnostics before startup and observes the actual health version without logging stdout or configuration', async () => {
    const runtime = await start()
    child.stdout.write('PRIVATE_STDOUT_CONTENT\n')
    runtime.flushDiagnostic()
    expect(events('turn-1').find((event) => event[2] === 'process-health')?.[3]).toMatchObject({
      observedVersion: '2.5.1',
      expectedVersion: '2.5.1',
      healthy: true
    })
    expect(
      events('turn-1')
        .filter((event) => event[2] === 'startup-stage')
        .map((event) => event[3].phase)
    ).toEqual([
      'workspace',
      'offline-resources',
      'local-gateway',
      'executable-resolution',
      'process-spawn',
      'server-listen',
      'health-check',
      'configuration-check',
      'plugin-check',
      'history-binding',
      'ready'
    ])
    const text = JSON.stringify(events('turn-1'))
    expect(text).not.toContain('PRIVATE_STDOUT_CONTENT')
    expect(text).not.toContain('opaque-api-secret')
    expect(mocks.spawn.mock.calls.filter((call) => call[0] !== 'taskkill')).toHaveLength(1)
  })

  it('records startup failures, including failures before spawn', async () => {
    mocks.resolve.mockImplementation(() => {
      throw new Error('missing binary')
    })
    await expect(start()).rejects.toThrow('missing binary')
    expect(events('turn-1').find((event) => event[2] === 'failed')?.[3]).toMatchObject({
      startup: true,
      phase: 'executable-resolution'
    })
    expect(mocks.spawn).not.toHaveBeenCalled()
  })

  it.each(['error', 'exit'] as const)('retains spawn %s evidence with the startup operation ID', async (mode) => {
    launch = mode
    await expect(start()).rejects.toThrow(mode === 'error' ? 'EACCES' : 'exited during startup')
    const failure = events('turn-1').find((event) => event[2] === (mode === 'error' ? 'process-error' : 'process-exit'))
    expect(failure).toBeDefined()
    if (mode === 'exit') expect(failure![3]).toMatchObject({ code: 7, signal: null, unexpected: true, active: true })
    expect(JSON.stringify(events('turn-1'))).not.toContain('opaque-api-secret')
  })

  it('records an unexpected active exit and the final pipe data separately from a normal stop', async () => {
    const runtime = await start()
    child.stderr.write('opaque-header-secret tools failed\n')
    child.emit('exit', null, 'SIGABRT')
    child.stderr.write('FINAL_PIPE_CAUSE\n')
    child.emit('close', null, 'SIGABRT')
    expect(events('turn-1').find((event) => event[2] === 'process-exit')?.[3]).toMatchObject({
      code: null,
      signal: 'SIGABRT',
      unexpected: true,
      active: true
    })
    expect(
      events('turn-1')
        .filter((event) => event[2] === 'process-snapshot')
        .at(-1)?.[3].stderr.text
    ).toContain('FINAL_PIPE_CAUSE')
    expect(JSON.stringify(events('turn-1'))).not.toContain('opaque-header-secret')
    runtime.release()
  })

  it('does not label user cancellation or idle reclaim as an unexpected active exit', async () => {
    const runtime = await start()
    runtime.stop('user-cancelled')
    child.emit('exit', 1, null)
    expect(events('turn-1').find((event) => event[2] === 'process-exit')?.[3]).toMatchObject({
      unexpected: false,
      stopReason: 'user-cancelled'
    })
  })

  it('keeps startup stderr through repeated binding, resets it for a new turn and isolates simultaneous sessions', async () => {
    const runtime = await start()
    child.stderr.write('FIRST_TURN_ONLY\n')
    runtime.setDiagnosticOperation('turn-1')
    runtime.flushDiagnostic()
    expect(
      events('turn-1')
        .filter((event) => event[2] === 'process-snapshot')
        .at(-1)?.[3].stderr.text
    ).toContain('FIRST_TURN_ONLY')
    runtime.release()
    const reused = await start('session', 'turn-2')
    expect(reused).toBe(runtime)
    child.stderr.write('SECOND_TURN_ONLY\n')
    reused.flushDiagnostic()
    expect(JSON.stringify(events('turn-2'))).not.toContain('FIRST_TURN_ONLY')
    const other = await start('another-session', 'turn-other')
    child.stderr.write('OTHER_SESSION_ONLY\n')
    other.flushDiagnostic()
    expect(JSON.stringify(events('turn-2'))).not.toContain('OTHER_SESSION_ONLY')
    expect(JSON.stringify(events('turn-other'))).not.toContain('SECOND_TURN_ONLY')
  })

  it('does not let a diagnostic observer failure prevent normal startup', async () => {
    mocks.record.mockImplementation(() => {
      throw new Error('diagnostic unavailable')
    })
    const runtime = await start()
    expect(runtime).toBeDefined()
    expect(() => runtime.flushDiagnostic()).not.toThrow()
  })
  it('keeps progress independent of diagnostic writes and ignores stale-turn callbacks', async () => {
    const runtime = await start()
    const progress = vi.fn()
    runtime.setProgressListener(progress)
    const transport = mocks.gateway.mock.calls[0][0].record
    mocks.record.mockImplementation(() => {
      throw new Error('diagnostic unavailable')
    })
    expect(() => transport('turn-1', 'tool-input-progress', { characters: 3 })).not.toThrow()
    expect(progress).toHaveBeenCalledExactlyOnceWith('tool-input-progress', { characters: 3 })
    transport('previous-turn', 'tool-input-progress', { characters: 5 })
    expect(progress).toHaveBeenCalledOnce()
  })
  it('does not let a stderr snapshot failure interrupt the task or hide collector failure', async () => {
    const runtime = await start()
    const { OpenCodeStderr: CurrentStderr } = await import('../stderr')
    vi.spyOn(CurrentStderr.prototype, 'snapshot').mockImplementation(() => {
      throw new Error('snapshot failed')
    })
    expect(() => runtime.flushDiagnostic()).not.toThrow()
    expect(events('turn-1').at(-1)?.[3]).toMatchObject({ collectionStatus: 'failed' })
  })
})
