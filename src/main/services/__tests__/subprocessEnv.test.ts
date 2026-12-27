import { execFileSync } from 'node:child_process'

import { expect, it } from 'vitest'

import { buildSanitizedSubprocessEnv } from '../subprocessEnv'
it('drops mixed-case secrets and authenticated proxy, retains explicit stdio key', () => {
  for (const kind of ['python', 'stdio'] as const) {
    const env = buildSanitizedSubprocessEnv(
      {
        Path: 'bin',
        Opencode_Password: 'fake',
        HTTPS_PROXY: 'https://fake:key@local',
        OPENAI_API_KEY: 'fake',
        ZEN_FILE_CHANGES_AUTH: 'fake'
      },
      kind,
      { SERVICE_KEY: 'service', OPENCODE_CONFIG_CONTENT: 'fake' }
    )
    expect(JSON.stringify(env)).not.toContain('fake')
    expect(env.Path).toBe('bin')
    expect(env.SERVICE_KEY).toBe('service')
  }
})

it.each(['python', 'stdio'] as const)('runs a child with the filtered %s environment', (kind) => {
  const env = buildSanitizedSubprocessEnv(
    {
      SystemRoot: process.env.SystemRoot,
      OPENCODE_PASSWORD: 'fake',
      ZEN_FILE_CHANGES_AUTH: 'fake',
      OPENAI_API_KEY: 'fake',
      OpEnCoDe_Config_content: 'fake'
    },
    kind
  )
  const result = execFileSync(
    process.execPath,
    ['-e', "console.log(Object.values(process.env).includes('fake')?'leaked':'clean')"],
    { env, encoding: 'utf8', windowsHide: true }
  )
  expect(result.trim()).toBe('clean')
})
