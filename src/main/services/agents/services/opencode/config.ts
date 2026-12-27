import { createHash } from 'node:crypto'
import path from 'node:path'

import type { GetAgentSessionResponse, Provider } from '@types'

import {
  OPENCODE_HEADERS_TIMEOUT_MS,
  OPENCODE_REQUEST_TIMEOUT_MS,
  OPENCODE_STREAM_CHUNK_TIMEOUT_MS
} from '../../../../../../packages/shared/agents/opencodeLimits'
import { getOpenCodeAgentMode } from '../../../../../../packages/shared/agents/opencodeMode'
import { getAgentInputModalities, getModelCapabilities } from '../../../../../../packages/shared/modelCapabilities'
import { formatApiHost } from '../../../../../../packages/shared/utils/api'
import { withoutTrailingApiVersion } from '../../../../../../packages/shared/utils/api/utils'
import { DESKTOP_CONTEXT_HEADER, desktopContextKey } from '../../../../mcpServers/desktop/contextKey'
import { DESKTOP_APPROVAL_TOOLS } from '../../../../mcpServers/desktop/toolFilter'
import { automationInstructions, getAutomationProfile, LIGHTWEIGHT_TOOLS } from '../automation/profile'
import { getAgentProtocolBridgeTarget, modelDeclaresAnthropicProtocol } from '../runtime/protocol'
import { resolveOpenCodeContext } from './context'
import { getOpenCodeSharedInstructions, SCREEN_QUERY_AGENT } from './instructions'

export const OPENCODE_VERSION = '2.5.1'
export const OPENCODE_DATA_DIRECTORY = 'OpenCodeV2'
export const OPENCODE_PROVIDER_ID = 'zen-selected'

export function assistantMcpAlias(id: string) {
  return `zen_external_${createHash('sha256').update(id).digest('hex').slice(0, 12)}`
}

type PermissionEffect = 'allow' | 'ask' | 'deny'
type PermissionRule = { action: string; resource: string; effect: PermissionEffect }

const rule = (action: string, effect: PermissionEffect, resource = '*'): PermissionRule => ({
  action,
  resource,
  effect
})
const denyAll = rule('*', 'deny')
const readTools = ['glob', 'grep', 'read']
const blockedNativeTools = [
  'machine_*',
  'opencode_worktree_*',
  'opencode_artifact_*',
  'opencode_session_*',
  'opencode_models',
  'opencode_list_mcp_*',
  'opencode_read_mcp_resource',
  'automation_*',
  'classify',
  'browser*',
  'generate_image',
  'generate_video',
  'websearch',
  'webfetch',
  'cd'
]
export const BLOCKED_OPENCODE_SKILLS = new Set(['customize-opencode', 'opencode', 'report'])

