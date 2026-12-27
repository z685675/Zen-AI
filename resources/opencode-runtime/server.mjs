import path from 'node:path'

import { Plugin } from '@opencode/plugin'

const fileTools = new Set(['edit', 'write', 'patch'])
const exploreTools = new Set(['glob', 'grep', 'read'])
const pinnedAssistantTools = [
  'web_search', 'read_webpage', 'read_document', 'literature_search', 'read_paper', 'transcribe_audio',
  'generate_image', 'edit_image',
  'create_file', 'validate_file', 'present_files',
  'preview_html_slides', 'export_html_to_pptx', 'python_execute',
  'remember_preference', 'forget_preference', 'list_preferences',
  'search_skills', 'install_skill'
]
const webGuidance = 'Use mcp__assistant__read_webpage for webpage text or mcp__assistant__read_paper for a PDF. Do not retry native webfetch.'
// The native shell hook supplies parsed command resources, preserving executable casing.
const deleteCommand = /(?:^|[;&|()])\s*(?:(?:cmd(?:\.exe)?\s+\/[ck]|(?:powershell|pwsh)(?:\.exe)?\s+-(?:command|c))\s+)?["']?(?:(?:[^"'\s]*[\\/])|(?:[^"']*[\\/](?=[a-z.-]+(?:\.exe)?["'])))?(?:rm|rmdir|del|erase|rd|remove-item|ri)(?:\.exe)?(?=$|[\s"';&|()])/i
const maxWebBytes = 16 * 1024

function attachmentLabel(mime, filename) {
  return '[Attached ' + (mime ?? 'file') + (filename ? ': ' + filename : '') + ']'
}

function summarizeToolContent(item) {
  if (item.type === 'file') return { type: 'text', text: attachmentLabel(item.mime, item.name) }
  return item
}

function summarizePart(part) {
  if (part.type === 'media')
    return { type: 'text', text: attachmentLabel(part.media.mediaType, part.filename) }
  if (part.type !== 'tool-result') return part
  const result = part.result
  if (result.type === 'content')
    return { ...part, result: { ...result, value: result.value.map(summarizeToolContent) } }
  if (result.type === 'error' && Array.isArray(result.value?.content))
    return { ...part, result: { ...result, value: { ...result.value, content: result.value.content.map(summarizeToolContent) } } }
  return part
}

function fileTargets(tool, input, directory) {
  if (tool === 'patch') {
    if (typeof input?.patchText !== 'string') return []
    return [...new Set(Array.from(
      input.patchText.matchAll(/^\*\*\* (?:Add File:|Update File:|Delete File:|Move to:) (.+)$/gm),
      ([, file]) => path.resolve(directory, file.trim())
    ))]
  }
  return typeof input?.path === 'string' ? [path.resolve(directory, input.path)] : []
}

function boundedWebText(text) {
  if (/^\s*%PDF-\d/.test(text)) return { text: webGuidance, status: 'pdf_requires_parser' }
  if (Buffer.byteLength(text) <= maxWebBytes) return
  let bytes = 0
  const marker = '\n[Partial webpage. ' + webGuidance + ']'
  const available = maxWebBytes - Buffer.byteLength(marker)
  let end = 0
  for (const char of text) {
    bytes += Buffer.byteLength(char)
    if (bytes > available) break
    end += char.length
  }
  return { text: text.slice(0, end) + marker, status: 'partial' }
}

async function fileChange(bridge, action, callId, files) {
  if (!bridge?.url || !bridge.token) throw new Error('Zen file change bridge unavailable')
  const { url, token } = bridge
  const auth = 'Bearer ' + token
  const response = await fetch(url, {
    method: 'POST',
    redirect: 'error',
    headers: { Authorization: auth, 'Content-Type': 'application/json', 'X-Zen-File-Change-Token': token },
    body: JSON.stringify({ action, callId, files }),
    signal: AbortSignal.timeout(action === 'begin' ? 100_000 : 5000)
  })
  if (!response.ok) throw new Error('File change could not be authorized. Preserve the original and use a new file.')
}

export default Plugin.define({
  id: 'zen.completion-guard',
  async setup(ctx) {
    // Replace the merged invocation environment before native spawn (including private PATH tools).
    await ctx.shell.hook('create.before', (invocation) => {
      const allowed = /^(PATH|PATHEXT|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|HOME|HOMEDRIVE|HOMEPATH|USERPROFILE|APPDATA|LOCALAPPDATA|LANG|LC_ALL|LC_CTYPE|TEMP|TMP|TMPDIR|SHELL|USER|LOGNAME|TZ|TERM|CI|NO_COLOR|GIT_TERMINAL_PROMPT|GIT_EDITOR|GIT_PAGER|PAGER|PYTHONUTF8|PYTHONIOENCODING|DEBIAN_FRONTEND|GCM_INTERACTIVE|EDITOR|VISUAL|GIT_SEQUENCE_EDITOR|PIP_NO_INPUT|YARN_ENABLE_IMMUTABLE_INSTALLS|npm_config_yes)$/i
      invocation.env = Object.fromEntries(Object.entries(invocation.env).filter(([key]) => allowed.test(key)))
    })
    const { mode, subagentConcurrency, subagentTurnLimit, fileBridge } = ctx.options
    const turns = new Map()
    const subagentCalls = new Map()
    const pendingFiles = new Map()
    const lock = new Set()
    const eventController = new AbortController()

    if (mode === 'build') {
      await ctx.tool.transform((editor) => {
        for (const name of pinnedAssistantTools) {
          // update ignores missing tools, including image tools unavailable to this account.
          editor.update('mcp__assistant__' + name, (tool) => {
            tool.options = { ...tool.options, codemode: { ...tool.options?.codemode, pinned: true } }
          })
        }
      })
    }

    const followJobs = async () => {
      for await (const event of ctx.event.subscribe({
        types: ['experimental.job.updated'], signal: eventController.signal
      })) {
        const info = event.data.info
        if (info.kind !== 'subagent') continue
        const turn = turns.get(info.sessionID)
        if (!turn) continue
        if (info.status === 'running') {
          turn.finished.delete(info.childSessionID)
        } else if (!turn.children.delete(info.childSessionID) && turn.pending) {
          turn.finished.add(info.childSessionID)
        }
      }
    }
    // Keep pending admissions reserved if the event feed closes unexpectedly.
    void followJobs().catch(() => undefined)

    await ctx.session.hook('prompt', ({ sessionID, metadata }) => {
      const turn = turns.get(sessionID)
      if (turn && metadata?.zenSteered !== true) turn.count = 0
    })

    // Keep compaction text-only across providers. The native checkpoint, kept tail and
    // original attachment rows are still managed by OpenCode.
    await ctx.session.hook('compaction', (event) => {
      event.messages = event.messages.map((message) => ({
        ...message,
        content: message.content.map(summarizePart)
      }))
    })

    await ctx.session.hook('context', (event) => {
      if (event.agent !== 'explore') return
      for (const tool of Object.keys(event.tools)) {
        if (!exploreTools.has(tool)) delete event.tools[tool]
      }
    })
    await ctx.permission.hook('evaluate', (event) => {
      if (event.action === 'shell' && event.resources.some((value) => /^opencode api\b/i.test(value))) {
        event.effect = 'deny'
      }
      if (event.action === 'shell' && event.effect === 'allow' && event.resources.some((value) => deleteCommand.test(value))) {
        event.effect = 'ask'
        event.message = 'File deletion requires confirmation.'
      }
      if (event.action === 'webfetch') {
        event.effect = 'deny'
        event.message = webGuidance
      }
      if (event.agent === 'explore' && !exploreTools.has(event.action)) {
        event.effect = 'deny'
        event.message = 'Explore can only use glob, grep and read in its workspace.'
      }
      if (mode !== 'build' && (event.action === 'execute' || event.action === 'subagent')) event.effect = 'deny'
    })

    await ctx.tool.hook('execute.before', async (event) => {
      const call = `${event.sessionID}:${event.id}`
      if (event.agent === 'explore' && !exploreTools.has(event.tool))
        throw new Error('Explore can only use glob, grep and read in its workspace.')
      if (event.tool === 'subagent') {
        if (mode !== 'build' || event.agent !== 'build') throw new Error('Subagents require Build mode')
        if (event.input?.sessionID) {
          const child = await ctx.session.get({ sessionID: event.input.sessionID })
          if (child.parentID !== event.sessionID) throw new Error('This child task belongs to another conversation.')
        }
        let turn = turns.get(event.sessionID)
        if (!turn) {
          turn = { count: 0, pending: 0, children: new Set(), finished: new Set() }
          turns.set(event.sessionID, turn)
        }
        if (turn.count >= subagentTurnLimit || turn.pending + turn.children.size >= subagentConcurrency)
          throw new Error('Subagent limit reached. Continue with existing results or wait for a background task to finish.')
        turn.count++
        turn.pending++
        subagentCalls.set(call, turn)
      }
      if (!fileTools.has(event.tool) || !event.info) return
      if (mode !== 'build') throw new Error('Native file modifications require Build mode')
      const files = fileTargets(event.tool, event.input, ctx.location.directory)
      if (files.length > 32) throw new Error('Split file changes into batches of at most 32 files')
      if (files.length === 0) return
      if (files.some((file) => lock.has(file))) throw new Error('Another tool is already modifying one of these files')
      for (const file of files) lock.add(file)
      try {
        await fileChange(fileBridge, 'begin', call, files)
        pendingFiles.set(call, files)
      } catch (error) {
        for (const file of files) lock.delete(file)
        throw error
      }
    })

    await ctx.tool.hook('execute.after', async (event) => {
      const call = `${event.sessionID}:${event.id}`
      const turn = subagentCalls.get(call)
      if (turn) {
        subagentCalls.delete(call)
        turn.pending--
        const child = event.status === 'completed' && event.result.metadata?.sessionID
        if (typeof child === 'string' && !turn.finished.delete(child)) turn.children.add(child)
        if (turn.pending === 0) turn.finished.clear()
      }
      const files = pendingFiles.get(call)
      if (files) {
        pendingFiles.delete(call)
        try {
          await fileChange(fileBridge, 'finish', call)
        } catch {
          // The host also discards unfinished snapshots when the turn ends.
        } finally {
          for (const file of files) lock.delete(file)
        }
      }
      if (event.tool !== 'webfetch') return
      if (event.status === 'error') {
        if (event.error.error?.message?.includes('application/pdf')) event.error = new event.error.constructor({ message: webGuidance })
        return
      }
      const original = event.result.content
      const text = event.result.output?.output ??
        (typeof original === 'string' ? original : original?.map((part) => part.text ?? '').join('\n'))
      const bounded = typeof text === 'string' && boundedWebText(text)
      if (bounded) event.result = { ...event.result, content: bounded.text, output: undefined,
        metadata: { zenContentStatus: bounded.status } }
    })

    return () => eventController.abort()
  }
})
