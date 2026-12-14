import { createAssistantToolFailure, readAssistantToolFailure } from '@shared/agents/toolFailure'
import { describe, expect, it } from 'vitest'

import { projectHistory } from '../protocol'
import { OpenCodeStreamState } from '../transform'

const event = (type: string, data: Record<string, unknown>, created = 1) => ({
  id: 'evt-fixture',
  type,
  created,
  data: { sessionID: 'native', ...data }
})
const message = (info: Record<string, unknown>) => event('session.step.ended', { assistantMessageID: 'reply', ...info })

function pushPart(state: OpenCodeStreamState, value: Record<string, any>) {
  const message = { assistantMessageID: value.messageID ?? 'reply' }
  if (value.type === 'tool') {
    const { callID: id, tool, state: part } = value
    const data = { ...message, id }
    return [
      ...state.consume(event('session.tool.input.started', { ...data, name: tool })),
      ...state.consume(event('session.tool.called', { ...data, input: part.input }, part.time?.start)),
      ...state.consume(
        event(
          part.status === 'error' ? 'session.tool.failed' : 'session.tool.success',
          {
            ...data,
            metadata: part.metadata,
            content: [{ type: 'text', text: part.output ?? '' }, ...(part.attachments ?? [])],
            error: part.error ? { message: part.error } : undefined
          },
          part.time?.end
        )
      )
    ]
  }
  return state.consume(event('session.text.delta', { ...message, ordinal: 0, delta: value.text }))
}