export function buildOpenCodeConfig(input: {
  session: GetAgentSessionResponse
  provider: Provider
  modelId: string
  skillPaths: string[]
  api: { host: string; port: number; apiKey: string }
  effort?: string
  inputDirectory?: string
  integrationIds?: string[]
  imageAutoResize?: boolean
  desktopControlEnabled?: boolean
}) {
  const { session, provider, modelId } = input
  const automation = getAutomationProfile(session)
  const lightweight = Boolean(automation)
  const readOnly = !lightweight && getOpenCodeAgentMode(session.configuration?.permission_mode) === 'plan'
  const build = !lightweight && !readOnly
  const desktopEnabled = build && input.desktopControlEnabled === true
  const host = ['0.0.0.0', '::'].includes(input.api.host) ? '127.0.0.1' : input.api.host
  const apiBase = `http://${host.includes(':') ? `[${host}]` : host}:${input.api.port}`
  const model = provider.models.find((candidate) => candidate.id === modelId)
  const catalog = getModelCapabilities({ id: modelId, provider: provider.id })
  const userCapability = (type: string) => model?.capabilities?.find((value) => value.type === type)?.isUserSelected
  const endpoint = getAgentProtocolBridgeTarget(provider, model)
  const inputModalities = getAgentInputModalities(endpoint, catalog?.input_modalities, userCapability('vision'))
  const supportsReasoning = userCapability('reasoning') ?? catalog?.reasoning ?? true
  const anthropic = modelDeclaresAnthropicProtocol(model, provider) || (!endpoint && provider.type === 'anthropic')
  const packageName = anthropic
    ? 'anthropic'
    : endpoint === 'gemini'
      ? 'google'
      : endpoint === 'openai-responses'
        ? 'openai'
        : 'openai-compatible'
  const apiHost = (anthropic && provider.anthropicApiHost?.trim()) || provider.apiHost.trim()
  const gemini = endpoint === 'gemini'
  const baseURL = formatApiHost(
    gemini || provider.type === 'new-api' ? withoutTrailingApiVersion(apiHost) : apiHost,
    true,
    gemini ? 'v1beta' : 'v1'
  )
  const efforts = supportsReasoning
    ? [
        ...new Set(
          (catalog?.reasoning_efforts ?? ['low', 'medium', 'high']).filter(
            (value) => value !== 'default' && /^[\w-]+$/.test(value)
          )
        )
      ]
    : []
  const requestedEfforts =
    input.effort === 'max' || input.effort === 'xhigh'
      ? [input.effort, input.effort === 'max' ? 'xhigh' : 'max', 'high']
      : [input.effort]
  const variant = requestedEfforts.find((value) => value !== undefined && efforts.includes(value))
  const {
    context,
    input: inputLimit,
    requestOutputLimit,
    compactionReserve,
    usableInput
  } = resolveOpenCodeContext({ ...model, id: modelId, provider: provider.id })
  const allowedRoots = [
    ...session.accessible_paths,
    ...input.skillPaths,
    ...(input.inputDirectory ? [input.inputDirectory] : [])
  ]
  const directories = allowedRoots.flatMap((root) => {
    if (!root.trim()) return []
    const directory = path.resolve(root).replaceAll('\\', '/')
    // Permission patterns cannot escape wildcard characters in literal directory names.
    if (/[*?]/.test(directory)) return []
    return [directory, `${directory.replace(/\/$/, '')}/**`].map((resource) =>
      rule('external_directory', 'allow', resource)
    )
  })
  const protectedReads = ['*.env', '*.env.*'].map((resource) => rule('read', 'ask', resource))
  const shellRules = ['rm', 'rmdir', 'del', 'erase', 'rd', 'Remove-Item'].flatMap((command) =>
    [command, `${command} *`, `* ${command} *`, `*/${command} *`, `*\\${command} *`].map((pattern) =>
      rule('shell', 'ask', pattern)
    )
  )
  const permissions = [
    denyAll,
    ...(lightweight
      ? LIGHTWEIGHT_TOOLS.map((tool) => rule(`mcp__assistant__${tool}`, 'allow'))
      : [
          ...(readOnly ? [rule('mcp__assistant__search_skills', 'allow')] : []),
          ...[...readTools, 'question'].map((tool) => rule(tool, 'allow')),
          ...protectedReads,
          ...(build
            ? [
                ...[
                  'edit',
                  'write',
                  'patch',
                  'shell',
                  'skill',
                  'execute',
                  'todowrite',
                  'mcp__assistant_*',
                  'mcp__assistant__list_preferences',
                  'mcp__browser_*'
                ].map((tool) => rule(tool, 'allow')),
                rule('external_directory', 'ask'),
                rule('zen_external_*', 'ask'),
                ...shellRules,
                rule('shell', 'deny', 'opencode api *')
              ]
            : []),
          ...directories
        ]),
    ...blockedNativeTools.map((tool) => rule(tool, 'deny')),
    ...(desktopEnabled
      ? [rule('mcp__desktop_*', 'allow'), ...DESKTOP_APPROVAL_TOOLS.map((tool) => rule(`mcp__desktop__${tool}`, 'ask'))]
      : []),
    ...Array.from(BLOCKED_OPENCODE_SKILLS, (skill) => rule('skill', 'deny', skill))
  ]
  const system = automation
    ? automationInstructions(automation)
    : getOpenCodeSharedInstructions(session, desktopEnabled)
  const integrationIds = build ? (input.integrationIds ?? []) : []
  const mcp = (name: string, route: 'assistant' | 'browser' | 'desktop', integrationId?: string) =>
    [
      name,
      {
        type: 'remote' as const,
        url: `${apiBase}/v1/${route}/${encodeURIComponent(session.id)}${integrationId ? `/integrations/${encodeURIComponent(integrationId)}` : ''}/mcp`,
        headers: {
          Authorization: 'Bearer zen-runtime-unbound',
          ...(route === 'desktop' && { [DESKTOP_CONTEXT_HEADER]: desktopContextKey(session.id) })
        } as Record<string, string>,
        oauth: false as const,
        protocol: 'legacy' as const,
        pool: false,
        codemode: build && route !== 'desktop',
        timeout: {
          execution:
            route === 'browser' ? 15 * 60_000 : route === 'desktop' ? 180_000 : integrationId ? 12_000 : 210_000
        }
      }
    ] as const
  return {
    $schema: 'https://opencode.ai/config.json',
    model: { providerID: OPENCODE_PROVIDER_ID, model: modelId, ...(variant ? { variant } : {}) },
    default_agent: lightweight ? 'zen-lightweight' : readOnly ? 'plan' : 'build',
    providers: {
      [OPENCODE_PROVIDER_ID]: {
        package: `@opencode/ai/providers/${packageName}`,
        name: 'Zen AI selected Provider',
        env: [] as string[],
        settings: {
          baseURL,
          ...(provider.apiKey ? { apiKey: provider.apiKey } : {}),
          transport: 'http' as const,
          timeout: OPENCODE_REQUEST_TIMEOUT_MS,
          headerTimeout: OPENCODE_HEADERS_TIMEOUT_MS,
          chunkTimeout: OPENCODE_STREAM_CHUNK_TIMEOUT_MS
        },
        headers: {
          ...Object.fromEntries(
            Object.entries(provider.extra_headers ?? {}).filter(([, value]) => typeof value === 'string')
          ),
          'User-Agent': `ZenAI-OpenCode/${OPENCODE_VERSION}`,
          Originator: 'zenai_opencode',
          'X-Zen-Session-Id': session.id
        } as Record<string, string>,
        models: {
          [modelId]: {
            modelID: modelId,
            name: model?.name || modelId,
            capabilities: {
              input: inputModalities,
              output: catalog?.output_modalities ?? ['text'],
              tools: userCapability('function_calling') ?? catalog?.tools ?? true,
              reasoning: supportsReasoning
                ? { supported: true as const, effort: efforts }
                : { supported: false as const },
              ...(catalog?.temperature === undefined ? {} : { temperature: catalog.temperature })
            },
            // Native reasoning metadata supplies each protocol's request settings.
            variants: efforts.map((id) => ({ id })),
            limit: { context, input: inputLimit, output: requestOutputLimit }
          }
        }
      }
    },
    policies: [
      { action: 'provider.use', resource: '*', effect: 'deny' },
      { action: 'provider.use', resource: OPENCODE_PROVIDER_ID, effect: 'allow' },
      { action: 'experimental.server.pair', resource: '*', effect: 'deny' },
      ...blockedNativeTools.map((tool) => ({ action: 'tool.use', resource: `${tool}:*`, effect: 'deny' })),
      { action: 'tool.use', resource: 'shell:opencode api *', effect: 'deny' },
      ...Array.from(BLOCKED_OPENCODE_SKILLS, (skill) => ({ action: 'skill.use', resource: skill, effect: 'deny' }))
    ],
    plugins: [
      '-opencode.browser',
      '-opencode.tools',
      '-opencode.tool.artifact',
      '-opencode.tool.classify',
      '-opencode.tool.machine',
      '-opencode.tool.session-search',
      '-opencode.tool.cross-session',
      '-opencode.tool.session-interrupt',
      '-opencode.tools.mcp-events',
      '-opencode.tools.mcp-resources'
    ] as Array<
      | string
      | {
          package: string
          options: {
            mode: string
            subagentConcurrency: number
            subagentTurnLimit: number
            previewBridge?: { url: string; token: string }
            fileBridge?: { url: string; token: string }
          }
        }
    >,
    permissions,
    agents: {
      build: {
        permissions: [
          rule('subagent', 'deny'),
          ...(build ? [rule('subagent', 'ask', 'general'), rule('subagent', 'allow', 'explore')] : [])
        ]
      },
      plan: {},
      title: { disabled: true },
      explore: {
        system: `${system}\n\nInspect authorized sources and report findings. Use only glob, grep and read.`,
        permissions: [denyAll, ...readTools.map((tool) => rule(tool, 'allow')), ...protectedReads]
      },
      general: { system, permissions: [rule('subagent', 'deny')] },
      'zen-lightweight': {
        system: "You are Zen AI's assistant.",
        mode: 'primary',
        permissions: [rule('execute', 'deny')]
      },
      ...(desktopEnabled && {
        [SCREEN_QUERY_AGENT]: {
          description: 'Read the screen resolution and report it',
          hidden: true,
          mode: 'primary',
          permissions: [denyAll, rule('mcp__desktop__get_screen_size', 'allow')]
        }
      }),
      'zen-loop-summary': {
        description: 'Finish an interrupted task from existing evidence',
        hidden: true,
        mode: 'primary',
        steps: 1,
        permissions: [denyAll]
      }
    },
    mcp: !input.api.apiKey
      ? undefined
      : {
          servers: Object.fromEntries(
            lightweight || readOnly
              ? [mcp('mcp__assistant_', 'assistant')]
              : build
                ? [
                    mcp('mcp__assistant_', 'assistant'),
                    mcp('mcp__browser_', 'browser'),
                    ...(desktopEnabled ? [mcp('mcp__desktop_', 'desktop')] : []),
                    ...integrationIds.map((id) => mcp(assistantMcpAlias(id), 'assistant', id))
                  ]
                : []
          )
        },
    skills: lightweight ? [] : input.skillPaths,
    media: {
      image: {
        auto_resize: input.imageAutoResize ?? true,
        max_width: 2000,
        max_height: 2000,
        max_base64_bytes: 5 * 1024 * 1024
      }
    },
    compaction: {
      auto: true,
      buffer: compactionReserve,
      keep: { tokens: Math.min(8_000, Math.floor(usableInput / 4)) }
    },
    update: 'disable',
    share: 'disabled',
    automations: false,
    snapshots: false,
    formatter: false,
    lsp: false,
    warming: false,
    websearch: false,
    experimental: {
      full_codemode: false,
      mcp_apps: false,
      image_generate: false,
      video_generate: false,
      subagent_depth: 1
    }
  }
}

