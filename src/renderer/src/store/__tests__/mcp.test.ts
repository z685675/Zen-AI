import { BuiltinMCPServerNames } from '@renderer/types'
import { createMigrate } from 'redux-persist'
import { describe, expect, it } from 'vitest'

import { builtinMCPServers, hubMCPServer } from '../mcp'
import { migrateBuiltinMcp } from '../migrateBuiltinMcp'

describe('Zen built-ins and persisted MCP migration 231', () => {
  it('offers only fetch and filesystem, with hub and browser reserved for internal use', () => {
    expect(builtinMCPServers.map((s) => s.name)).toEqual(['@zen/fetch', '@zen/filesystem'])
    expect(Object.values(BuiltinMCPServerNames).sort()).toEqual([
      '@zen/browser',
      '@zen/fetch',
      '@zen/filesystem',
      '@zen/hub'
    ])
    expect(hubMCPServer).toMatchObject({ id: 'hub', name: '@zen/hub', isActive: true })
    expect([...builtinMCPServers, hubMCPServer].every((s) => s.provider === 'Zen-AI')).toBe(true)
  })
  it('preserves configuration, IDs and manual mode, removes only legacy built-ins and is idempotent', async () => {
    const removed = [
      'flomo',
      'didi-mcp',
      'nowledge-mem',
      'mcp-auto-install',
      'dify-knowledge',
      'brave-search',
      'memory',
      'sequentialthinking',
      'python'
    ].map((id) => ({ id, name: '@cherry/' + id, type: 'inMemory', installSource: 'builtin' }))
    const kept = ['fetch', 'filesystem', 'browser', 'hub'].map((id) => ({
      id,
      name: '@cherry/' + id,
      type: 'inMemory',
      provider: 'CherryAI',
      args: ['D:/documents'],
      env: { EXAMPLE: 'abc' },
      isActive: id === 'filesystem',
      disabledAutoApproveTools: ['write'],
      disabledTools: ['example']
    }))
    const external = [
      { id: 'manual', name: '@cherry/flomo', type: 'inMemory', installSource: 'manual' },
      { id: 'http', name: '@cherry/fetch', type: 'sse', baseUrl: 'https://example.test' },
      { id: 'cli', name: '@cherry/python', type: 'stdio', command: 'python' },
      { id: 'custom', name: '@cherry/custom', type: 'inMemory' },
      { id: 'protocol', name: '@cherry/filesystem', type: 'inMemory', installSource: 'protocol' },
      { id: 'other', name: '@cherry/memory', type: 'inMemory', command: 'custom' }
    ]
    const state = {
      _persist: { version: 230, rehydrated: true },
      mcp: { servers: [...removed, ...kept, ...external] },
      assistants: { defaultAssistant: { mcpServers: removed }, assistants: [{ mcpServers: kept }] }
    }
    const migrate = createMigrate({ '231': migrateBuiltinMcp as any })
    const result = (await migrate(state, 231)) as unknown as Parameters<typeof migrateBuiltinMcp>[0]
    const expected = kept.map((s) => ({ ...s, name: '@zen/' + s.id, provider: 'Zen-AI' }))
    expect(result.mcp.servers).toEqual([...expected, ...external])
    expect(result.assistants.defaultAssistant).toMatchObject({ mcpServers: [], mcpMode: 'manual' })
    expect(result.assistants.assistants[0].mcpServers).toEqual(expected)
    const snapshot = JSON.stringify(result)
    expect(JSON.stringify(migrateBuiltinMcp(result))).toEqual(snapshot)
  })
  it('adds missing filesystem safeguards without replacing explicit approvals', () => {
    const old = { type: 'inMemory', name: '@cherry/filesystem', id: 'fs' }
    const state = { mcp: { servers: [old, { ...old, id: 'other', disabledAutoApproveTools: [] }] } }
    const next = migrateBuiltinMcp(state as unknown as Parameters<typeof migrateBuiltinMcp>[0])
    expect(next.mcp.servers.map((s) => s.disabledAutoApproveTools)).toEqual([['write', 'edit', 'delete'], []])
  })
})

describe('MCP filesystem defaults', () => {
  it('disables auto-approve for sensitive filesystem tools by default', () => {
    const filesystemServer = builtinMCPServers.find((server) => server.name === BuiltinMCPServerNames.filesystem)

    expect(filesystemServer?.disabledAutoApproveTools).toEqual(['write', 'edit', 'delete'])
  })

  describe('migration 202: filesystem approval backfill', () => {
    // Isolated migration function matching the logic in migrate.ts version 201
    const migrate202 = (state: any) => {
      const filesystemServer = state.mcp?.servers?.find((s: any) => s.name === '@cherry/filesystem')
      if (filesystemServer && filesystemServer.disabledAutoApproveTools === undefined) {
        filesystemServer.disabledAutoApproveTools = ['write', 'edit', 'delete']
      }
      return state
    }

    const migrate = createMigrate({ '202': migrate202 as any })

    it('backfills manual approval defaults for existing filesystem servers', async () => {
      const state = {
        mcp: {
          servers: [
            {
              id: 'filesystem-server',
              name: '@cherry/filesystem',
              type: 'inMemory',
              args: ['/tmp/workspace'],
              isActive: true
            }
          ]
        },
        _persist: { version: 201, rehydrated: false }
      }

      const migrated: any = await migrate(state, 202)

      expect(migrated.mcp.servers[0].disabledAutoApproveTools).toEqual(['write', 'edit', 'delete'])
    })

    it('preserves existing disabledAutoApproveTools', async () => {
      const state = {
        mcp: {
          servers: [
            {
              id: 'filesystem-server',
              name: '@cherry/filesystem',
              type: 'inMemory',
              args: ['/tmp/workspace'],
              isActive: true,
              disabledAutoApproveTools: ['write']
            }
          ]
        },
        _persist: { version: 201, rehydrated: false }
      }

      const migrated: any = await migrate(state, 202)

      expect(migrated.mcp.servers[0].disabledAutoApproveTools).toEqual(['write'])
    })
  })
})