describe('OpenCode event translation', () => {
  it('recognizes provider refusal in live step events and replayed history', () => {
    const state = new OpenCodeStreamState('native', 'zen', new Set())
    const error = { type: 'provider.invalid-request', message: 'Refusal from provider' }
    state.consume(event('session.step.failed', { assistantMessageID: 'reply', finish: 'content-filter', error }))
    expect(state.contentFilterError).toMatchObject({
      name: 'provider.content-filter',
      data: { message: error.message }
    })
    expect(
      projectHistory([{ id: 'reply', type: 'assistant', time: { created: 1 }, finish: 'content-filter', error }])[0]
        .info.error
    ).toEqual(state.contentFilterError)
  })

  it('does not treat an interrupted Code Mode subcall as a completed read or a parent tool failure', () => {
    const observed: string[] = []
    const state = new OpenCodeStreamState('native', 'zen', new Set(), (_id, _index, tool) => observed.push(tool))
    const chunks = pushPart(state, {
      type: 'tool',
      callID: 'run',
      tool: 'execute',
      state: {
        status: 'completed',
        input: {},
        metadata: {
          toolCalls: [
            { tool: 'mcp__assistant__read_document', input: { file_path: './not-read.pdf' }, status: 'interrupted' },
            { tool: 'mcp__assistant__list_preferences', input: {}, status: 'completed' }
          ]
        },
        output: 'Available results'
      }
    })
    expect(chunks.map((chunk) => chunk.type)).toEqual(['tool-call', 'tool-result'])
    expect(chunks[1]).toMatchObject({ providerMetadata: { opencode: { interruptedToolCalls: 1 } } })
    expect(observed).toEqual(['mcp__assistant__list_preferences'])
  })

  it.each([1, 127, -1, null])(
    'reports a completed native command with exit %s as a tool failure without ending the task',
    (exit) => {
      const state = new OpenCodeStreamState('native', 'zen', new Set())
      state.consume(message({}))
      const value = {
        type: 'tool',
        callID: 'command',
        tool: 'bash',
        state: {
          status: 'completed',
          input: { command: 'missing-program' },
          output: 'The command could not be executed.',
          metadata: { exit },
          time: { start: 100, end: 200 }
        }
      }
      const chunks = pushPart(state, value)
      expect(chunks.map((chunk) => chunk.type)).toEqual(['tool-call', 'tool-error'])
      expect(chunks[1]).toMatchObject({
        toolCallId: 'zen:command',
        error: `${exit === null ? 'Command was interrupted or timed out before an exit status was available.' : `Command exited with code ${exit}.`}\nThe command could not be executed.`,
        providerMetadata: { opencode: { toolExitCode: exit, toolStartedAt: 100, toolFinishedAt: 200 } }
      })
      expect(pushPart(state, value)).toEqual([])
      expect(
        pushPart(state, { id: 'next', type: 'text', text: 'I will use the managed document renderer.' })
      ).toMatchObject([{ type: 'text-start' }, { type: 'text-delta' }])
    }
  )

  it.each([0, undefined, '1'])(
    'does not guess native command failures from output or an invalid exit value (%s)',
    (exit) => {
      const state = new OpenCodeStreamState('native', 'zen', new Set())
      state.consume(message({}))
      expect(
        pushPart(state, {
          type: 'tool',
          callID: 'command',
          tool: 'bash',
          state: {
            status: 'completed',
            input: {},
            output: 'A report about errors, not a failed execution.',
            metadata: { exit }
          }
        }).map((chunk) => chunk.type)
      ).toEqual(['tool-call', 'tool-result'])
    }
  )

  it('does not interpret another tool metadata field as a shell exit code', () => {
    const state = new OpenCodeStreamState('native', 'zen', new Set())
    state.consume(message({}))
    expect(
      pushPart(state, {
        type: 'tool',
        callID: 'read',
        tool: 'read',
        state: { status: 'completed', input: {}, output: 'File contents', metadata: { exit: 1 } }
      }).map((chunk) => chunk.type)
    ).toEqual(['tool-call', 'tool-result'])
  })

  it('does not retain native binary tool attachments or forward them as renderer/diagnostic metadata', () => {
    const state = new OpenCodeStreamState('native', 'zen', new Set())
    state.consume(message({}))
    const chunks = pushPart(state, {
      type: 'tool',
      callID: 'pdf',
      tool: 'read',
      state: {
        status: 'completed',
        input: { filePath: 'large.pdf' },
        output: 'PDF read successfully',
        attachments: [
          { type: 'file', mime: 'application/pdf', url: `data:application/pdf;base64,${'A'.repeat(13_167_348)}` }
        ]
      }
    })
    expect(JSON.stringify(chunks)).not.toContain('data:application/pdf')
    expect((state as any).parts.size).toBe(0)
    expect(chunks.map((chunk) => chunk.type)).toEqual(['tool-call', 'tool-result'])
    expect(state.closeParts()).toEqual([])
  })
  it('preserves product failure envelopes through native MCP tool errors without replay', () => {
    const state = new OpenCodeStreamState('native', 'zen', new Set())
    state.consume(message({}))
    const failure = createAssistantToolFailure('create_file', 'Office quality validation failed')
    const value = {
      type: 'tool',
      callID: 'failed-tool',
      tool: 'mcp__assistant__create_file',
      state: {
        status: 'error',
        input: { file_path: 'test.xlsx' },
        error: JSON.stringify({ status: 'failed', failure })
      }
    }
    const chunks = pushPart(state, value)
    const error = chunks.find((chunk) => chunk.type === 'tool-error')
    expect(error?.type === 'tool-error' ? readAssistantToolFailure(error.error) : undefined).toEqual(failure)
    expect(pushPart(state, value)).toEqual([])
  })
  it('deduplicates live final text against durable history and preserves cumulative Zen text', () => {
    const state = new OpenCodeStreamState('native', 'zen', new Set())
    const data = { assistantMessageID: 'reply', ordinal: 0 }
    expect(state.consume(event('session.text.delta', { ...data, delta: '你' })).map((chunk) => chunk.type)).toEqual([
      'text-start',
      'text-delta'
    ])
    expect(state.consume(event('session.text.delta', { ...data, delta: '好' }))).toMatchObject([
      { type: 'text-delta', text: '你好' }
    ])
    expect(state.consume(event('session.text.ended', { ...data, text: '你好' }))).toMatchObject([
      { type: 'text-end', providerMetadata: { text: { value: '你好' } } }
    ])
    expect(
      state.restore(
        projectHistory([
          {
            id: 'reply',
            type: 'assistant',
            time: { created: 1, completed: 2 },
            content: [{ type: 'text', text: '你好' }]
          }
        ])[0]
      )
    ).toEqual([])
  })
  it('does not expose previous history or native compaction summaries as new answers', () => {
    const state = new OpenCodeStreamState('native', 'zen', new Set(['previous']))
    expect(pushPart(state, { messageID: 'previous', type: 'text', text: 'old' })).toEqual([])
    const chunks = state.consume(event('session.compaction.delta', { text: 'internal summary' }))
    expect(chunks).toEqual([
      {
        type: 'raw',
        rawValue: { type: 'opencode_internal_progress', stage: 'compacting', kind: 'text', characters: 16 }
      }
    ])
    expect(JSON.stringify(chunks)).not.toContain('internal summary')
    expect(state.consume(event('session.compaction.ended', { text: 'internal summary' }))).toEqual([])
    expect(state.hasVisibleOutput).toBe(false)
    expect(state.closeParts()).toEqual([])
  })
  it('counts only nonempty summary deltas as progress and ignores whole checkpoint snapshots', () => {
    const state = new OpenCodeStreamState('native', 'zen', new Set())
    expect(state.consume(event('session.compaction.delta', { text: ' ' }))).toEqual([])
    expect(state.consume(event('session.compaction.delta', { text: 'work' }))).toMatchObject([
      { rawValue: { characters: 4 } }
    ])
    expect(state.consume(event('session.compaction.ended', { text: 'work' }))).toEqual([])
  })
  it('namespaces tool calls, preserves MCP content and emits each result once', () => {
    const state = new OpenCodeStreamState('native', 'zen', new Set())
    state.consume(message({}))
    const value = {
      type: 'tool',
      callID: 'tool1',
      tool: 'mcp__assistant__create_file',
      state: {
        status: 'completed',
        input: { filename: 'report.xlsx' },
        output: 'console text',
        metadata: { content: [{ type: 'text', text: '{"path":"report.xlsx"}' }] }
      }
    }
    const chunks = pushPart(state, value)
    expect(chunks).toMatchObject([
      { type: 'tool-call', toolCallId: 'zen:tool1' },
      { type: 'tool-result', output: { content: [{ type: 'text' }] } }
    ])
    expect(pushPart(state, value)).toEqual([])
  })
  it('subtracts prior usage to include native session totals without counting the same step twice', () => {
    const baseline = { input: 100, output: 50, reasoning: 0, cache: { read: 50, write: 0 } }
    const state = new OpenCodeStreamState('native', 'zen', new Set(), undefined, baseline)
    state.consume(message({ tokens: { input: 12, output: 8, reasoning: 2, cache: { read: 6, write: 0 } } }))
    state.consume(
      event('session.usage.updated', {
        tokens: { input: 117, output: 59, reasoning: 2, cache: { read: 56, write: 0 } }
      })
    )
    expect(state.usage()).toMatchObject({ inputTokens: 23, outputTokens: 11 })
  })
  it('adds latest usage once per native message, including cache reads', () => {
    const state = new OpenCodeStreamState('native', 'zen', new Set())
    const info = { tokens: { input: 20, output: 10, reasoning: 3, cache: { read: 80, write: 5 } } }
    state.consume(message(info))
    state.consume(message(info))
    expect(state.usage()).toMatchObject({
      inputTokens: 105,
      outputTokens: 13,
      totalTokens: 118,
      inputTokenDetails: { cacheReadTokens: 80 },
      outputTokenDetails: { textTokens: 10, reasoningTokens: 3 }
    })
  })
  it('sums distinct native step-finish records, not the last-step message counter or duplicate snapshots', () => {
    const state = new OpenCodeStreamState('native', 'zen', new Set())
    const first = { input: 20, output: 10, reasoning: 3, cache: { read: 80, write: 5 } }
    const last = { input: 30, output: 20, reasoning: 7, cache: { read: 90, write: 0 } }
    state.consume(message({ assistantMessageID: 'first', tokens: first }))
    state.consume(message({ assistantMessageID: 'first', tokens: first }))
    state.consume(message({ assistantMessageID: 'last', tokens: last }))
    expect(state.usage()).toMatchObject({
      inputTokens: 225,
      outputTokens: 40,
      totalTokens: 265,
      inputTokenDetails: { cacheReadTokens: 170, cacheWriteTokens: 5 },
      outputTokenDetails: { reasoningTokens: 10, textTokens: 30 }
    })
  })
})

it('announces input starts and classifies nested work before tool completion', () => {
  const stages: string[] = []
  const state = new OpenCodeStreamState('native', 'zen', new Set(), undefined, undefined, (stage) => stages.push(stage))
  const data = { assistantMessageID: 'reply', id: 'tool' }
  state.consume(event('session.tool.input.started', { ...data, name: 'read' }))
  expect(stages).toEqual(['reading_materials'])
  state.consume(event('session.tool.input.started', { ...data, id: 'nested', name: 'execute' }))
  state.consume(
    event('session.tool.called', {
      ...data,
      id: 'nested',
      input: { code: 'tools.mcp__assistant_.export_html_to_pptx()' }
    })
  )
  expect(stages.at(-1)).toBe('creating_slides')
  state.consume(
    event('session.tool.input.started', { ...data, id: 'validation', name: 'mcp__assistant__validate_file' })
  )
  state.consume(event('session.tool.called', { ...data, id: 'validation', input: { file_path: 'test.xlsx' } }))
  expect(stages.slice(-2)).toEqual(['reviewing_layout', 'checking_formulas'])
})
