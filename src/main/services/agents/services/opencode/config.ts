import { createHash } from 'node:crypto'
import path from 'node:path'

import type { GetAgentSessionResponse, Provider } from '@types'

import {
  OPENCODE_HEADERS_TIMEOUT_MS,
  OPENCODE_REQUEST_TIMEOUT_MS,
  OPENCODE_STREAM_CHUNK_TIMEOUT_MS
} from '../../../../../../packages/shared/agents/opencodeLimits'
import { getOpenCodeAgentMode } from '../../../../../../packages/shared/agents/opencodeMode'
import { getModelCapabilities } from '../../../../../../packages/shared/modelCapabilities'
import { formatApiHost } from '../../../../../../packages/shared/utils/api'
import { withoutTrailingApiVersion } from '../../../../../../packages/shared/utils/api/utils'
import { getAutomationProfile, LIGHTWEIGHT_TOOLS } from '../automation/profile'
import { getAgentProtocolBridgeTarget, modelDeclaresAnthropicProtocol } from '../runtime/protocol'
import { resolveOpenCodeContext } from './context'
import { getOpenCodeSharedInstructions } from './instructions'

export const OPENCODE_VERSION = '2.4.2'
export const OPENCODE_DATA_DIRECTORY = 'OpenCodeV2'
export const OPENCODE_PROVIDER_ID = 'zen-selected'

export function assistantMcpAlias(id: string) {
  return `zen_external_${createHash('sha256').update(id).digest('hex').slice(0, 12)}`
}

