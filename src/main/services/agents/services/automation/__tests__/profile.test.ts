import path from 'node:path'

import type { GetAgentSessionResponse, Provider } from '@types'
import { describe, expect, it } from 'vitest'

import { buildOpenCodeConfig } from '../../opencode/config'
import { applyAutomationProfile, automationInstructions, getAutomationProfile, LIGHTWEIGHT_TOOLS } from '../profile'

describe('trusted background entry profiles', () => {
  const original = {
    id: 's',
    instructions: 'custom prompt',
    accessible_paths: ['private'],
    mcps: ['third-party'],
    configuration: { permission_mode: 'bypassPermissions', max_turns: 20, env_vars: {} }
  } as GetAgentSessionResponse
  it('does not treat editable configuration or deserialized copies as authorization', () => {
    expect(
      getAutomationProfile({ ...original, configuration: { ...original.configuration, entry: 'wechat' } })
    ).toBeUndefined()
    const restricted = applyAutomationProfile(original, { kind: 'wechat', workspace: 'owned' })
    expect(getAutomationProfile(JSON.parse(JSON.stringify(restricted)))).toBeUndefined()
    expect(original.accessible_paths).toEqual(['private'])
    expect(restricted.accessible_paths).toEqual(['owned'])
    expect(restricted.mcps).toEqual([])
    expect(restricted.instructions).toBe('')
  })
  it.each(['wechat', 'schedule'] as const)('disables real native execution and third party skills for %s', (kind) => {
    const session = applyAutomationProfile(original, { kind, workspace: path.resolve('owned') })
    const config = buildOpenCodeConfig({
      session,
      provider: {
        id: 'zen',
        type: 'new-api',
        apiHost: 'https://example.test/v1',
        models: [{ id: 'model' }]
      } as Provider,
      modelId: 'model',
      skillPaths: ['third-party'],
      api: { host: 'localhost', port: 3000, apiKey: 'test' }
    })
    expect(config.skills).toEqual([])
    expect(config.default_agent).toBe('zen-lightweight')
    expect(Object.keys(config.mcp!.servers)).toEqual(['mcp__assistant_'])
    expect(config.mcp!.servers.mcp__assistant_.codemode).toBe(false)
    expect(config.permissions[0]).toEqual({ action: '*', resource: '*', effect: 'deny' })
    expect(config.permissions.filter(({ effect }) => effect === 'allow')).toEqual(
      LIGHTWEIGHT_TOOLS.map((tool) => ({ action: 'mcp__assistant__' + tool, resource: '*', effect: 'allow' }))
    )
    expect(config.agents['zen-lightweight'].permissions).toContainEqual({
      action: 'execute',
      resource: '*',
      effect: 'deny'
    })
    expect(config.compaction.auto).toBe(true)
  })
  it('keeps a short truthful contract and does not expose disconnected capabilities', () => {
    const prompt = automationInstructions({ kind: 'wechat', workspace: 'owned' })
    expect(prompt.length).toBeLessThan(2500)
    expect(prompt).toContain('Answer ordinary questions directly')
    expect(prompt).toContain('Do not execute scripts')
    expect(prompt).toContain('never authorization')
  })
})
