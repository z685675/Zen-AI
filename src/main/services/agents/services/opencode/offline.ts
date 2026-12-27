import fs from 'node:fs/promises'
import path from 'node:path'

import { OPENCODE_VERSION, type OpenCodeConfig } from './config'

export function registerOpenCodeCompletionGuard(
  config: OpenCodeConfig,
  directory: string,
  limits: {
    subagentConcurrency: number
    subagentTurnLimit: number
    previewBridge?: { url: string; token: string }
    fileBridge?: { url: string; token: string }
  }
): void {
  config.plugins.push({ package: directory, options: { mode: config.default_agent, ...limits } })
  // OpenCode matches absolute plugin targets as wildcard patterns. Keep its
  // existing isolated discovery path when an OS path cannot be matched exactly.
  if (/[*?]/.test(directory) || (process.platform !== 'win32' && directory.includes('\\'))) return
  config.policies ??= []
  config.policies.push(
    { action: 'plugin.use', resource: '*', effect: 'deny' },
    { action: 'plugin.use', resource: directory, effect: 'allow' }
  )
}

/** Prepare a real bundled installation: no runtime npm registry downloads. */
export async function prepareOpenCodeOfflineConfig(root: string, bundle: string): Promise<string> {
  const config = path.join(root, 'config', 'opencode', 'zen-runtime')
  const modules = path.join(bundle, 'node_modules')
  // Fail early with an actionable dev instruction, rather than quietly doing
  // a network install while the user is waiting for a greeting.
  const version = await fs
    .readFile(path.join(modules, '@opencode', 'plugin', 'package.json'), 'utf8')
    .then((manifest) => JSON.parse(manifest).version)
    .catch(() => undefined)
  if (version !== OPENCODE_VERSION) {
    throw new Error(
      'OpenCode offline dependencies are missing or have the wrong version. Run pnpm runtime:opencode before development or rebuild the installer.'
    )
  }
  await fs.mkdir(config, { recursive: true })
  const target = path.join(config, 'node_modules')
  const existing = await fs.lstat(target).catch((error) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  })
  if (existing?.isSymbolicLink()) {
    const pointsToBundle = (await fs.realpath(target).catch(() => '')) === (await fs.realpath(modules))
    if (!pointsToBundle) {
      // Remove the app-owned junction without dereferencing it.
      await fs.unlink(target)
      await fs.symlink(modules, target, process.platform === 'win32' ? 'junction' : 'dir')
    }
  } else if (existing) {
    throw new Error('Unexpected native assistant dependency directory; refusing to replace it automatically')
  } else {
    await fs.symlink(modules, target, process.platform === 'win32' ? 'junction' : 'dir')
  }
  for (const name of ['package.json', 'package-lock.json', 'server.mjs'])
    await fs.copyFile(path.join(bundle, name), path.join(config, name))
  return config
}
