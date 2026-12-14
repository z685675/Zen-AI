import { configureStore } from '@reduxjs/toolkit'
import toolPermissions, { toolPermissionsActions } from '@renderer/store/toolPermissions'
import type { NormalToolResponse } from '@renderer/types'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { Provider } from 'react-redux'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import AskUserQuestionCard from '../AskUserQuestionCard'

vi.mock(import('react-i18next'), async (importOriginal) => ({
  ...(await importOriginal()),
  useTranslation: () => ({ t: (key: string) => key })
}))

const respond = vi.fn()
beforeEach(() => {
  respond.mockReset().mockResolvedValue({ success: true })
  vi.stubGlobal('api', { agentTools: { respondToPermission: respond } })
})
afterEach(() => vi.unstubAllGlobals())

function showQuestion(multiple = false) {
  const input = {
    questions: [
      {
        question: 'Pick the output',
        header: 'Format',
        multiple,
        options: [
          { label: 'Word', description: 'Editable document' },
          { label: 'PDF', description: 'Fixed-layout document' }
        ]
      }
    ]
  }
  const response = {
    id: 'block',
    toolCallId: 'call',
    status: 'pending',
    arguments: input,
    tool: { name: 'question', id: 'question', type: 'builtin' }
  } as NormalToolResponse
  const store = configureStore({ reducer: { toolPermissions } })
  store.dispatch(
    toolPermissionsActions.requestReceived({
      requestId: 'request',
      toolName: 'question',
      toolId: 'question',
      toolCallId: 'call',
      requiresPermissions: true,
      input,
      inputPreview: '',
      createdAt: 1,
      suggestions: []
    })
  )
  const view = render(
    <Provider store={store}>
      <AskUserQuestionCard toolResponse={response} />
    </Provider>
  )
  return {
    ...view,
    showCompleted: () =>
      view.rerender(
        <Provider store={store}>
          <AskUserQuestionCard
            toolResponse={{
              ...response,
              status: 'done',
              arguments: { ...input, answers: { 'Pick the output': 'PDF' } }
            }}
          />
        </Provider>
      )
  }
}

it('selects with digits and submits the native answer with Enter', async () => {
  const { showCompleted } = showQuestion()
  expect(screen.getByText('2', { selector: 'kbd' })).toBeInTheDocument()
  fireEvent.keyDown(document.body, { key: '2' })
  expect(screen.getByRole('radio', { name: 'PDF' })).toBeChecked()
  const header = screen.getByRole('button', { name: /agent.askUserQuestion.title/ })
  fireEvent.click(header)
  act(() => header.focus())
  fireEvent.keyDown(header, { key: 'Enter' })
  await waitFor(() =>
    expect(respond).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        requestId: 'request',
        behavior: 'allow',
        updatedInput: expect.objectContaining({ nativeAnswers: [['PDF']] })
      })
    )
  )
  showCompleted()
  expect(header).toHaveTextContent('PDF')
  fireEvent.click(header)
  expect(screen.getByText('PDF')).toBeInTheDocument()
  fireEvent.keyDown(document.body, { key: 'Enter' })
  expect(respond).toHaveBeenCalledTimes(1)
})

it('toggles multi-select digits, ignores editable focus and folds with a selected summary', async () => {
  showQuestion(true)
  fireEvent.click(screen.getByText('agent.askUserQuestion.other'))
  const custom = screen.getByRole('textbox')
  act(() => custom.focus())
  expect(fireEvent.keyDown(custom, { key: '1' })).toBe(true)
  fireEvent.change(custom, { target: { value: 'Custom' } })
  fireEvent.keyDown(custom, { key: 'Enter' })
  expect(respond).not.toHaveBeenCalled()
  expect(screen.getByRole('checkbox', { name: 'Word' })).not.toBeChecked()

  act(() => custom.blur())
  for (const key of ['1', '2', '1']) fireEvent.keyDown(document.body, { key })
  expect(screen.getByRole('checkbox', { name: 'PDF' })).toBeChecked()
  expect(screen.getByRole('checkbox', { name: 'Word' })).not.toBeChecked()
  const header = screen.getByRole('button', { name: /agent.askUserQuestion.title/ })
  fireEvent.click(header)
  expect(header).toHaveAttribute('aria-expanded', 'false')
  expect(screen.getByText('PDF, Custom')).toBeVisible()
  expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
  fireEvent.click(header)
  expect(screen.getByRole('textbox')).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: 'agent.askUserQuestion.submit' }))
  await waitFor(() =>
    expect(respond).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        updatedInput: expect.objectContaining({ nativeAnswers: [['PDF', 'Custom']] })
      })
    )
  )
})
