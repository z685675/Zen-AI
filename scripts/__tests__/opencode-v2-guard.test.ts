import { registerHooks } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { afterEach, describe, expect, it, vi } from 'vitest'

const trackedEnv = ['ZEN_FILE_CHANGES_URL', 'ZEN_FILE_CHANGES_AUTH', 'ZEN_FILE_CHANGES_TOKEN']

async function loadGuard(parentID = 'another-parent') {
  const uri = pathToFileURL(path.resolve('resources/opencode-runtime/server.mjs')).href
  // The native CLI supplies this API. The unit test needs only its registration wrapper.
  const loader = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === '@opencode/plugin' && context.parentURL === uri)
        return { shortCircuit: true, url: 'data:text/javascript,export const Plugin={define: (plugin) => plugin}' }
      return next(specifier, context)
    }
  })
  const { default: plugin } = await import(/* @vite-ignore */ uri).finally(() => loader.deregister())
  const handlers = new Map<string, (...args: any[]) => Promise<void> | void>()
  const hook = (domain: string) => async (name: string, callback: (...args: any[]) => Promise<void> | void) => {
    handlers.set(`${domain}:${name}`, callback)
  }
  const setup = await plugin.setup({
    location: { directory: path.resolve('workspace') },
    options: { mode: 'build', subagentConcurrency: 2, subagentTurnLimit: 16 },
    event: { subscribe: async function* () {} },
    session: { hook: hook('session'), get: async () => ({ parentID }) },
    permission: { hook: hook('permission') },
    tool: {
      hook: hook('tool'),
      transform: async (callback: (...args: any[]) => void) => handlers.set('tool:transform', callback)
    }
  })
  return { handlers, setup }
}
afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe('OpenCode v2 native permission hooks', () => {
  it('pins available primary assistant tools without adding tools or changing their permissions', async () => {
    const { handlers, setup } = await loadGuard()
    try {
      const registry = new Map<string, { options?: Record<string, unknown> }>([
        ['mcp__assistant__web_search', { options: { codemode: { idempotent: true } } }],
        ['mcp__assistant__list_preferences', {}],
        ['mcp__assistant__literature_search', {}],
        ['mcp__assistant__read_paper', {}],
        ['zen_external__generate_image', {}]
      ])
      await handlers.get('tool:transform')!({
        update(id: string, update: (entry: { options?: Record<string, unknown> }) => void) {
          const entry = registry.get(id)
          if (entry) update(entry)
        }
      })
      expect(registry.get('mcp__assistant__web_search')).toEqual({
        options: { codemode: { idempotent: true, pinned: true } }
      })
      expect(registry.get('mcp__assistant__list_preferences')).toEqual({ options: { codemode: { pinned: true } } })
      for (const name of ['literature_search', 'read_paper'])
        expect(registry.get('mcp__assistant__' + name)).toEqual({ options: { codemode: { pinned: true } } })
      expect(registry.get('zen_external__generate_image')).toEqual({})
      expect(registry.has('mcp__assistant__generate_image')).toBe(false)
    } finally {
      setup()
    }
  })

  it('removes inherited tool visibility and rejects a parent-granted edit in Explore', async () => {
    const { handlers, setup } = await loadGuard()
    try {
      const context = { agent: 'explore', tools: { read: {}, glob: {}, grep: {}, write: {}, execute: {}, shell: {} } }
      await handlers.get('session:context')!(context)
      expect(Object.keys(context.tools)).toEqual(['read', 'glob', 'grep'])
      const inherited = { agent: 'explore', action: 'edit', resources: ['fixture.md'], effect: 'allow' }
      await handlers.get('permission:evaluate')!(inherited)
      expect(inherited.effect).toBe('deny')
      await expect(
        handlers.get('tool:execute.before')!({ sessionID: 'child', id: 'one', tool: 'write', agent: 'explore' })
      ).rejects.toThrow('Explore can only')
    } finally {
      setup()
    }
  })

  it('asks for mixed-case deletion commands and preserves an explicit deny', async () => {
    const { handlers, setup } = await loadGuard()
    try {
      const evaluate = handlers.get('permission:evaluate')!
      for (const command of [
        'DEL fixture.txt',
        'RD scratch',
        'remove-item fixture.txt',
        'RM fixture.txt',
        'cmd /c DeL fixture.txt'
      ]) {
        const event = { agent: 'build', action: 'shell', resources: [command], effect: 'allow' }
        await evaluate(event)
        expect(event.effect).toBe('ask')
      }
      const denied = { agent: 'build', action: 'shell', resources: ['DEL fixture.txt'], effect: 'deny' }
      await evaluate(denied)
      expect(denied.effect).toBe('deny')
      const harmless = { agent: 'build', action: 'shell', resources: ['echo DEL'], effect: 'allow' }
      await evaluate(harmless)
      expect(harmless.effect).toBe('allow')
    } finally {
      setup()
    }
  })

  it('rejects external HTTP fetch, the internal API pseudo URL and a cross-parent child', async () => {
    const { handlers, setup } = await loadGuard()
    try {
      for (const [action, resource] of [
        ['webfetch', 'http://127.0.0.1/fixture'],
        ['shell', 'opencode api get /api/session']
      ]) {
        const evaluation = { agent: 'build', action, resources: [resource], effect: 'allow' }
        await handlers.get('permission:evaluate')!(evaluation)
        expect(evaluation.effect).toBe('deny')
      }
      await expect(
        handlers.get('tool:execute.before')!({
          tool: 'subagent',
          agent: 'build',
          sessionID: 'parent',
          id: 'one',
          input: { sessionID: 'child' }
        })
      ).rejects.toThrow('belongs to another conversation')
    } finally {
      setup()
    }
  })

  it('allows an existing child owned by the caller', async () => {
    const { handlers, setup } = await loadGuard('parent')
    try {
      await expect(
        handlers.get('tool:execute.before')!({
          tool: 'subagent',
          agent: 'build',
          sessionID: 'parent',
          id: 'one',
          input: { sessionID: 'child' }
        })
      ).resolves.toBeUndefined()
    } finally {
      setup()
    }
  })

  it('counts both pending admissions and live children toward the concurrency cap', async () => {
    const { handlers, setup } = await loadGuard('parent')
    try {
      const before = handlers.get('tool:execute.before')!
      const after = handlers.get('tool:execute.after')!
      const call = { tool: 'subagent', agent: 'build', sessionID: 'parent', input: { agent: 'explore' } }
      await before({ ...call, id: 'first' })
      await after({ ...call, id: 'first', status: 'completed', result: { metadata: { sessionID: 'child-one' } } })
      await before({ ...call, id: 'second' })
      await expect(before({ ...call, id: 'third' })).rejects.toThrow('Subagent limit')
      await after({ ...call, id: 'second', status: 'error' })
      await expect(before({ ...call, id: 'third' })).resolves.toBeUndefined()
    } finally {
      setup()
    }
  })

  it('keeps the turn admission cap when the user steers the running execution', async () => {
    const { handlers, setup } = await loadGuard('parent')
    try {
      const before = handlers.get('tool:execute.before')!
      const after = handlers.get('tool:execute.after')!
      const prompt = handlers.get('session:prompt')!
      const call = { tool: 'subagent', agent: 'build', sessionID: 'parent', input: { agent: 'explore' } }
      for (let i = 0; i < 16; i++) {
        const attempt = { ...call, id: String(i) }
        await before(attempt)
        await after({ ...attempt, status: 'error' })
      }
      await prompt({ sessionID: 'parent', metadata: { zenSteered: true } })
      await expect(before({ ...call, id: 'steered' })).rejects.toThrow('Subagent limit')
      await prompt({ sessionID: 'parent' })
      await expect(before({ ...call, id: 'new-turn' })).resolves.toBeUndefined()
    } finally {
      setup()
    }
  })

  it('pairs begin and finish for both outcomes and bounds UTF-8 web output', async () => {
    const { handlers, setup } = await loadGuard()
    trackedEnv.forEach((key, index) => vi.stubEnv(key, index === 0 ? 'http://127.0.0.1/file-changes' : 'test'))
    const requests: Array<{ action: string; files: string[]; callId: string }> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url, options) => {
        requests.push(JSON.parse(options.body))
        return new Response(null, { status: 204 })
      })
    )
    try {
      for (const status of ['completed', 'error']) {
        const event = {
          tool: 'write',
          sessionID: 'parent',
          id: status,
          agent: 'build',
          info: {},
          input: { path: 'fixture.md' }
        }
        await handlers.get('tool:execute.before')!(event)
        await handlers.get('tool:execute.after')!({ ...event, status })
      }
      expect(requests.map(({ action, callId }) => [action, callId])).toEqual([
        ['begin', 'parent:completed'],
        ['finish', 'parent:completed'],
        ['begin', 'parent:error'],
        ['finish', 'parent:error']
      ])
      expect(requests[0].files).toEqual([path.resolve('workspace', 'fixture.md')])
      const original = '你好🙂'.repeat(3100)
      const web = { tool: 'webfetch', status: 'completed', result: { content: original, output: { output: original } } }
      await handlers.get('tool:execute.after')!(web)
      expect(Buffer.byteLength(web.result.content)).toBeLessThanOrEqual(16 * 1024)
      expect(web.result.content).toContain('Partial webpage')
      expect(web.result.output).toBeUndefined()
      const pdf = { tool: 'webfetch', status: 'completed', result: { content: '%PDF-1.4', output: {} } }
      await handlers.get('tool:execute.after')!(pdf)
      expect(pdf.result.content).toContain('mcp__assistant__read_paper')
      expect(pdf.result.output).toBeUndefined()
    } finally {
      setup()
    }
  })
})
