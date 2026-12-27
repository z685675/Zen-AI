import path from 'node:path'

import { registerModelCapabilities, setProviderModelCapabilities } from '@shared/modelCapabilities'
import { BUILTIN_MODEL_CAPACITY_CATALOG, getModelCatalogCapacity, setModelCapacityCatalog } from '@shared/modelCapacity'
import type { GetAgentSessionResponse, Provider } from '@types'
import { describe, expect, it } from 'vitest'

import { applyAutomationProfile } from '../../automation/profile'
import { buildOpenCodeConfig, buildOpenCodeEnvironment } from '../config'
import { resolveOpenCodeContext } from '../context'
import { inlineInputBudget } from '../inputMaterial'
import { SCREEN_QUERY_AGENT } from '../instructions'

const session = {
  id: 'session-new',
  accessible_paths: [path.resolve('workspace')],
  configuration: {}
} as GetAgentSessionResponse
const provider = (id: string, type = 'new-api', endpoint_type?: string) =>
  ({
    id: 'zen',
    type,
    apiHost: 'https://gateway.example/v1',
    apiKey: 'placeholder',
    models: [{ id, name: id, endpoint_type }]
  }) as Provider
const evaluate = (rules: ReturnType<typeof buildOpenCodeConfig>['permissions'], action: string, resource = '*') =>
  rules.findLast(
    (rule) =>
      (rule.action === action ||
        rule.action === '*' ||
        (rule.action.endsWith('*') && action.startsWith(rule.action.slice(0, -1)))) &&
      (rule.resource === resource || rule.resource === '*')
  )?.effect

const config = (id: string, type = 'new-api', endpoint?: string) =>
  buildOpenCodeConfig({
    session,
    provider: provider(id, type, endpoint),
    modelId: id,
    skillPaths: [],
    api: { host: '0.0.0.0', port: 3000, apiKey: 'mcp-placeholder' }
  })

