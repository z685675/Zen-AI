import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'

import { OPENCODE_PROVIDER_ID } from './config'

interface StartupProvider {
  npm?: string
  name?: string
  options: { baseURL: string; apiKey?: string; headers?: Record<string, string> }
  models?: Record<string, { name?: string; limit?: { context: number; input?: number; output: number } }>
}

const packages: Record<string, string> = {
  '@ai-sdk/openai-compatible': '@opencode/ai/providers/openai-compatible',
  '@ai-sdk/openai': '@opencode/ai/providers/openai',
  '@ai-sdk/anthropic': '@opencode/ai/providers/anthropic',
  '@ai-sdk/google': '@opencode/ai/providers/google'
}

/** Startup uses the app gateway and denies tool execution until native permissions and hooks are migrated. */
export function buildOpenCodeStartupConfig(
  config: { model?: string; provider: Record<string, StartupProvider> },
  pluginDirectory: string
) {
  const provider = config.provider[OPENCODE_PROVIDER_ID]
  const providerPackage = packages[provider.npm ?? '@ai-sdk/openai-compatible']
  if (typeof providerPackage !== 'string') throw new Error('Unsupported OpenCode startup provider')
  const model = config.model?.slice(OPENCODE_PROVIDER_ID.length + 1)
  const { baseURL, apiKey, headers } = provider.options
  return {
    ...(model && { model: { providerID: OPENCODE_PROVIDER_ID, model } }),
    providers: {
      [OPENCODE_PROVIDER_ID]: {
        name: provider.name,
        package: providerPackage,
        settings: { baseURL, apiKey, transport: 'http' },
        headers,
        models:
          provider.models &&
          Object.fromEntries(Object.entries(provider.models).map(([id, { name, limit }]) => [id, { name, limit }]))
      }
    },
    permissions: [{ action: '*', resource: '*', effect: 'deny' }],
    policies: [
      { action: 'provider.use', resource: '*', effect: 'deny' },
      { action: 'provider.use', resource: OPENCODE_PROVIDER_ID, effect: 'allow' }
    ],
    plugins: ['-opencode.browser', pluginDirectory],
    update: 'disable',
    share: 'disabled',
    automations: false,
    snapshots: false,
    formatter: false,
    lsp: false,
    warming: false,
    websearch: false,
    experimental: { full_codemode: false, image_generate: false, video_generate: false }
  }
}

/** OpenCode 2.4.2 reads managed settings even with project discovery disabled. */
export async function assertNoHostOpenCodeConfig(platform = process.platform): Promise<void> {
  const paths =
    platform === 'darwin'
      ? [
          '/Library/Application Support/opencode',
          '/Library/Managed Preferences/ai.opencode.managed.plist',
          path.join('/Library/Managed Preferences', os.userInfo().username, 'ai.opencode.managed.plist')
        ]
      : platform === 'linux'
        ? ['/etc/opencode']
        : [] // The Windows CLI resolves its system directory under the private ProgramData.
  for (const candidate of paths) {
    try {
      await fs.lstat(candidate)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw new Error('Could not verify isolation from host OpenCode managed configuration', { cause: error })
    }
    throw new Error('OpenCode 2.4.2 cannot isolate this host’s managed configuration')
  }
}

export function verifyOpenCodeConfigSources(sources: unknown, directory: string, expectedJson: string): void {
  if (!Array.isArray(sources) || sources.length !== 2)
    throw new Error('Unexpected OpenCode managed configuration sources')
  const [configDirectory, document] = sources
  if (
    configDirectory?.type !== 'directory' ||
    typeof configDirectory.path !== 'string' ||
    path.normalize(configDirectory.path) !== path.normalize(directory) ||
    document?.type !== 'document' ||
    document.path !== undefined ||
    !isDeepStrictEqual(document.info, JSON.parse(expectedJson))
  ) {
    throw new Error('OpenCode managed configuration override detected')
  }
}
