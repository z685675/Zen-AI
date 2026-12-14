import type { LanguageModelUsage, TextStreamPart } from 'ai'

import { type HistoryEntry, nativeError, type OpenCodeEvent, toolName, toolOutput } from './protocol'

export type NativeMessage = {
  id: string
  role: string
  parentID?: string
  finish?: string
  time?: { completed?: number }
  error?: { name?: string; data?: { message?: string; statusCode?: number } }
  tokens?: { input: number; output: number; reasoning: number; cache: { read: number; write: number } }
}
type Part = TextStreamPart<Record<string, any>>
type NativePart = {
  id: string
  messageID: string
  type: string
  text?: string
  time?: { end?: number }
  [key: string]: any
}

// Only emit fixed stage names. Tool arguments never enter telemetry.
export function toolStage(name: string, input?: unknown): string {
  const tool = name.split(/__|_\./).at(-1) ?? name
  const args = input as { format?: string; file_path?: string; code?: string } | undefined
  const file = String(args?.format || args?.file_path || '').toLowerCase()
  if (tool === 'validate_file') return file.endsWith('xlsx') ? 'checking_formulas' : 'reviewing_layout'
  if (tool === 'preview_html_slides' || tool === 'render_output') return 'reviewing_layout'
  if (tool === 'export_html_to_pptx' || (tool === 'create_file' && file.endsWith('pptx'))) return 'creating_slides'
  if (/^(?:read|read_document|ocr_file|read_paper|transcribe_audio|glob|grep|list|read_webpage)$/.test(tool))
    return 'reading_materials'
  if (tool === 'execute' && typeof args?.code === 'string') {
    const nested = args.code.match(/mcp__assistant_(?:_|\.)\s*(\w+)/)?.[1]
    if (nested) return toolStage(nested)
  }
  return 'working'
}

/** Native full snapshots and deltas share one deduplication state. */
export class OpenCodeStreamState {
  readonly messages = new Map<string, NativeMessage>()
  private readonly parts = new Map<string, NativePart>()
  private readonly nativeTools = new Map<string, NativePart>()
  private sessionTokens?: NativeMessage['tokens']
  private readonly opened = new Set<string>()
  private readonly ended = new Set<string>()
  private readonly calls = new Set<string>()
  private readonly results = new Set<string>()
  private readonly emittedText = new Map<string, string>()
  hasVisibleOutput = false
  contentFilterError?: NativeMessage['error']

  constructor(
    readonly sessionId: string,
    readonly zenSessionId: string,
    readonly previousMessages: Set<string>,
    private observeNested?: (callId: string, index: number, tool: string, input: unknown) => void,
    private initialSessionTokens?: NativeMessage['tokens'],
    private onStage?: (stage: string) => void
  ) {}

