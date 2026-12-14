import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'

async function windowsManagedConfigPaths(): Promise<string[]> {
  // The native Bun host uses GetSystemWindowsDirectoryW and takes its drive.
  // Read the system installation path from HKLM rather than ProgramData, which
  // can be redirected in the parent or child environment.
  try {
    const windows = process.env.SystemRoot ?? process.env.WINDIR ?? 'C:\\Windows'
    if (!/^[a-z]:\\[^\r\n]+$/i.test(windows)) throw new Error('Invalid Windows system directory')
    const stdout = await new Promise<string>((resolve, reject) =>
      execFile(
        path.win32.join(windows, 'System32', 'reg.exe'),
        ['query', 'HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion', '/v', 'SystemRoot', '/reg:64'],
        { encoding: 'utf8', windowsHide: true, timeout: 3000, maxBuffer: 4096 },
        (error, output) => (error ? reject(error) : resolve(output))
      )
    )
    const systemRoot = /^\s*SystemRoot\s+REG_SZ\s+([a-z]:\\[^\r\n]+)\s*$/im.exec(stdout)?.[1]
    if (!systemRoot) throw new Error('Missing Windows system directory in registry')
    const managed = path.win32.join(path.win32.parse(systemRoot).root, 'ProgramData', 'opencode')
    // Native config includes an existing managed directory as a source even when both files are absent.
    return [managed, path.win32.join(managed, 'opencode.json'), path.win32.join(managed, 'opencode.jsonc')]
  } catch (error) {
    throw new Error('Could not verify isolation from host OpenCode managed configuration', { cause: error })
  }
}

/** OpenCode reads managed settings even with project discovery disabled. */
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
        : platform === 'win32'
          ? await windowsManagedConfigPaths()
          : []
  for (const candidate of paths) {
    try {
      await fs.lstat(candidate)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw new Error('Could not verify isolation from host OpenCode managed configuration', { cause: error })
    }
    throw new Error('OpenCode cannot isolate this host’s managed configuration')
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
