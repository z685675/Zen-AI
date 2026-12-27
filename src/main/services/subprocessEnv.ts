const system =
  /^(APPDATA|COMSPEC|HOME|HOMEDRIVE|HOMEPATH|LANG|LC_ALL|LC_CTYPE|LOCALAPPDATA|PATH|PATHEXT|SYSTEMDRIVE|SYSTEMROOT|TEMP|TMP|TMPDIR|USERPROFILE|WINDIR|SHELL|USER|LOGNAME|TZ)$/i
const internal = /^(OPENCODE_.*|ZEN_.*|NODE_OPTIONS|ELECTRON_RUN_AS_NODE)$/i
export function buildSanitizedSubprocessEnv(
  base: NodeJS.ProcessEnv,
  kind: 'python' | 'stdio',
  explicit: Readonly<Record<string, string | undefined>> = {}
): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [name, value] of Object.entries(base)) {
    if (
      value !== undefined &&
      (system.test(name) || (kind === 'stdio' && /^(https?|all|no|socks)_proxy$/i.test(name) && !value.includes('@')))
    )
      env[name] = value
  }
  for (const [name, value] of Object.entries(explicit)) {
    if (value === undefined || internal.test(name) || (/_proxy$/i.test(name) && value.includes('@'))) continue
    env[name] = value
  }
  return env
}