export function buildOpenCodeConfig(input: {
  session: GetAgentSessionResponse
  provider: Provider
  modelId: string
  skillPaths: string[]
  api: { host: string; port: number; apiKey: string }
  effort?: string
  inputDirectory?: string
  integrationIds?: string[]
}) {
  const { session, provider, modelId } = input
  const lightweight = Boolean(getAutomationProfile(session))
  const host = ['0.0.0.0', '::'].includes(input.api.host) ? '127.0.0.1' : input.api.host
  const apiBase = `http://${host.includes(':') ? `[${host}]` : host}:${input.api.port}`
  const model = provider.models.find((candidate) => candidate.id === modelId)
  const capabilities = getModelCapabilities({ id: modelId, provider: provider.id })
  const userVision = model?.capabilities?.find((value) => value.type === 'vision')?.isUserSelected
  const modalities = capabilities?.input_modalities ?? ['text', 'image']
  const inputModalities =
    userVision === true
      ? [...new Set([...modalities, 'image'])]
      : userVision === false
        ? modalities.filter((type) => type !== 'image')
        : modalities
  const supportsReasoning =
    model?.capabilities?.find((value) => value.type === 'reasoning')?.isUserSelected ?? capabilities?.reasoning ?? true
  const endpoint = getAgentProtocolBridgeTarget(provider, model)
  const npm =
    modelDeclaresAnthropicProtocol(model) || (!endpoint && provider.type === 'anthropic')
      ? '@ai-sdk/anthropic'
      : endpoint === 'gemini'
        ? '@ai-sdk/google'
        : endpoint === 'openai-responses'
          ? '@ai-sdk/openai'
          : '@ai-sdk/openai-compatible'
  const {
    context,
    input: inputLimit,
    output,
    reserved,
    usableInput
  } = resolveOpenCodeContext({ ...model, id: modelId, provider: provider.id })
  // v1.19.5 applies compaction.reserved only when limit.input is present.
  // The total window also bounds input when no separate input limit is known.
  // Reserve output plus compaction headroom, without exhausting small windows.
  // The pinned native runtime defaults to at most 32K per generation even
  // when model metadata permits more. Preserve that metadata, but reserve
  // the native request budget rather than unnecessarily shrinking input.
  const allowedRoots = [
    ...session.accessible_paths,
    ...input.skillPaths,
    ...(input.inputDirectory ? [input.inputDirectory] : [])
  ]
  const externalDirectories = Object.fromEntries(
    allowedRoots.map((root) => [path.resolve(root).replaceAll('\\', '/') + '/**', 'allow'])
  )
  const readOnly = getOpenCodeAgentMode(session.configuration?.permission_mode) === 'plan'
  const integrationIds = readOnly || lightweight ? [] : (input.integrationIds ?? [])
  const mcp = (name: string, route: string, integrationId?: string) =>
    [
      name,
      {
        type: 'remote',
        url: `${apiBase}/v1/${route}/${encodeURIComponent(session.id)}${integrationId ? `/integrations/${encodeURIComponent(integrationId)}` : ''}/mcp`,
        headers: { Authorization: `Bearer ${input.api.apiKey}` },
        oauth: false,
        enabled: true,
        // Login/CAPTCHA handoff can legitimately take longer than a normal
        // file tool. The overall task deadline still bounds this wait.
        timeout: route === 'browser' ? 15 * 60_000 : integrationId ? 12_000 : 120_000
      }
    ] as const
  return {
    $schema: 'https://opencode.ai/config.json',
    model: `${OPENCODE_PROVIDER_ID}/${modelId}`,
    small_model: `${OPENCODE_PROVIDER_ID}/${modelId}`,
    enabled_providers: [OPENCODE_PROVIDER_ID],
    autoupdate: false,
    share: 'disabled',
    plugin: [] as string[],
    snapshot: false,
    lsp: false,
    formatter: false,
    agent: {
      title: { disable: true },
      general: { prompt: getOpenCodeSharedInstructions(session), permission: { task: 'deny' } },
      explore: {
        prompt: `${getOpenCodeSharedInstructions(session)}\n\nYour role is exploration: inspect authorized sources and report findings with locations. Do not modify files, execute writes or create deliverables.`,
        permission: {
          task: 'deny',
          edit: 'deny',
          bash: 'deny',
          'mcp__assistant_*': 'deny',
          'mcp__browser_*': 'deny',
          'zen_external_*': 'deny'
        }
      },
      'zen-loop-summary': {
        description: 'Finish an interrupted task from existing evidence',
        hidden: true,
        mode: 'primary',
        steps: 1,
        permission: { '*': 'deny' }
      }
    },
    instructions: [],
    skills: { paths: lightweight ? [] : input.skillPaths, urls: [] },
    // Use the native image normalizer, not a second lossy preprocessing chain.
    attachment: {
      image: { auto_resize: true, max_width: 2000, max_height: 2000, max_base64_bytes: 5 * 1024 * 1024 }
    },
    compaction: {
      auto: true,
      prune: true,
      reserved,
      preserve_recent_tokens: Math.min(8_000, Math.floor(usableInput / 4))
    },
    provider: {
      [OPENCODE_PROVIDER_ID]: {
        npm,
        name: 'Zen AI selected Provider',
        env: [],
        options: {
          baseURL:
            endpoint === 'gemini'
              ? formatApiHost(withoutTrailingApiVersion(provider.apiHost), true, 'v1beta')
              : npm === '@ai-sdk/anthropic'
                ? formatApiHost(provider.anthropicApiHost || provider.apiHost)
                : formatApiHost(provider.apiHost),
          apiKey: provider.apiKey || undefined,
          headers: {
            ...provider.extra_headers,
            'User-Agent': `ZenAI-OpenCode/${OPENCODE_VERSION}`,
            Originator: 'zenai_opencode',
            'X-Zen-Session-Id': session.id
          },
          timeout: OPENCODE_REQUEST_TIMEOUT_MS,
          headerTimeout: OPENCODE_HEADERS_TIMEOUT_MS,
          chunkTimeout: OPENCODE_STREAM_CHUNK_TIMEOUT_MS
        },
        models: {
          [modelId]: {
            id: modelId,
            name: model?.name || modelId,
            attachment: inputModalities.some((type) => type !== 'text'),
            tool_call:
              model?.capabilities?.find((value) => value.type === 'function_calling')?.isUserSelected ??
              capabilities?.tools ??
              true,
            reasoning: supportsReasoning,
            ...(capabilities?.temperature !== undefined ? { temperature: capabilities.temperature } : {}),
            ...(capabilities?.structured_output !== undefined
              ? { structured_output: capabilities.structured_output }
              : {}),
            limit: { context, input: inputLimit, output },
            modalities: {
              input: inputModalities,
              output: capabilities?.output_modalities ?? ['text']
            },
            ...(supportsReasoning &&
            /gpt|^o\d|codex/i.test(modelId) &&
            input.effort &&
            (!capabilities?.reasoning_efforts || capabilities.reasoning_efforts.includes(input.effort))
              ? { options: { reasoningEffort: input.effort } }
              : {})
          }
        }
      }
    },
    // MCP naming deliberately matches existing Skill instructions.
    mcp: Object.fromEntries(
      lightweight
        ? [mcp('mcp__assistant_', 'assistant')]
        : [
            mcp('mcp__assistant_', 'assistant'),
            mcp('mcp__browser_', 'browser'),
            ...integrationIds.map((id) => mcp(assistantMcpAlias(id), 'assistant', id))
          ]
    ),
    permission: {
      // Inherit native agent defaults, including .env protection and doom-loop
      // approval. Do not turn Build into a second ask-for-every-tool policy.
      skill: { '*': 'allow', 'customize-opencode': 'deny' },
      external_directory: { '*': 'ask', ...externalDirectories },
      websearch: 'deny',
      'mcp__assistant_*': readOnly ? 'deny' : 'allow',
      'mcp__browser_*': readOnly ? 'deny' : 'allow',
      'zen_external_*': readOnly || lightweight ? 'deny' : 'ask',
      mcp__assistant__web_search: 'allow',
      mcp__assistant__literature_search: 'allow',
      mcp__assistant__read_paper: 'allow',
      mcp__assistant__read_webpage: 'allow',
      mcp__assistant__environment: 'allow',
      mcp__assistant__skill_status: 'allow',
      mcp__assistant__read_document: 'allow',
      // Native permission patterns, not a second command parser or a sandbox.
      // Ordinary automatic tasks remain automatic; common deletion commands still ask.
      bash: readOnly
        ? 'deny'
        : {
            '*': 'allow',
            ...Object.fromEntries(
              ['rm', 'rmdir', 'del', 'erase', 'rd', 'Remove-Item', 'remove-item', 'REMOVE-ITEM', 'DEL', 'RD'].flatMap(
                (command) => [
                  [command, 'ask'],
                  [`${command} *`, 'ask'],
                  [`* ${command} *`, 'ask'],
                  [`*/${command} *`, 'ask'],
                  [`*\\${command} *`, 'ask']
                ]
              )
            )
          },
      ...(readOnly ? { edit: 'deny' } : {}),
      question: lightweight ? 'deny' : 'allow',
      task: { '*': 'deny', general: readOnly ? 'deny' : 'ask', explore: 'ask' },
      ...(lightweight
        ? {
            '*': 'deny',
            read: 'deny',
            glob: 'deny',
            grep: 'deny',
            skill: 'deny',
            external_directory: 'deny',
            bash: 'deny',
            edit: 'deny',
            'mcp__assistant_*': 'deny',
            'mcp__browser_*': 'deny',
            ...Object.fromEntries(LIGHTWEIGHT_TOOLS.map((tool) => [`mcp__assistant__${tool}`, 'allow']))
          }
        : {})
    }
  }
}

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
      env[name] = value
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
    TEMP: temporaryDirectory,
    TMP: temporaryDirectory,
    TMPDIR: temporaryDirectory,
    HOME: path.join(root, 'home'),
    USERPROFILE: path.join(root, 'home'),
    APPDATA: path.join(root, 'home', 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(root, 'home', 'AppData', 'Local'),
    ProgramData: path.join(root, 'managed'),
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
    OPENCODE_EXPERIMENTAL_BACKGROUND_SUBAGENTS: 'false',
    OPENCODE_ENABLE_QUESTION_TOOL: 'true',
    npm_config_offline: 'true',
    npm_config_audit: 'false',
    npm_config_fund: 'false',
    NO_PROXY: [base.NO_PROXY, base.no_proxy, '127.0.0.1,localhost,::1'].filter(Boolean).join(','),
    OPENCODE_FILEWATCHER_DISABLE: '1',
    OPENCODE_PASSWORD: password,
    OPENCODE_CLIENT: 'zen-ai'
  }
}