describe('OpenCode isolated model config', () => {
  it('advertises desktop tools in opted-in Build sessions and asks for sensitive operations', () => {
    const input = {
      session,
      provider: provider('alias'),
      modelId: 'alias',
      skillPaths: [],
      api: { host: '0.0.0.0', port: 3000, apiKey: 'mcp-placeholder' }
    }
    const off = buildOpenCodeConfig(input)
    expect(off.mcp?.servers).not.toHaveProperty('mcp__desktop_')
    expect(evaluate(off.permissions, 'mcp__desktop__click')).toBe('deny')
    expect(off.agents.general.system).not.toContain('mcp__desktop_*')
    const enabled = buildOpenCodeConfig({ ...input, desktopControlEnabled: true })
    const screenPermissions = enabled.agents[SCREEN_QUERY_AGENT]?.permissions ?? []
    expect(off.agents).not.toHaveProperty(SCREEN_QUERY_AGENT)
    expect(evaluate(screenPermissions, 'mcp__desktop__get_screen_size')).toBe('allow')
    for (const tool of ['execute', 'shell', 'mcp__desktop__click', 'mcp__desktop__list_windows'])
      expect(evaluate(screenPermissions, tool)).toBe('deny')
    expect(enabled.mcp?.servers.mcp__desktop_).toMatchObject({
      url: 'http://127.0.0.1:3000/v1/desktop/session-new/mcp',
      codemode: false,
      headers: {
        Authorization: 'Bearer zen-runtime-unbound',
        'X-Zen-Desktop-Context': expect.stringMatching(/^[\da-f]{64}$/)
      }
    })
    expect(enabled.agents.general.system).toContain('delivery_mode: "background"')
    for (const name of ['list_apps', 'click', 'run_steps'])
      expect(evaluate(enabled.permissions, `mcp__desktop__${name}`)).toBe('allow')
    for (const name of ['kill_app', 'clipboard_read', 'clipboard_write', 'bring_to_front', 'run_script'])
      expect(evaluate(enabled.permissions, `mcp__desktop__${name}`)).toBe('ask')
    const plan = buildOpenCodeConfig({
      ...input,
      desktopControlEnabled: true,
      session: { ...session, configuration: { permission_mode: 'plan' } }
    })
    const lightweight = buildOpenCodeConfig({
      ...input,
      desktopControlEnabled: true,
      session: applyAutomationProfile(session, { kind: 'wechat', workspace: '/wechat-work' })
    })
    for (const restricted of [plan, lightweight]) {
      expect(restricted.mcp?.servers?.mcp__desktop_).toBeUndefined()
      expect(evaluate(restricted.permissions, 'mcp__desktop__click')).toBe('deny')
      expect(restricted.agents.general.system).not.toContain('mcp__desktop_*')
    }
  })

  it('shares product and user requirements with children while keeping Plan and exploration read-only', () => {
    const built = buildOpenCodeConfig({
      session: { ...session, instructions: 'Do not install software', configuration: { permission_mode: 'plan' } },
      provider: provider('alias'),
      modelId: 'alias',
      skillPaths: [],
      api: { host: '127.0.0.1', port: 1, apiKey: 'placeholder' }
    })
    expect(built.agents.general.system).toContain('Do not install software')
    expect(built.agents.explore.system).toContain('Current mode: Plan')
    expect(evaluate(built.agents.explore.permissions, 'edit')).toBe('deny')
    expect(evaluate(built.agents.build.permissions, 'subagent', 'explore')).toBe('deny')
    expect(evaluate(built.permissions, 'question')).toBe('allow')
    expect(buildOpenCodeEnvironment({}, 'isolated', 'placeholder').OPENCODE_ENABLE_QUESTION_TOOL).toBe('true')
  })
  it('uses central capabilities for a renamed model without guessing its family', () => {
    registerModelCapabilities('zen', 'brand-new-alias', {
      context_length: 1_000_000,
      max_input_tokens: 700_000,
      max_output_tokens: 64_000,
      tools: false,
      reasoning: true,
      temperature: false,
      input_modalities: ['text']
    })
    try {
      expect(config('brand-new-alias').providers['zen-selected'].models['brand-new-alias']).toMatchObject({
        capabilities: { tools: false, reasoning: { supported: true }, temperature: false, input: ['text'] },
        limit: { context: 1_000_000, input: 700_000, output: 32_768 }
      })
    } finally {
      setProviderModelCapabilities('zen', [])
    }
  })
  it('only adds default audio and video to the native Gemini route and honors explicit omissions', () => {
    const inputFor = (id: string, type: string, endpoint?: string) =>
      config(id, type, endpoint).providers['zen-selected'].models[id].capabilities.input
    expect(inputFor('native', 'new-api', 'gemini')).toEqual(['text', 'image', 'audio', 'video'])
    expect(inputFor('direct', 'gemini')).toEqual(['text', 'image', 'audio', 'video'])
    expect(inputFor('openai', 'openai')).toEqual(['text', 'image'])
    expect(inputFor('claude', 'anthropic')).toEqual(['text', 'image'])
    try {
      registerModelCapabilities('zen', 'native', { input_modalities: ['text', 'audio'] })
      expect(inputFor('native', 'new-api', 'gemini')).toEqual(['text', 'audio'])
      registerModelCapabilities('zen', 'native', { input_modalities: [] })
      expect(inputFor('native', 'new-api', 'gemini')).toEqual([])
    } finally {
      setProviderModelCapabilities('zen', [])
    }
  })
  it('allows native reads of private input material in Plan without granting its parent data directory', () => {
    const inputDirectory = path.resolve('private-native-storage', 'session-hash', 'inputs')
    const skillDirectory = path.resolve('private-skills')
    const built = buildOpenCodeConfig({
      session: { ...session, configuration: { permission_mode: 'plan' } },
      provider: provider('alias'),
      modelId: 'alias',
      skillPaths: [skillDirectory],
      inputDirectory,
      api: { host: '127.0.0.1', port: 3000, apiKey: 'placeholder' }
    })
    for (const root of [...session.accessible_paths, skillDirectory, inputDirectory]) {
      const normalized = root.replaceAll('\\', '/')
      expect(evaluate(built.permissions, 'external_directory', normalized)).toBe('allow')
      expect(evaluate(built.permissions, 'external_directory', normalized + '/**')).toBe('allow')
    }
    const parent = path.dirname(inputDirectory).replaceAll('\\', '/')
    for (const pattern of [parent, parent + '/**'])
      expect(evaluate(built.permissions, 'external_directory', pattern)).toBe('deny')
    expect(evaluate(built.permissions, 'edit')).toBe('deny')
    expect(evaluate(built.permissions, 'shell')).toBe('deny')
  })
  it('does not expand a literal wildcard directory name into a broader permission rule', () => {
    const wildcardRoot = path.resolve('work?space')
    const built = buildOpenCodeConfig({
      session: { ...session, accessible_paths: [wildcardRoot] },
      provider: provider('alias'),
      modelId: 'alias',
      skillPaths: [],
      api: { host: '127.0.0.1', port: 3000, apiKey: 'placeholder' }
    })
    expect(built.permissions.filter((rule) => rule.action === 'external_directory')).toEqual([
      { action: 'external_directory', resource: '*', effect: 'ask' }
    ])
  })
  it('does not inherit system temporary directories or their differently cased aliases', () => {
    const workspaceTemp = path.resolve('工作目录', '.agents', '.tmp', 'session')
    const env = buildOpenCodeEnvironment(
      { TEMP: 'global-temp', Tmp: 'other-temp', tmpdir: 'another-temp', PATH: 'system' },
      path.resolve('isolated'),
      'password',
      undefined,
      undefined,
      workspaceTemp
    )
    expect(env).toMatchObject({ TEMP: workspaceTemp, TMP: workspaceTemp, TMPDIR: workspaceTemp })
    expect(env.Tmp).toBeUndefined()
    expect(env.tmpdir).toBeUndefined()
    expect(Object.values(env)).not.toContain('global-temp')
  })
  it('gives slow response headers time within a finite whole-request and idle-chunk budget', () => {
    expect(config('alias').providers['zen-selected'].settings).toMatchObject({
      timeout: 600_000,
      headerTimeout: 120_000,
      chunkTimeout: 120_000
    })
  })
  it('exposes automatically prepared tools without inspecting or installing them on task startup', () => {
    const toolDir = path.resolve('owned-tools')
    const env = buildOpenCodeEnvironment(
      { Path: ['system', toolDir].join(path.delimiter), PATH: 'other-system', OPENAI_API_KEY: 'private' },
      path.resolve('isolated'),
      'password',
      toolDir,
      'bundled-search'
    )
    expect(env.PATH?.split(path.delimiter)).toEqual(['bundled-search', toolDir, 'system', 'other-system'])
    expect(env.Path).toBeUndefined()
    expect(env.OPENAI_API_KEY).toBeUndefined()
    expect(env.OPENCODE_PURE).toBe('false')
  })
  it.each(['gpt-6-sol', 'claude-sonnet-5', 'gemini-3-pro', 'grok-4'])(
    'uses the gateway protocol, not model name, for %s',
    (model) => {
      const result = config(model)
      expect(result.providers['zen-selected'].package).toBe('@opencode/ai/providers/openai-compatible')
      expect(result.providers['zen-selected'].models[model].modelID).toBe(model)
      expect(result.policies.filter(({ action }) => action === 'provider.use')).toEqual([
        { action: 'provider.use', resource: '*', effect: 'deny' },
        { action: 'provider.use', resource: 'zen-selected', effect: 'allow' }
      ])
    }
  )
  it.each([
    ['gemini', '@opencode/ai/providers/google'],
    ['anthropic', '@opencode/ai/providers/anthropic'],
    ['openai-response', '@opencode/ai/providers/openai']
  ])('maps declared %s endpoints', (endpoint, npm) => {
    expect(config('alias', 'new-api', endpoint).providers['zen-selected'].package).toBe(npm)
  })
  it.each([
    ['gpt-6.2-sol', ['openai', 'openai-response'], 'openai', 'v1', '/responses'],
    ['grok-4', ['openai-response', 'openai'], 'openai', 'v1', '/responses'],
    ['anthropic/claude-opus-5-5', ['openai', 'anthropic'], 'anthropic', 'v1', '/messages'],
    [
      'gemini-4-hydrogen',
      ['gemini', 'openai'],
      'google',
      'v1beta',
      '/models/gemini-4-hydrogen:streamGenerateContent?alt=sse'
    ],
    ['deepseek-chat', ['openai'], 'openai-compatible', 'v1', '/chat/completions'],
    ['qwen3', ['openai', 'openai-response'], 'openai', 'v1', '/responses'],
    ['ollama/local', ['openai'], 'openai-compatible', 'v1', '/chat/completions']
  ] as const)('normalizes versioned Zen-API roots for %s', (id, supported, pkg, version, path) => {
    for (const suffix of ['', '/v1/', '/v1beta']) {
      const gateway = provider(id)
      gateway.apiHost = 'https://gateway.example/proxy' + suffix
      gateway.models[0].supported_endpoint_types = [...supported]
      const result = buildOpenCodeConfig({
        session,
        provider: gateway,
        modelId: id,
        skillPaths: [],
        api: { host: '127.0.0.1', port: 1, apiKey: 'placeholder' }
      }).providers['zen-selected']
      expect(result.package).toBe('@opencode/ai/providers/' + pkg)
      expect(result.settings.baseURL + path).toBe('https://gateway.example/proxy/' + version + path)
    }
  })

  it.each([
    [131_072, 128_000, 32_768, 32_768, 98_304, 18_000],
    [200_000, 128_000, 32_768, 40_768, 159_232, 29_808],
    [128_000, 64_000, 32_000, 32_000, 96_000, 18_000],
    [32_768, 8_192, 8_192, 8_192, 24_576, 16_384],
    [1_000_000, 64_000, 32_768, 40_768, 959_232, 229_808]
  ])(
    'keeps request output and compaction independent at %i / %i',
    (context, ceiling, output, buffer, usable, bytes) => {
      const gateway = provider('test-alias')
      const model = gateway.models[0]
      Object.assign(model, { contextCapacitySource: 'user', contextWindowTokens: context, maxOutputTokens: ceiling })
      const limits = resolveOpenCodeContext(model)
      expect(limits).toMatchObject({
        context,
        modelMaxOutputCeiling: ceiling,
        requestOutputLimit: output,
        compactionReserve: buffer,
        usableInput: usable
      })
      expect(inlineInputBudget(usable, 's'.repeat(10_000))).toBe(bytes)
      const result = buildOpenCodeConfig({
        session,
        provider: gateway,
        modelId: model.id,
        skillPaths: [],
        api: { host: '127.0.0.1', port: 1, apiKey: 'placeholder' }
      })
      const limit = result.providers['zen-selected'].models[model.id].limit
      expect(limit).toEqual({ context, input: context, output })
      expect(limit.input - result.compaction.buffer).toBe(usable)
      expect(usable + output).toBeLessThanOrEqual(context)
      expect(result.compaction.auto).toBe(true)
      expect(result.compaction.keep.tokens).toBeLessThan(usable)
    }
  )
  it('respects user capacity overrides without reusing stale builtin capacities', () => {
    const id = 'gpt-6.1-sol'
    const model = { id, contextWindowTokens: 131_072, maxOutputTokens: 12_345 }
    const catalog = getModelCatalogCapacity(id)!
    expect(resolveOpenCodeContext({ ...model, contextCapacitySource: 'builtin' })).toMatchObject({
      context: catalog.context,
      modelMaxOutputCeiling: catalog.output
    })
    expect(resolveOpenCodeContext({ ...model, contextCapacitySource: 'user' })).toMatchObject({
      context: 131_072,
      modelMaxOutputCeiling: 12_345,
      requestOutputLimit: 12_345
    })
  })
  it('has a finite native compaction budget even for a new model alias', () => {
    const result = config('future-model')
    expect(result.providers['zen-selected'].models['future-model'].limit.context).toBe(128_000)
    expect(result.compaction.auto).toBe(true)
    expect(result.compaction.keep.tokens).toBeGreaterThan(0)
    expect(result.media.image).toEqual({
      auto_resize: true,
      max_width: 2000,
      max_height: 2000,
      max_base64_bytes: 5 * 1024 * 1024
    })
    expect(result.providers['zen-selected'].models['future-model'].capabilities.input).not.toContain('pdf')
    expect(result.agents.title.disabled).toBe(true)
    expect(result.agents.build).not.toHaveProperty('system')
    expect(result.agents.plan).not.toHaveProperty('system')
    expect(result.plugins).toEqual(
      expect.arrayContaining(['-opencode.tool.session-search', '-opencode.tool.cross-session'])
    )
    expect(evaluate(result.permissions, 'opencode_session_search')).toBe('deny')
    expect(result.plugins).toContain('-opencode.browser')
    expect(result.providers['zen-selected'].headers.Originator).toBe('zenai_opencode')
  })

  it('uses the canonical catalog for a known model, including its separate input limit', () => {
    const capacity = getModelCatalogCapacity('gpt-6.1-sol')!
    const result = config('gpt-6.1-sol')
    expect(result.providers['zen-selected'].models['gpt-6.1-sol'].limit).toEqual({
      context: capacity.context,
      input: capacity.input ?? capacity.context,
      output: 32_768
    })
    expect((capacity.input ?? capacity.context) - result.compaction.buffer).toBeGreaterThan(800_000)
    expect((capacity.input ?? capacity.context) - result.compaction.buffer).toBeLessThan(capacity.input)
  })

  it('leaves usable space when input capacity is smaller than the allowed output', () => {
    try {
      setModelCapacityCatalog({
        schemaVersion: 1,
        updatedAt: new Date().toISOString(),
        models: { 'test-lab/small-input': { context: 64_000, input: 8_000, output: 32_000 } }
      })
      const result = config('small-input')
      const limits = result.providers['zen-selected'].models['small-input'].limit
      expect(limits).toEqual({ context: 64_000, input: 8_000, output: 32_000 })
      expect(limits.input - result.compaction.buffer).toBe(6_000)
    } finally {
      setModelCapacityCatalog(BUILTIN_MODEL_CAPACITY_CATALOG)
    }
  })

  it.each(['plan', 'default'])(
    'passes large model limits and effective native compaction reserves in %s mode',
    (mode) => {
      const selectedProvider = provider('large-model')
      selectedProvider.models[0].contextWindowTokens = 1_000_000
      selectedProvider.models[0].maxOutputTokens = 128_000
      const result = buildOpenCodeConfig({
        session: { ...session, configuration: { permission_mode: mode } },
        provider: selectedProvider,
        modelId: 'large-model',
        skillPaths: [],
        api: { host: '127.0.0.1', port: 1, apiKey: 'placeholder' }
      })
      expect(result.providers['zen-selected'].models['large-model'].limit).toEqual({
        context: 1_000_000,
        input: 1_000_000,
        output: 32_768
      })
      expect(result.compaction.buffer).toBe(40_768)
      expect(result.compaction.auto).toBe(true)
      expect(result.compaction.keep.tokens).toBeGreaterThan(0)
    }
  )

  it.each([4_000, 16_000])('leaves usable input and bounded recent history for a small %s-token model', (context) => {
    const selectedProvider = provider('small-model')
    selectedProvider.models[0].contextWindowTokens = context
    selectedProvider.models[0].maxOutputTokens = 8_000
    const result = buildOpenCodeConfig({
      session,
      provider: selectedProvider,
      modelId: 'small-model',
      skillPaths: [],
      api: { host: '127.0.0.1', port: 1, apiKey: 'placeholder' }
    })
    const limits = result.providers['zen-selected'].models['small-model'].limit
    expect(limits.input).toBe(context)
    expect(result.compaction.buffer).toBeGreaterThanOrEqual(limits.output)
    expect(limits.input - result.compaction.buffer).toBeGreaterThanOrEqual(768)
    expect(result.compaction.keep.tokens).toBeLessThan(limits.input - result.compaction.buffer)
  })

  it.each([NaN, Infinity, -1, 0, Number.MAX_VALUE])('uses finite defaults for invalid capacity %s', (value) => {
    const selectedProvider = provider('invalid-model')
    selectedProvider.models[0].contextWindowTokens = value
    selectedProvider.models[0].maxOutputTokens = value
    const result = buildOpenCodeConfig({
      session,
      provider: selectedProvider,
      modelId: 'invalid-model',
      skillPaths: [],
      api: { host: '127.0.0.1', port: 1, apiKey: 'placeholder' }
    })
    expect(result.providers['zen-selected'].models['invalid-model'].limit).toEqual({
      context: 128_000,
      input: 128_000,
      output: 16_000
    })
  })
  it('retains exact Office Skill MCP names, loopback auth and disables OAuth', () => {
    const result = config('gpt-6-sol')
    expect(result.mcp!.servers.mcp__assistant_.url).toBe('http://127.0.0.1:3000/v1/assistant/session-new/mcp')
    expect(result.mcp!.servers.mcp__assistant_.oauth).toBe(false)
    expect(result.mcp!.servers.mcp__browser_.timeout.execution).toBe(15 * 60_000)
    expect(`${'mcp__assistant_'}_${'create_file'}`).toBe('mcp__assistant__create_file')
  })
  it('denies mutating tools in plan mode', () => {
    const result = buildOpenCodeConfig({
      session: { ...session, configuration: { permission_mode: 'plan' } },
      provider: provider('alias'),
      modelId: 'alias',
      skillPaths: [],
      api: { host: '127.0.0.1', port: 1, apiKey: 'placeholder' }
    })
    expect(result.permissions[0]).toEqual({ action: '*', resource: '*', effect: 'deny' })
    expect(Object.keys(result.mcp!.servers)).toEqual(['mcp__assistant_'])
    expect(evaluate(result.permissions, 'mcp__assistant__search_skills')).toBe('allow')
    expect(evaluate(result.permissions, 'mcp__assistant__install_skill')).toBe('deny')
    for (const tool of ['edit', 'shell', 'execute', 'mcp__assistant__web_search', 'mcp__assistant__read_paper'])
      expect(evaluate(result.permissions, tool)).toBe('deny')
    for (const tool of ['read', 'glob', 'grep', 'question']) expect(evaluate(result.permissions, tool)).toBe('allow')
  })
  it.each([undefined, 'default', 'acceptEdits', 'bypassPermissions'] as const)(
    'keeps the Build allowlist for %s while preserving deletion and path approval',
    (permissionMode) => {
      const result = buildOpenCodeConfig({
        session: { ...session, configuration: { permission_mode: permissionMode } },
        provider: provider('alias'),
        modelId: 'alias',
        skillPaths: [],
        api: { host: '127.0.0.1', port: 1, apiKey: 'placeholder' }
      })
      expect(evaluate(result.permissions, 'read')).toBe('allow')
      expect(evaluate(result.permissions, 'edit')).toBe('allow')
      expect(evaluate(result.permissions, 'external_directory')).toBe('ask')
      expect(evaluate(result.permissions, 'shell')).toBe('allow')
      for (const command of ['rm', 'rmdir', 'del', 'erase', 'rd', 'Remove-Item']) {
        expect(evaluate(result.permissions, 'shell', `${command} *`)).toBe('ask')
        expect(evaluate(result.permissions, 'shell', `* ${command} *`)).toBe('ask')
      }
      for (const pattern of ['*.env', '*.env.*']) expect(evaluate(result.permissions, 'read', pattern)).toBe('ask')
      expect(
        evaluate(result.permissions, 'external_directory', path.resolve('Data', 'Files').replaceAll('\\', '/'))
      ).toBe('ask')
      expect(evaluate(result.permissions, 'zen_external_example')).toBe('ask')
      expect(evaluate(result.permissions, 'mcp__desktop__click')).toBe('deny')
      expect(evaluate(result.agents.build.permissions, 'subagent', 'general')).toBe('ask')
      expect(evaluate(result.permissions, 'mcp__assistant__read_paper')).toBe('allow')
      expect(evaluate(result.permissions, 'execute')).toBe('allow')
      expect(evaluate(result.permissions, 'webfetch')).toBe('deny')
      expect(result.snapshots).toBe(false)
      expect(result.experimental.full_codemode).toBe(false)
      expect(result.mcp!.servers.mcp__assistant_.codemode).toBe(true)
    }
  )
  it('selects a native effort for an alias and honors capability overrides', () => {
    const selected = provider('opaque-alias')
    const request = {
      session,
      provider: selected,
      modelId: 'opaque-alias',
      skillPaths: [],
      effort: 'high',
      api: { host: '127.0.0.1', port: 1, apiKey: 'placeholder' },
      imageAutoResize: false
    }
    const enabled = buildOpenCodeConfig(request)
    expect(enabled.model).toEqual({ providerID: 'zen-selected', model: 'opaque-alias', variant: 'high' })
    expect(enabled.providers['zen-selected'].models['opaque-alias'].variants).toContainEqual({ id: 'high' })
    expect(enabled.providers['zen-selected'].settings.transport).toBe('http')
    expect(enabled.media.image.auto_resize).toBe(false)
    expect(buildOpenCodeConfig({ ...request, effort: 'max' }).model.variant).toBe('high')
    selected.models[0].capabilities = [
      { type: 'vision', isUserSelected: false },
      { type: 'reasoning', isUserSelected: false },
      { type: 'function_calling', isUserSelected: false }
    ]
    const disabled = buildOpenCodeConfig(request)
    expect(disabled.model.variant).toBeUndefined()
    expect(disabled.providers['zen-selected'].models['opaque-alias']).toMatchObject({
      capabilities: { input: ['text'], tools: false, reasoning: { supported: false } },
      variants: []
    })
  })
  it('does not inherit personal provider credentials, accounts or unsafe runtime options', () => {
    const env = buildOpenCodeEnvironment(
      {
        PATH: 'approved',
        OPENAI_API_KEY: 'private',
        ANTHROPIC_API_KEY: 'private',
        OPENCODE_CONFIG_CONTENT: 'private',
        NODE_OPTIONS: 'unsafe',
        AWS_SECRET_ACCESS_KEY: 'private',
        ALL_PROXY: 'http://dummy:password@proxy:8000',
        HTTPS_PROXY: 'http://proxy:8080'
      },
      path.resolve('isolated'),
      'owned-password'
    )
    expect(env.PATH).toBe('approved')
    expect(env.ALL_PROXY).toBeUndefined()
    expect(env.HTTPS_PROXY).toBe('http://proxy:8080')
    expect(env.OPENAI_API_KEY).toBeUndefined()
    expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined()
    expect(env.NODE_OPTIONS).toBeUndefined()
    expect(env.OPENCODE_DISABLE_EXTERNAL_SKILLS).toBe('true')
    expect(env.PYTHONUTF8).toBe('1')
    expect(env.PYTHONIOENCODING).toBe('utf-8')
    expect(env.OPENCODE_CONFIG_DIR).toBe(path.resolve('isolated', 'config', 'opencode'))
    expect(env.NO_PROXY).toContain('127.0.0.1')
  })
})