  consume(event: OpenCodeEvent): Part[] {
    const data = event.data
    if (data.sessionID !== this.sessionId) return []
    if (event.type === 'session.usage.updated') {
      this.sessionTokens = data.tokens
      return []
    }
    if (event.type === 'session.compaction.delta' && data.text?.trim()) {
      return [
        {
          type: 'raw',
          rawValue: {
            type: 'opencode_internal_progress',
            stage: 'compacting',
            kind: 'text',
            characters: data.text.length
          }
        }
      ]
    }
    const messageID = data.assistantMessageID
    if (typeof messageID !== 'string' || this.previousMessages.has(messageID)) return []
    if (!this.messages.has(messageID)) this.messages.set(messageID, { id: messageID, role: 'assistant' })
    const info = this.messages.get(messageID)!
    if (event.type === 'session.step.ended' || event.type === 'session.step.failed') {
      info.tokens = data.tokens
      info.finish = data.finish
      if (data.finish === 'content-filter') {
        info.error = nativeError(data.error, data.finish)
        this.contentFilterError = info.error
      }
      return []
    }
    const match = /^session\.(text|reasoning)\.(started|delta|ended)$/.exec(event.type)
    if (match) {
      const [, type, phase] = match
      const id = messageID + ':' + type + ':' + data.ordinal
      const part = this.parts.get(id) ?? { id, messageID, type, text: '' }
      if (phase === 'delta') part.text += data.delta
      if (phase === 'ended') {
        part.text = data.text
        part.time = { end: event.created ?? 1 }
      }
      this.parts.set(id, part)
      return this.render(part)
    }
    if (!event.type.startsWith('session.tool.') || typeof data.id !== 'string') return []
    const id = messageID + ':tool:' + data.id
    if (event.type === 'session.tool.input.started') {
      if (!this.nativeTools.has(id)) {
        this.onStage?.(toolStage(String(data.name)))
        this.nativeTools.set(id, {
          id,
          messageID,
          type: 'tool',
          tool: data.name,
          callID: data.id,
          state: { status: 'pending' }
        })
      }
      return []
    }
    const part = this.nativeTools.get(id)
    if (!part || this.results.has(id)) return []
    if (event.type === 'session.tool.called') {
      this.onStage?.(toolStage(part.tool, data.input))
      part.state = { status: 'running', input: data.input, time: { start: event.created } }
    } else if (event.type === 'session.tool.success' || event.type === 'session.tool.failed') {
      part.state = {
        ...part.state,
        status: event.type === 'session.tool.success' ? 'completed' : 'error',
        output: toolOutput(data.content, part.tool),
        metadata: data.metadata,
        error: data.error?.message,
        time: { ...part.state.time, end: event.created }
      }
      this.nativeTools.delete(id)
    } else return []
    return this.render(part)
  }

  restore(entry: HistoryEntry): Part[] {
    if (this.previousMessages.has(entry.info.id)) return []
    if (entry.info.role === 'compaction' && entry.info.tokens) this.messages.set(entry.info.id, entry.info)
    if (entry.info.role !== 'assistant') return []
    this.messages.set(entry.info.id, entry.info)
    return entry.parts.flatMap((record) => {
      const part = record as NativePart
      if (part.type === 'text' || part.type === 'reasoning') this.parts.set(part.id, part)
      return this.render(part)
    })
  }

