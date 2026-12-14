import { configureStore } from '@reduxjs/toolkit'
import messageBlocks, { upsertOneBlock } from '@renderer/store/messageBlock'
import { type MessageBlock, MessageBlockType } from '@renderer/types/newMessage'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { Provider } from 'react-redux'
import { expect, it, vi } from 'vitest'

import { PinnedTodoPanel } from '../PinnedTodoPanel'

vi.mock(import('react-i18next'), async (importOriginal) => ({
  ...(await importOriginal()),
  useTranslation: () => ({
    t: (key: string, vars?: { completed: number; total: number }) =>
      vars ? `${key} ${vars.completed}/${vars.total}` : key
  })
}))

function block(id: string, todos: Array<{ content: string; status: string }>): MessageBlock {
  return {
    id,
    type: MessageBlockType.TOOL,
    metadata: { rawMcpToolResponse: { tool: { name: 'todowrite' }, arguments: { todos } } }
  } as MessageBlock
}

it('displays progress, keeps the completion collapsed and dismisses only the current plan block', () => {
  const messages = {
    messageIdsByTopic: { topic: ['user', 'assistant'] },
    entities: {
      user: { id: 'user', role: 'user' },
      assistant: { id: 'assistant', role: 'assistant', blocks: ['first', 'complete', 'next'] }
    }
  }
  const store = configureStore({ reducer: { messages: () => messages, messageBlocks } })
  store.dispatch(
    upsertOneBlock(
      block('first', [
        { content: 'Prepare', status: 'completed' },
        { content: 'Read source', status: 'in_progress' },
        { content: 'Optional chart', status: 'cancelled' }
      ])
    )
  )
  render(
    <Provider store={store}>
      <PinnedTodoPanel topicId="topic" />
    </Provider>
  )

  const header = screen.getByRole('button', { name: 'Read source' })
  expect(header).toHaveAttribute('aria-expanded', 'false')
  expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '2')
  fireEvent.click(header)
  expect(header).toHaveAttribute('aria-expanded', 'true')
  expect(screen.getByText('Optional chart')).toHaveClass('line-through')

  act(() => {
    store.dispatch(upsertOneBlock(block('complete', [{ content: 'Deliver', status: 'completed' }])))
  })
  expect(screen.getByRole('button', { name: 'agent.todo.panel.completed 1/1' })).toHaveAttribute(
    'aria-expanded',
    'false'
  )
  const beforeClose = store.getState().messageBlocks
  fireEvent.click(screen.getByRole('button', { name: 'agent.todo.panel.dismiss' }))
  expect(screen.queryByRole('progressbar')).not.toBeInTheDocument()
  expect(store.getState().messageBlocks).toBe(beforeClose)

  act(() => {
    store.dispatch(upsertOneBlock(block('next', [{ content: 'New step', status: 'pending' }])))
  })
  expect(screen.getByRole('button', { name: 'New step' })).toBeInTheDocument()
  expect(store.getState().messageBlocks.ids).toEqual(['first', 'complete', 'next'])
})
