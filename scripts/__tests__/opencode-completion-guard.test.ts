import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { describe, expect, it } from 'vitest'

const file = pathToFileURL(path.resolve('resources/opencode-runtime/completion-guard.mjs')).href

describe('legacy system prompt bridge until session instruction migration', () => {
  it('restores the system prompt only for the corresponding conversation and synthetic result', async () => {
    const { default: completionGuard } = await import(/* @vite-ignore */ file)
    const hooks = await completionGuard()
    const hook = hooks['chat.message']
    await hook({ sessionID: 'parent' }, { message: { system: 'Zen rules' }, parts: [] })
    const parts = [
      {
        type: 'text',
        synthetic: true,
        text: '<task id="ses_child" state="completed"><summary>Background task completed:'
      }
    ]
    const owned: { system?: string } = {}
    const other: { system?: string } = {}
    await hook({ sessionID: 'parent' }, { message: owned, parts })
    await hook({ sessionID: 'other' }, { message: other, parts })
    expect(owned.system).toBe('Zen rules')
    expect(other.system).toBeUndefined()
  })

  it('leaves native compaction and continuation in control', async () => {
    const { default: completionGuard } = await import(/* @vite-ignore */ file)
    const hooks = await completionGuard()
    expect(hooks).not.toHaveProperty('experimental.compaction.autocontinue')
  })
})