  private render(part: NativePart): Part[] {
    if (part.ignored || this.ended.has(part.id)) return []
    const metadata = { opencode: { session_id: this.sessionId, message_id: part.messageID } }
    const chunks: Part[] = []
    if (part.type === 'text' || part.type === 'reasoning') {
      const kind = part.type === 'text' ? 'text' : 'reasoning'
      if (!this.opened.has(part.id)) {
        this.opened.add(part.id)
        chunks.push({ type: `${kind}-start`, id: part.id, providerMetadata: metadata } as Part)
      }
      const text = part.text || ''
      const previous = this.emittedText.get(part.id) || ''
      if (text !== previous) {
        chunks.push({
          type: `${kind}-delta`,
          id: part.id,
          text: kind === 'text' ? text : text.slice(previous.length),
          providerMetadata: metadata
        } as Part)
        this.emittedText.set(part.id, text)
        if (kind === 'text' && text.trim()) this.hasVisibleOutput = true
      }
      if (part.time?.end) {
        this.ended.add(part.id)
        chunks.push({
          type: `${kind}-end`,
          id: part.id,
          providerMetadata: { ...metadata, text: { value: text } }
        } as Part)
      }
    } else if (part.type === 'tool') {
      const toolCallId = `${this.zenSessionId}:${part.callID}`
      const state = part.state
      if (!state || state.status === 'pending' || state.status === 'streaming') return []
      const presentedName = toolName(part.tool)
      // Native bash uses "completed" for any exited process, including failed
      // commands. Its numeric exit status, not words in stdout, determines the
      // observation shown in Zen. Other tools own their metadata contracts.
      const commandExit = presentedName === 'bash' ? state.metadata?.exit : undefined
      // An explicit null is the native shell's interrupted/timeout result.
      // Missing metadata on older snapshots is not evidence of a failed exit.
      const exitCode = commandExit === null || Number.isInteger(commandExit) ? commandExit : undefined
      const nestedCalls =
        part.tool === 'execute' && Array.isArray(state.metadata?.toolCalls)
          ? state.metadata.toolCalls.slice(0, 128)
          : []
      const interruptedCalls = nestedCalls.filter((call) => call?.status === 'interrupted').length
      const toolMetadata = {
        ...metadata,
        opencode: {
          ...metadata.opencode,
          nativeToolName: part.tool,
          nativeToolCallId: part.callID,
          ...(interruptedCalls ? { interruptedToolCalls: interruptedCalls } : {}),
          ...(exitCode === undefined ? {} : { toolExitCode: exitCode }),
          ...(Number.isFinite(state.time?.start) ? { toolStartedAt: state.time.start } : {}),
          ...(Number.isFinite(state.time?.end) ? { toolFinishedAt: state.time.end } : {})
        }
      }
      if (!this.calls.has(part.id)) {
        this.calls.add(part.id)
        this.hasVisibleOutput = true
        chunks.push({
          type: 'tool-call',
          toolCallId,
          toolName: presentedName,
          input: state.input,
          providerMetadata: toolMetadata
        })
      }
      if (['completed', 'error'].includes(state.status) && !this.results.has(part.id)) {
        this.results.add(part.id)
        for (const [index, call] of nestedCalls.entries()) {
          if (typeof call?.tool === 'string' && ['completed', 'error'].includes(call.status) && call.input)
            this.observeNested?.(toolCallId, index, call.tool, call.input)
        }
        // OpenCode retains the original MCP content in tool metadata. Preserve
        // it so Zen's file cards/images do not become plain console strings.
        const output = state.metadata?.content ? { content: state.metadata.content } : state.output
        const commandFailed = exitCode !== undefined && exitCode !== 0
        chunks.push(
          state.status === 'error' || commandFailed
            ? {
                type: 'tool-error',
                toolCallId,
                toolName: presentedName,
                input: state.input,
                providerMetadata: toolMetadata,
                error:
                  state.status === 'error'
                    ? state.error
                    : `${exitCode === null ? 'Command was interrupted or timed out before an exit status was available.' : `Command exited with code ${exitCode}.`}${typeof state.output === 'string' && state.output ? `\n${state.output}` : ''}`
              }
            : {
                type: 'tool-result',
                toolCallId,
                toolName: presentedName,
                input: state.input,
                output,
                providerMetadata: { ...toolMetadata, raw: output }
              }
        )
      }
    }
    return chunks
  }

  closeParts(): Part[] {
    const chunks: Part[] = []
    for (const part of this.parts.values()) {
      if (!this.opened.has(part.id) || this.ended.has(part.id)) continue
      this.ended.add(part.id)
      chunks.push({
        type: part.type === 'text' ? 'text-end' : 'reasoning-end',
        id: part.id,
        providerMetadata: { text: { value: part.text || '' } }
      })
    }
    return chunks
  }

  usage(): LanguageModelUsage {
    let input = 0,
      output = 0,
      reasoning = 0,
      read = 0,
      write = 0
    for (const info of this.messages.values()) {
      if (info.tokens) {
        const tokens = info.tokens
        input += tokens.input || 0
        // OpenCode stores visible output separately from reasoning tokens.
        output += (tokens.output || 0) + (tokens.reasoning || 0)
        reasoning += tokens.reasoning || 0
        read += tokens.cache?.read || 0
        write += tokens.cache?.write || 0
      }
    }
    const current = this.sessionTokens
    const baseline = this.initialSessionTokens
    if (current && baseline) {
      // The session total includes usage with no assistant row, for example a
      // background checkpoint. Per-step accounting survives missed live totals.
      input = Math.max(input, current.input - baseline.input)
      output = Math.max(output, current.output + current.reasoning - baseline.output - baseline.reasoning)
      reasoning = Math.max(reasoning, current.reasoning - baseline.reasoning)
      read = Math.max(read, current.cache.read - baseline.cache.read)
      write = Math.max(write, current.cache.write - baseline.cache.write)
    }
    return {
      inputTokens: input + read + write,
      outputTokens: output,
      totalTokens: input + read + write + output,
      inputTokenDetails: { noCacheTokens: input, cacheReadTokens: read, cacheWriteTokens: write },
      outputTokenDetails: { textTokens: Math.max(0, output - reasoning), reasoningTokens: reasoning }
    }
  }
}
