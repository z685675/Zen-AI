import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'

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