export type OpenCodeConfig = ReturnType<typeof buildOpenCodeConfig>

export function buildOpenCodeEnvironment(
  base: NodeJS.ProcessEnv,
  root: string,
  password: string,
  toolBinDir?: string,
  searchBinDir?: string,
  temporaryDirectory = path.join(root, 'tmp')
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [name, value] of Object.entries(base)) {
    if (/^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|LANG|LC_.*|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY)$/i.test(name))
      if (!(/_proxy$/i.test(name) && value?.includes('@'))) env[name] = value
  }
  // Include this stable directory even before background installation finishes.
  // Normalize PATH casing so Windows spawn cannot choose a stale duplicate.
  if (toolBinDir || searchBinDir) {
    const pathKeys = Object.keys(env).filter((key) => key.toUpperCase() === 'PATH')
    const directories = [searchBinDir, toolBinDir, ...pathKeys.flatMap((key) => (env[key] ?? '').split(path.delimiter))]
    for (const key of pathKeys) delete env[key]
    env.PATH = [...new Set(directories.filter(Boolean))].join(path.delimiter)
  }
  return {
    ...env,
    PYTHONUTF8: '1',
    PYTHONIOENCODING: 'utf-8',
    TEMP: temporaryDirectory,
    TMP: temporaryDirectory,
    TMPDIR: temporaryDirectory,
    HOME: path.join(root, 'home'),
    USERPROFILE: path.join(root, 'home'),
    APPDATA: path.join(root, 'home', 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(root, 'home', 'AppData', 'Local'),
    XDG_RUNTIME_DIR: path.join(root, 'run'),
    XDG_CONFIG_HOME: path.join(root, 'config'),
    XDG_DATA_HOME: path.join(root, 'data'),
    XDG_CACHE_HOME: path.join(root, 'cache'),
    XDG_STATE_HOME: path.join(root, 'state'),
    OPENCODE_CONFIG_DIR: path.join(root, 'config', 'opencode'),
    OPENCODE_DB: path.join(root, 'data', 'opencode.db'),
    OPENCODE_CONFIG_PROJECT_DISABLE: '1',
    OPENCODE_DISABLE_MODELS_FETCH: 'true',
    // Pure disables even our explicit local native hooks. Project config,
    // default plugins and external discovery remain independently disabled.
    OPENCODE_PURE: 'false',
    OPENCODE_DISABLE_DEFAULT_PLUGINS: 'true',
    OPENCODE_DISABLE_EXTERNAL_SKILLS: 'true',
    OPENCODE_DISABLE_CLAUDE_CODE: 'true',
    OPENCODE_DISABLE_LSP_DOWNLOAD: 'true',
    OPENCODE_DISABLE_EMBEDDED_WEB_UI: 'true',
    OPENCODE_EXPERIMENTAL: 'false',
    OPENCODE_ENABLE_QUESTION_TOOL: 'true',
    npm_config_offline: 'true',
    npm_config_audit: 'false',
    npm_config_fund: 'false',
    NO_PROXY: [env.NO_PROXY, env.no_proxy, '127.0.0.1,localhost,::1'].filter(Boolean).join(','),
    OPENCODE_FILEWATCHER_DISABLE: '1',
    OPENCODE_PASSWORD: password,
    OPENCODE_CLIENT: 'zen-ai'
  }
}
