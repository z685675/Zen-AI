import type { AgentPermissionResult } from '@shared/agents/permissions'

import type { OpenCodeClient } from './client'
import type { NativeForm } from './protocol'

export function questionCall(form: NativeForm) {
  const tool = form.metadata?.tool
  if (
    form.metadata?.kind === 'question' &&
    tool &&
    typeof tool === 'object' &&
    'id' in tool &&
    typeof tool.id === 'string'
  )
    return tool.id
  return undefined
}

export async function answerOpenCodeQuestion(input: {
  question: NativeForm
  client: Pick<OpenCodeClient, 'replyForm' | 'cancelForm'>
  toolCallId: string
  signal: AbortSignal
  ask: (
    name: string,
    value: Record<string, unknown>,
    options: { signal: AbortSignal; toolCallId: string }
  ) => Promise<AgentPermissionResult>
}) {
  const { question: form, client, signal } = input
  const cancel = () => client.cancelForm(form.sessionID, form.id, signal)
  const fields = form.fields
  if (
    !questionCall(form) ||
    !Array.isArray(fields) ||
    fields.length === 0 ||
    fields.length > 16 ||
    !fields.every(
      (field) =>
        field &&
        typeof field.key === 'string' &&
        field.key.length <= 80 &&
        ['string', 'multiselect'].includes(field.type) &&
        typeof field.title === 'string' &&
        field.title.length <= 80 &&
        typeof field.description === 'string' &&
        field.description.length <= 4000 &&
        Array.isArray(field.options) &&
        field.options.length <= 32 &&
        field.options.every(
          (option) =>
            option &&
            typeof option.label === 'string' &&
            option.label.length <= 512 &&
            typeof option.value === 'string' &&
            option.value.length <= 4000 &&
            (option.description === undefined ||
              (typeof option.description === 'string' && option.description.length <= 2000))
        )
    ) ||
    new Set(fields.map((field) => field.key)).size !== fields.length
  ) {
    await cancel()
    return
  }
  const questions = fields.map((field) => ({
    question: field.description,
    header: field.title,
    options: field.options!,
    multiSelect: field.type === 'multiselect',
    allowCustom: field.custom === true
  }))
  const result = await input.ask('question', { questions }, { signal, toolCallId: input.toolCallId })
  if (signal.aborted) return
  if (result.behavior === 'deny') {
    // The native question accepts omitted optional fields as Unanswered.
    await client.replyForm(form.sessionID, form.id, {}, signal)
    return
  }
  const answers = result.updatedInput?.nativeAnswers
  if (!Array.isArray(answers) || answers.length !== fields.length) {
    await cancel()
    return
  }
  const pairs: Array<[string, string | string[]]> = []
  for (const [index, list] of answers.entries()) {
    const field = fields[index]
    const question = questions[index]
    if (
      !Array.isArray(list) ||
      list.length === 0 ||
      list.length > 33 ||
      (!question.multiSelect && list.length !== 1) ||
      !list.every(
        (value) =>
          typeof value === 'string' &&
          value.trim().length > 0 &&
          value.length <= 4000 &&
          (question.allowCustom || question.options.some((option) => option.label === value))
      )
    ) {
      await cancel()
      return
    }
    const values = list.map((value) => question.options.find((option) => option.label === value)?.value ?? value)
    pairs.push([field.key, question.multiSelect ? values : values[0]])
  }
  await client.replyForm(form.sessionID, form.id, Object.fromEntries(pairs), signal)
}
