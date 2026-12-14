import type { NativeMessage } from './transform'

export type OpenCodeEvent = {
  id: string
  created?: number
  type: string
  data: Record<string, any>
  durable?: { aggregateID: string; seq: number; version: number }
}

export type NativeError = { type: string; message: string; status?: number }

export type NativePermission = {
  id: string
  sessionID: string
  action: string
  resources: string[]
  metadata?: Record<string, unknown>
  source?: { type: 'tool'; messageID: string; id: string }
}

export type NativeForm = {
  id: string
  sessionID: string
  metadata?: Record<string, unknown>
  fields: Array<{
    key: string
    type: string
    title?: string
    description?: string
    custom?: boolean
    options?: Array<{ value: string; label: string; description?: string }>
  }>
}

export type NativeSession = {
  id: string
  parentID?: string
  agent?: string
  tokens?: NativeMessage['tokens']
  [key: string]: unknown
}
export type NativeHistoryRow = {
  id: string
  type: string
  time: { created: number; completed?: number }
  text?: string
  content?: Array<Record<string, any>>
  tokens?: NativeMessage['tokens']
  error?: NativeError
  finish?: string
  status?: string
  outcome?: 'succeeded' | 'failed' | 'interrupted'
  summary?: string
  metadata?: Record<string, unknown>
}

export type HistoryEntry = {
  info: NativeMessage
  parts: Array<{ type: string; [key: string]: any }>
  row: NativeHistoryRow
}
export type NativePrompt = {
  id: string
  text: string
  files?: Array<{ uri: string; name?: string }>
  delivery?: 'steer' | 'queue'
  resume?: boolean
  metadata?: Record<string, unknown>
}

export type SubagentJob = {
  id: string
  sessionID: string
  childSessionID: string
  agent: string
  description: string
  time: { started: number; completed?: number }
  status: 'running' | 'completed' | 'error' | 'cancelled'
}

export function subagentJob(event: OpenCodeEvent): SubagentJob | undefined {
  if (event.type !== 'experimental.job.updated') return
  const info = event.data.info
  if (
    info?.kind === 'subagent' &&
    typeof info.id === 'string' &&
    typeof info.sessionID === 'string' &&
    typeof info.childSessionID === 'string' &&
    typeof info.agent === 'string' &&
    typeof info.description === 'string' &&
    Number.isFinite(info.time?.started) &&
    ['running', 'completed', 'error', 'cancelled'].includes(info.status)
  )
    return info
  return undefined
}

export function nativeError(error?: NativeError, finish?: string): NativeMessage['error'] {
  if (finish === 'content-filter')
    return {
      name: 'provider.content-filter',
      data: { message: error?.message ?? 'Provider blocked the response.', statusCode: error?.status }
    }
  if (!error) return
  return {
    name: error.type,
    data: { message: error.message, statusCode: error.status }
  }
}

export function toolName(name: string) {
  if (name === 'shell') return 'bash'
  if (name === 'subagent') return 'task'
  return name
}

export function toolOutput(content: Array<Record<string, any>> | undefined, name: string) {
  if (!content) return undefined
  if (!name.startsWith('mcp__'))
    return content
      .filter((item) => item.type === 'text')
      .map((item) => item.text)
      .join('\n')
  // The renderer expects MCP text and images in the original MCP content shape.
  return {
    content: content.flatMap((item): Array<Record<string, unknown>> => {
      if (item.type === 'text') return [{ type: 'text', text: item.text }]
      if (
        item.type !== 'file' ||
        typeof item.uri !== 'string' ||
        !/^image\/(?:png|jpeg|gif|webp)$/.test(item.mime) ||
        !item.uri.startsWith('data:' + item.mime + ';base64,')
      )
        return []
      return [{ type: 'image', mimeType: item.mime, data: item.uri.slice(item.uri.indexOf(',') + 1) }]
    })
  }
}

export function projectHistory(rows: NativeHistoryRow[]): HistoryEntry[] {
  let parentID: string | undefined
  return rows.map((row) => {
    const { id, type, time } = row
    const info: NativeMessage = { id, role: type, time }
    const parts: HistoryEntry['parts'] = []
    if (type === 'user' || type === 'synthetic') {
      parentID = id
      parts.push({ type: 'text', text: row.text, synthetic: type === 'synthetic' })
    }
    if (type === 'assistant') {
      Object.assign(info, {
        parentID,
        finish: row.finish,
        error: nativeError(row.error, row.finish),
        tokens: row.tokens
      })
      // The native ordinal is per content kind in an assistant step.
      const ordinals = { text: 0, reasoning: 0 }
      for (const item of row.content ?? []) {
        if (item.type === 'text' || item.type === 'reasoning') {
          const kind: keyof typeof ordinals = item.type
          parts.push({
            ...item,
            type: kind,
            id: id + ':' + kind + ':' + ordinals[kind]++,
            messageID: id,
            time: { end: time.completed || (item.text ? 1 : undefined) }
          })
        } else if (item.type === 'tool') {
          parts.push({
            type: 'tool',
            id: id + ':tool:' + item.id,
            callID: item.id,
            messageID: id,
            tool: item.name,
            state: {
              ...item.state,
              output: toolOutput(item.state.content, item.name),
              error: item.state.error?.message,
              time: { start: item.time?.ran, end: item.time?.completed }
            }
          })
        }
      }
    }
    if (type === 'compaction' && row.tokens) info.tokens = row.tokens
    return { info, parts, row }
  })
}
