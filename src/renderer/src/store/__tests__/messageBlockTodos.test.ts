import type { RootState } from '@renderer/store'
import { isTodoWriteBlock, selectActiveTodoInfo } from '@renderer/store/messageBlock'
import { type MessageBlock, MessageBlockType } from '@renderer/types/newMessage'
import { describe, expect, it } from 'vitest'

function tool(id: string, name: string, todos: unknown, status = 'done'): MessageBlock {
  return {
    id,
    type: MessageBlockType.TOOL,
    metadata: { rawMcpToolResponse: { tool: { name }, arguments: { todos }, status } }
  } as MessageBlock
}

function state(blocks: MessageBlock[], newTurn = false): RootState {
  return {
    messageBlocks: { entities: Object.fromEntries(blocks.map((block) => [block.id, block])) },
    messages: {
      messageIdsByTopic: { topic: ['user', 'assistant', ...(newTurn ? ['next'] : [])] },
      entities: {
        user: { id: 'user', role: 'user', blocks: [] },
        assistant: { id: 'assistant', role: 'assistant', blocks: blocks.map(({ id }) => id) },
        next: { id: 'next', role: 'user', blocks: [] }
      }
    }
  } as unknown as RootState
}

describe('latest task plan', () => {
  it.each(['TodoWrite', 'todowrite', 'OPENCODE__TODOWRITE', 'builtin_todowrite'])('recognizes %s', (name) => {
    expect(isTodoWriteBlock(tool('plan', name, [{ content: 'Read data', status: 'in_progress' }]))).toBe(true)
  })

  it('uses content when activeForm is absent, skips cancelled tasks and retains the latest completion', () => {
    const current = tool('in-progress', 'todowrite', [
      { content: 'Cancelled draft', status: 'cancelled' },
      { content: 'Read data', status: 'in_progress' },
      { content: 'Deliver', status: 'pending' }
    ])
    expect(selectActiveTodoInfo(state([current]), 'topic')).toMatchObject({
      blockId: 'in-progress',
      activeText: 'Read data',
      completedCount: 0,
      cancelledCount: 1,
      totalCount: 3
    })
    const finished = tool('done', 'todowrite', [{ content: 'Deliver', status: 'completed' }])
    expect(selectActiveTodoInfo(state([current, finished]), 'topic')).toMatchObject({
      blockId: 'done',
      activeTodo: undefined,
      completedCount: 1,
      totalCount: 1
    })
    expect(selectActiveTodoInfo(state([current, finished], true), 'topic')).toBeUndefined()
  })

  it('ignores malformed snapshots and clears an old plan when the latest snapshot is empty', () => {
    const current = tool('current', 'todowrite', [{ content: 'Read data', status: 'pending' }])
    const invalid = tool('invalid', 'todowrite', [null])
    const empty = tool('empty', 'todowrite', [])
    expect(selectActiveTodoInfo(state([current, invalid]), 'topic')?.blockId).toBe('current')
    expect(selectActiveTodoInfo(state([current, empty]), 'topic')).toBeUndefined()
  })
})
