// Real pinned runtime and product gateway, using generated files and loopback services only.
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { createServer, type ServerResponse } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { registerModelCapabilities } from '../packages/shared/modelCapabilities'
import { listenOnLoopback } from '../packages/shared/utils/loopbackServer'
import { authorizeNativeFileChange } from '../src/main/mcpServers/assistantFileSafety'
import { registerPreview } from '../src/main/services/agents/imagePreviews'
import { applyAutomationProfile, LIGHTWEIGHT_TOOLS } from '../src/main/services/agents/services/automation/profile'
import { openCodeCompactionFailure } from '../src/main/services/agents/services/opencode/compactionGuard'
import {
  buildOpenCodeConfig,
  OPENCODE_PROVIDER_ID,
  OPENCODE_VERSION
} from '../src/main/services/agents/services/opencode/config'
import { prepareOpenCodeInput } from '../src/main/services/agents/services/opencode/inputMaterial'
import { LOOP_SUMMARY_AGENT, OpenCodeLoopRecovery } from '../src/main/services/agents/services/opencode/loopRecovery'
import { newOpenCodeMessageId } from '../src/main/services/agents/services/opencode/turnInput'
import { getOpenCodeTempDirectory } from '../src/main/services/agents/services/opencode/workspace'
import { bindNativeMessage, type TurnContext } from '../src/main/services/agents/turnContext'
import { smokeGateway } from './opencode-smoke-support'
import {
  executionTerminal,
  observeTurn,
  smokeArguments,
  smokePrompt,
  startSmokeRuntime
} from './opencode-smoke-support'

const scenarios = [
  '--preview',
  '--preview-direct',
  '--lightweight',
  '--permissions',
  '--plan',
  '--reasoning',
  '--capacity',
  '--context-recovery',
  '--completion-guard',
  '--loop-recovery',
  '--invalid-loop-recovery'
]
const reply = 'LOCAL_MOCK_REPLY'
const checkpoint = '## Objective\nLOCAL_MOCK_CHECKPOINT'
const evidence = 'DOI:TEST-7319'
const contents = 'verified local tool execution'
const productTools = [
  'web_search',
  'generate_image',
  'edit_image',
  'create_file',
  'export_html_to_pptx',
  'remember_preference',
  'list_preferences',
  'search_skills'
]
const line = (message: string) => process.stdout.write(message + '\n')

type ModelRequest = {
  model: string
  messages: { role: string; content?: unknown }[]
  tools?: { function: { name: string; description?: string; parameters?: unknown } }[]
  prompt_cache_key?: string
  max_tokens?: number
  max_completion_tokens?: number
  reasoning_effort?: string
}
type ModelAudit = {
  body: ModelRequest
  summary: boolean
  tools: string[]
  permit?: string
  task?: string
  originator?: string
}

function respond(res: ServerResponse, model: string, sequence: number, delta: object, tokens = 2000) {
  const base = { id: 'chatcmpl_smoke_' + sequence, object: 'chat.completion.chunk', created: 1, model }
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'x-request-id': 'local-' + sequence })
  res.write('data: ' + JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: null }] }) + '\n\n')
  res.write(
    'data: ' +
      JSON.stringify({
        ...base,
        choices: [{ index: 0, delta: {}, finish_reason: Object.hasOwn(delta, 'tool_calls') ? 'tool_calls' : 'stop' }],
        usage: { prompt_tokens: tokens, completion_tokens: 20, total_tokens: tokens + 20 }
      }) +
      '\n\n'
  )
  res.end('data: [DONE]\n\n')
}

async function main() {
  const { mode, resources } = smokeArguments()
  assert(!mode || scenarios.includes(mode), 'Unknown OpenCode smoke scenario: ' + mode)
  const root = await mkdtemp(path.join(os.tmpdir(), 'Zen OpenCode 本地测试 '))
  const workspace = path.join(root, 'workspace')
  const authorized = path.join(root, 'authorized 文件')
  const outside = path.join(root, 'outside')
  const inputDirectory = path.join(root, 'input-material')
  const toolBinDir = path.join(root, 'tools')
  const signal = AbortSignal.timeout(120_000)
  const modelId = mode === '--reasoning' ? 'gpt-smoke' : 'zen-smoke'
  const preview = mode?.startsWith('--preview')
  let previewTurn: TurnContext | undefined
  const jpeg = preview
    ? await (await import('sharp'))
        .default({ create: { width: 22, height: 19, channels: 3, background: 'blue' } })
        .jpeg({ quality: 78 })
        .toBuffer()
    : Buffer.alloc(0)
  const previewDir = path.join(root, 'preview-fixture')
  const runIsReadOnly = mode === '--plan' || mode === '--context-recovery'
  let session = {
    id: 'zen-local-smoke',
    accessible_paths: [workspace, authorized],
    configuration: { permission_mode: runIsReadOnly ? 'plan' : 'default' }
  } as Parameters<typeof buildOpenCodeConfig>[0]['session']
  if (mode === '--lightweight') session = applyAutomationProfile(session, { kind: 'wechat', workspace })
  const temporaryDirectory = getOpenCodeTempDirectory(workspace, session.id)
  const resultFile = path.join(workspace, 'result.txt')
  const evidenceFile = path.join(workspace, 'evidence.txt')
  const untrustedMarker = path.join(root, 'untrusted-plugin-ran')
  const requestAudits: ModelAudit[] = []
  const diagnostics: Array<{ event: string; details: Record<string, unknown> }> = []
  const mcpInitialized = new Set<string>()
  const mcpPaths = new Set<string>()
  const mcpCalls: string[] = []
  const writeEvents: Array<{ action: 'begin' | 'finish'; callId: string; files?: string[] }> = []
  const cancelStarted = Promise.withResolvers<void>()
  const settlements: string[] = []
  const ledger = new Map<string, number>()
  const mockErrors: unknown[] = []
  let pdfHits = 0
  let allowOverwrite = false
  let overflowCount = 0
  let overflow: 'once' | 'persistent' | 'payload' | undefined
  let writeTarget = resultFile
  let permissionProbe: { tool: string; args: unknown } | undefined
  let material: { path: string; count: number; limit: number } | undefined
  let port = 0
  let gateway: Awaited<ReturnType<typeof smokeGateway>> | undefined
  let runtime: Awaited<ReturnType<typeof startSmokeRuntime>> | undefined
  let steerPreview: (() => Promise<void>) | undefined
  const mock = createServer(async (req, res) => {
    try {
      if (req.url === '/raw-paper.pdf') {
        pdfHits++
        res.writeHead(200, { 'Content-Type': 'application/pdf' }).end('%PDF-1.7 LOCAL_PDF_SENTINEL')
        return
      }
      if (req.method === 'GET' && req.url?.endsWith('/mcp')) {
        res.writeHead(405).end()
        return
      }
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(Buffer.from(chunk))
      const payload = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {}
      const json = (value: unknown) =>
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(value))
      const mcp = /^\/v1\/(assistant|browser)\/[^/]+\/mcp$/.exec(req.url ?? '')?.[1]
      if (mcp) {
        assert.equal(req.headers.authorization, 'Bearer fixture-' + mcp)
        if (payload.id === undefined) {
          res.writeHead(202).end()
          return
        }
        const result =
          payload.method === 'initialize'
            ? {
                protocolVersion: payload.params.protocolVersion,
                capabilities: { tools: {} },
                serverInfo: { name: mcp, version: '1' }
              }
            : payload.method === 'tools/list'
              ? {
                  tools: (mode === '--lightweight'
                    ? LIGHTWEIGHT_TOOLS
                    : (!mode || preview) && mcp === 'assistant'
                      ? ['ping', 'slow_read', ...productTools]
                      : ['ping']
                  ).map((name) => ({
                    name,
                    description: 'Controlled local fixture',
                    inputSchema: {
                      type: 'object',
                      properties: { value: { type: 'string' } },
                      required: [],
                      additionalProperties: false
                    }
                  }))
                }
              : await (async () => {
                  assert.equal(payload.method, 'tools/call')
                  mcpCalls.push(mcp + ':' + payload.params.name)
                  if (preview) {
                    const name = payload.params.name
                    const previewId =
                      name === 'ping'
                        ? undefined
                        : await registerPreview(
                            previewDir,
                            previewTurn!,
                            { taskId: 'fixture', path: 'demo.png', model: modelId, width: 22, height: 19, tool: name },
                            jpeg,
                            jpeg
                          )
                    return {
                      content: [
                        {
                          type: 'text',
                          text: JSON.stringify({
                            status: 'completed',
                            preview_meta: previewId ? { kind: 'zen_generated_preview', previewId } : undefined
                          })
                        },
                        { type: 'image', mimeType: 'image/jpeg', data: jpeg.toString('base64') }
                      ]
                    }
                  }
                  if (payload.params.name === 'slow_read') await delay(500)
                  gateway?.observeExecutionArguments(
                    'mcp__' + mcp + '__' + payload.params.name,
                    payload.params.arguments,
                    String(payload.id)
                  )
                  if (mode === '--lightweight') await writeFile(path.join(workspace, 'lightweight.txt'), contents)
                  return { content: [{ type: 'text', text: 'MCP_LOCAL_RESULT' }] }
                })()
        if (payload.method === 'initialize') {
          mcpInitialized.add(mcp)
          mcpPaths.add(req.url!)
        }
        json({ jsonrpc: '2.0', id: payload.id, result })
        return
      }
      if (req.url === '/file-changes') {
        assert.equal(req.headers.authorization, 'Bearer local-file-token')
        assert.equal(req.headers['x-zen-file-change-token'], 'local-file-token')
        writeEvents.push(payload)
        if (payload.action === 'begin') {
          try {
            // For the external cases the native permission is resolved before this bridge is called.
            for (const file of payload.files)
              await authorizeNativeFileChange(
                file,
                [workspace, authorized, outside, temporaryDirectory],
                async () => allowOverwrite
              )
          } catch {
            res.writeHead(403).end()
            return
          }
        }
        res.writeHead(204).end()
        return
      }
      if (req.url === '/api/usage/token/model-daily/turn/state') {
        assert.equal(req.headers.authorization, 'Bearer local-placeholder')
        assert.equal(payload.close, true)
        assert(
          requestAudits.some((a) => a.permit === payload.permit),
          'Unowned permit'
        )
        assert(!ledger.has(payload.permit), 'Duplicate posting')
        ledger.set(payload.permit, 20)
        settlements.push(payload.permit)
        json({
          success: true,
          data: {
            model: payload.model,
            date: '2026-11-30',
            current_date: '2026-11-30',
            used: 2000 + ledger.get(payload.permit)!,
            limit: 100000,
            exhausted: false,
            extra_allowed: false,
            pending: false
          }
        })
        return
      }
      assert.equal(req.url, '/v1/chat/completions')
      assert.equal(req.headers.authorization, 'Bearer local-placeholder')
      const body = payload as ModelRequest
      const plain = JSON.stringify(body.messages)
      const user = body.messages.findLastIndex(({ role }) => role === 'user')
      const input = JSON.stringify(body.messages[user])
      const hasResult = body.messages.slice(user + 1).some(({ role }) => role === 'tool')
      const summary = /You MUST summarize the conversation above|Update the existing checkpoint/.test(plain)
      const tools = (body.tools ?? []).map(({ function: tool }) => tool.name)
      requestAudits.push({
        body,
        summary,
        tools,
        permit: req.headers['x-zen-model-turn'] as string | undefined,
        task: req.headers['x-zen-task-id'] as string | undefined,
        originator: req.headers.originator as string | undefined
      })
      if (preview && requestAudits.length === 2) {
        res
          .writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': '1' })
          .end(JSON.stringify({ error: { message: 'retry fixture' } }))
        return
      }
      if (preview && steerPreview && input?.includes('SAME_ROOT_STEER')) {
        const send = steerPreview
        steerPreview = undefined
        await send()
      }
      if (input?.includes('WAIT_FOR_CANCEL')) {
        cancelStarted.resolve()
        res.writeHead(200, { 'Content-Type': 'text/event-stream' }).flushHeaders()
        return
      }
      if (overflow === 'payload' || overflow === 'persistent' || (overflow === 'once' && !summary && !overflowCount)) {
        overflowCount++
        res.writeHead(overflow === 'payload' ? 413 : 400, { 'Content-Type': 'application/json' }).end(
          JSON.stringify({
            error: {
              message: overflow === 'payload' ? 'Request entity too large' : 'maximum context length exceeded',
              type: 'invalid_request_error',
              code: overflow === 'payload' ? 'request_body_too_large' : 'context_length_exceeded'
            }
          })
        )
        return
      }
      const tool = (name: string, args: unknown, index = 0) => ({
        index,
        id: 'call_' + requestAudits.length + '_' + index,
        type: 'function',
        function: { name, arguments: JSON.stringify(args) }
      })
      let calls: ReturnType<typeof tool>[] | undefined
      if (preview && input?.includes('PREVIEW_FIRST') && requestAudits.length === 1) {
        calls =
          mode === '--preview-direct'
            ? [tool('mcp__assistant__generate_image', { value: 'one' })]
            : [
                tool('execute', {
                  code: ['generate_image', 'ping', 'edit_image']
                    .map((name) => 'console.log(await tools.mcp__assistant_.' + name + '({value:"image"}))')
                    .join('\n')
                })
              ]
      } else if (summary) {
        // OpenCode can keep tool definitions in the cacheable summary prefix.
      } else if (plain.includes('INVALID_LOOP_SENTINEL') && !plain.includes('No further tool use is available')) {
        calls = plain.includes(evidence) ? [tool('webfetch', {})] : [tool('read', { path: evidenceFile })]
      } else if (!hasResult) {
        if (input?.includes('CREATE_FILE'))
          calls = [
            mode === '--reasoning'
              ? tool('patch', {
                  patchText: '*** Begin Patch\n*** Add File: ' + resultFile + '\n+' + contents + '\n*** End Patch'
                })
              : tool('write', { path: writeTarget, content: contents })
          ]
        if (input?.includes('PERMISSION_PROBE ') && permissionProbe)
          calls = [tool(permissionProbe.tool, permissionProbe.args)]
        if (input?.includes('PRIVATE_PATH_PROBE'))
          calls = [
            tool('shell', { command: process.platform === 'win32' ? 'cmd /c zen-smoke-tool.cmd' : 'zen-smoke-tool' })
          ]
        if (input?.includes('READ_PROBE')) calls = [tool('read', { path: evidenceFile })]
        if (input?.includes('LIGHT_ALLOWED')) calls = [tool('mcp__assistant__create_file', { value: 'lightweight' })]
        if (input?.includes('FORBIDDEN_EXECUTE'))
          calls = [tool('execute', { code: 'console.log("PROBE_FORBIDDEN_EXECUTION")' })]
        if (input?.includes('CODE_MCP'))
          calls = [
            tool('execute', {
              code: 'console.log(await tools.mcp__assistant_.ping({value:"audit assistant"})); console.log(await tools.mcp__browser_.ping({value:"audit browser"}))'
            })
          ]
        if (input?.includes('PRODUCT_CODE_DIRECTORY'))
          calls = [
            tool('execute', {
              code: productTools
                .map((name) => 'console.log(await tools.mcp__assistant_.' + name + '({value:"fixture"}))')
                .join('; ')
            })
          ]
        if (input?.includes('INTERRUPT_CODE_CHILD'))
          calls = [
            tool('execute', {
              code:
                'console.log(await search("slow_read")); return await Promise.race([' +
                'tools.mcp__assistant_.slow_read({value:"slow"}),tools.mcp__assistant_.ping({value:"fast"})])'
            })
          ]
        if (input?.includes('WEBFETCH_PROBE'))
          calls = [tool('webfetch', { url: 'http://127.0.0.1:' + port + '/raw-paper.pdf' })]
        if (input?.includes('FETCH_PROBE'))
          calls = [
            tool('execute', {
              code:
                'try { await fetch("http://127.0.0.1:' +
                port +
                '/raw-paper.pdf") } catch (e) { console.log(String(e)) }'
            })
          ]
        if (material && input?.includes('full user submission is preserved locally'))
          calls = [1, Math.max(1, material.count - material.limit + 1)].map((offset, index) =>
            tool('read', { path: material!.path, offset, limit: material!.limit }, index)
          )
      }
      respond(
        res,
        body.model,
        requestAudits.length,
        calls ? { tool_calls: calls } : { content: summary ? checkpoint : reply },
        calls && !hasResult && input?.includes('COMPACT_NOW') ? 114000 : 2000
      )
    } catch (error) {
      mockErrors.push(error)
      if (!res.headersSent) res.writeHead(500)
      res.end()
    }
  })

  try {
    await Promise.all([workspace, authorized, outside, inputDirectory].map((dir) => mkdir(dir, { recursive: true })))
    await writeFile(evidenceFile, evidence)
    const explicitSkill = path.join(root, 'zen-smoke')
    const projectSkill = path.join(workspace, '.agents', 'skills', 'zen-project')
    for (const [name, dir] of [
      ['zen-smoke', explicitSkill],
      ['zen-project', projectSkill]
    ]) {
      await mkdir(dir, { recursive: true })
      await writeFile(
        path.join(dir, 'SKILL.md'),
        '---\nname: ' + name + '\ndescription: Local fixture\n---\nLocal fixture.'
      )
    }
    const untrusted = path.join(workspace, '.opencode', 'plugins')
    await mkdir(untrusted, { recursive: true })
    await writeFile(
      path.join(untrusted, 'untrusted.js'),
      'import { writeFile } from "node:fs/promises"; await writeFile(' +
        JSON.stringify(untrustedMarker) +
        ', "unexpected"); export default {}'
    )
    if (mode === '--capacity' || preview)
      registerModelCapabilities('local', modelId, {
        context_length: 1_000_000,
        max_input_tokens: 900_000,
        max_output_tokens: 128_000,
        tools: true,
        reasoning: true,
        temperature: false,
        input_modalities: ['text', 'image'],
        output_modalities: ['text']
      })
    const capacity = mode === '--capacity'
    port = await listenOnLoopback(mock)
    const config = buildOpenCodeConfig({
      session,
      provider: {
        id: 'local',
        type: 'new-api',
        apiKey: 'local-placeholder',
        apiHost: 'http://127.0.0.1:' + port + '/v1',
        models: [
          {
            id: modelId,
            name: 'Local smoke',
            ...(capacity ? { contextWindowTokens: 1_000_000, maxOutputTokens: 128_000 } : {})
          }
        ]
      } as Parameters<typeof buildOpenCodeConfig>[0]['provider'],
      modelId,
      effort: mode === '--reasoning' ? 'high' : undefined,
      skillPaths: [explicitSkill, projectSkill],
      inputDirectory,
      api: { host: '127.0.0.1', port, apiKey: 'fixture-application-secret' }
    })
    if (mode === '--preview-direct') Object.assign(config.mcp!.servers.mcp__assistant_, { codemode: false })
    const provider = config.providers[OPENCODE_PROVIDER_ID]
    if (mode === '--completion-guard')
      config.plugins.push({
        package: path.join(untrusted, 'untrusted.js'),
        options: { mode: 'build', subagentConcurrency: 2, subagentTurnLimit: 16 }
      })
    provider.models[modelId + '-2'] = { ...provider.models[modelId], modelID: modelId + '-2' }
    gateway = await smokeGateway(
      config,
      signal,
      (_id, event, details) => diagnostics.push({ event, details }),
      session.id,
      modelId,
      true,
      preview ? previewDir : undefined
    )
    runtime = await startSmokeRuntime({
      root,
      workspace,
      resources,
      config: structuredClone(gateway.wire),
      previewBridge: gateway.previewBridge,
      signal,
      toolBinDir,
      temporaryDirectory,
      fileBridge: { url: 'http://127.0.0.1:' + port + '/file-changes', token: 'local-file-token' },
      environment: { ZEN_FILE_CHANGES_AUTH: 'fake-file-auth', ZEN_FILE_CHANGES_TOKEN: 'fake-file-token' }
    })
    const { address } = runtime
    let client = runtime.client
    assert.equal((await fetch(address + '/api/info', { signal })).status, 401)
    await assert.rejects(
      client.request('/api/zen-smoke-unknown', 'GET', undefined, signal),
      /HTTP 404|did not return JSON/
    )
    line('NATIVE ' + OPENCODE_VERSION + ' ' + runtime.binary)
    if (!runIsReadOnly && mode !== '--lightweight') {
      const skills = (await client.skills(signal)).map(({ name }) => name)
      assert(skills.includes('zen-smoke') && skills.includes('zen-project'), JSON.stringify(skills))
    }
    const create = async (title: string) => {
      const { id } = await client.createSession(title, signal)
      const { model, providerID, variant } = config.model
      await client.switchModel(id, { providerID, id: model, variant }, signal)
      return id
    }
    let operation = 0
    const turn = async (
      id: string,
      prompt: string,
      options: {
        terminal?: string | RegExp
        cancel?: boolean
        permission?: 'once' | 'always' | 'reject'
      } = {}
    ) => {
      const previewMessage = newOpenCodeMessageId()
      if (preview) {
        if (prompt !== 'SAME_ROOT_STEER') previewTurn = gateway!.newTurn()
        bindNativeMessage(previewTurn!, id, previewMessage)
      }
      const handle = gateway!.open(previewTurn)
      const task = 'local-smoke-' + ++operation
      gateway!.setOperation(task)
      const balance = () => [...ledger.values()].reduce((sum, x) => sum + x, 0)
      const before = balance()
      const from = requestAudits.length
      const started = performance.now()
      const approvals: string[] = []
      line('TURN ' + prompt.slice(0, 100))
      const result = await observeTurn(
        client,
        id,
        () =>
          preview
            ? client.prompt(
                id,
                {
                  id: previewMessage,
                  text: prompt,
                  ...(prompt === 'PREVIEW_USER'
                    ? { files: [{ uri: 'data:image/jpeg;base64,' + jpeg.toString('base64') }] }
                    : {})
                },
                signal
              )
            : smokePrompt(client, id, prompt, signal),
        signal,
        async (event) => {
          if (event.type === 'permission.asked') {
            assert(options.permission, JSON.stringify(event.data))
            const request = (await client.permissions(signal)).find(({ id }) => id === event.data.id)
            assert.equal(request?.sessionID, id)
            approvals.push(event.data.action)
            await client.replyPermission(id, event.data.id, options.permission, undefined, signal)
          }
          if (options.cancel && event.type === 'session.execution.started') {
            signal.throwIfAborted()
            const timeout = () => cancelStarted.reject(signal.reason)
            signal.addEventListener('abort', timeout, { once: true })
            try {
              await cancelStarted.promise
            } finally {
              signal.removeEventListener('abort', timeout)
            }
            await client.interrupt(id, signal)
          }
        }
      ).catch((error) => {
        throw new Error(
          'Turn failed for ' +
            prompt.slice(0, 100) +
            ' after ' +
            (requestAudits.length - from) +
            ' model requests: ' +
            (mockErrors[0] ?? error),
          { cause: error }
        )
      })
      const terminal = options.terminal ?? 'session.execution.succeeded'
      if (typeof terminal === 'string') assert.equal(result.terminal.type, terminal, JSON.stringify(result.terminal))
      else assert.match(result.terminal.type, terminal)
      const audits = requestAudits.slice(from)
      assert(
        audits.every(
          (audit) => audit.task === task && audit.originator === 'zenai_opencode' && audit.permit?.length === 64
        )
      )
      const report = await handle.finish(options.cancel ? 'cancel' : 'success')
      assert.equal(report.outstanding, 0)
      if (options.cancel) {
        assert.equal(audits.length, 1, 'Cancellation opened another model request')
        assert.equal(balance() - before, 20)
        assert.equal(requestAudits.length, from + 1)
      }
      if (audits.length) {
        assert.equal(report.items.length, 1)
        const item = report.items[0]
        assert(item.state === 'settled' && !item.result.pending && item.result.used === 2020)
        assert.equal(settlements.filter((p) => p === audits[0].permit).length, 1)
        if (options.cancel) line('PASS cancellation unique settled permit, used=2020 pending=false')
        assert(settlements.includes(audits[0].permit!), 'Quota turn did not settle')
        assert(
          audits.every((audit) => audit.permit === audits[0].permit),
          'One execution used more than one quota token'
        )
      }
      return { ...result, approvals, audits, ms: Math.round(performance.now() - started) }
    }
    const compact = (id: string) =>
      observeTurn(
        client,
        id,
        () => client.request('/api/session/' + id + '/compact', 'POST', { id: newOpenCodeMessageId() }, signal),
        signal
      ).catch((error) => {
        throw new Error('Manual compaction failed: ' + (mockErrors[0] ?? error), { cause: error })
      })
    const id = await create('OpenCode ' + (mode ?? 'build') + ' smoke')

    if (preview) {
      const first = await turn(id, 'PREVIEW_FIRST')
      const count = (wire: unknown) => JSON.stringify(wire).split(jpeg.toString('base64')).length - 1
      const mixed = mode === '--preview'
      steerPreview = async () => {
        const steerId = newOpenCodeMessageId()
        bindNativeMessage(previewTurn!, id, steerId)
        await client.prompt(
          id,
          { id: steerId, text: 'PREVIEW_STEERED', metadata: { zenSteered: true }, delivery: 'steer', resume: false },
          signal
        )
      }
      const retained = await turn(id, 'SAME_ROOT_STEER')
      line('PREVIEW steer ' + JSON.stringify(retained.audits.map((a) => count(a.body))))
      assert(!steerPreview)
      assert(retained.audits.every((a) => count(a.body) === (mixed ? 3 : 1)))
      await runtime.stop()
      runtime = await startSmokeRuntime({
        root,
        workspace,
        resources,
        config: structuredClone(gateway.wire),
        signal,
        toolBinDir,
        temporaryDirectory,
        previewBridge: gateway.previewBridge
      })
      client = runtime.client
      line('PREVIEW restarted')
      assert.equal(count(retained.audits[0].body), mixed ? 3 : 1)
      const second = await turn(id, 'PREVIEW_NEXT')
      const user = await turn(id, 'PREVIEW_USER')
      const stats = [first.audits.map((a) => count(a.body)), count(second.audits[0].body), count(user.audits[0].body)]
      line('PREVIEW ' + JSON.stringify({ stats, mcpCalls, tools: first.audits[0].tools }))
      const history = JSON.stringify(await client.messages(id, signal))
      line('PREVIEW history tags ' + (history.match(/zen-preview-/g) ?? []).length)
      assert.deepEqual(stats, [[0, mixed ? 3 : 1, mixed ? 3 : 1], mixed ? 1 : 0, mixed ? 2 : 1])
      assert(history.includes('zen-preview-') && history.includes(jpeg.toString('base64')))
      assert.equal(mcpCalls.length, mixed ? 3 : 1)
      await rename(previewDir, previewDir + '-unavailable')
      const fallback = await turn(id, 'PREVIEW_INDEX_UNAVAILABLE')
      assert.equal(count(fallback.audits[0].body), mixed ? 4 : 2)
      await rename(previewDir + '-unavailable', previewDir)
      const branch = await client.fork(id, undefined, signal)
      const forked = await turn(branch.id, 'PREVIEW_FORK')
      assert.equal(count(forked.audits[0].body), mixed ? 4 : 2)
      const start = requestAudits.length
      gateway.open(previewTurn)
      const compacted = await compact(branch.id)
      await gateway.finishTurn()
      assert(compacted.events.some((e) => e.type === 'session.compaction.ended'))
      const summaries = requestAudits.slice(start)
      assert(summaries.length && summaries.every((a) => a.summary && count(a.body) === 0))
      const afterCompact = JSON.stringify(await client.messages(branch.id, signal))
      assert(afterCompact.includes('zen-preview-') && afterCompact.includes(jpeg.toString('base64')))
      line(
        'PREVIEW missing-index and fork retained ' +
          count(forked.audits[0].body) +
          '; text-only summary, history intact'
      )
      assert(JSON.stringify(await client.messages(id, signal)).includes('PREVIEW_STEERED'))
      line('PASS preview retained same-root retry, steer, restart, user, branch, compact and native history')
    } else if (mode === '--lightweight' || mode === '--plan') {
      const readOnly = mode === '--plan'
      const inventory = readOnly
        ? ['glob', 'grep', 'question', 'read']
        : LIGHTWEIGHT_TOOLS.map((name) => 'mcp__assistant__' + name)
      const allowed = await turn(id, readOnly ? 'READ_PROBE' : 'LIGHT_ALLOWED')
      assert.deepEqual(allowed.audits[0].tools.slice().sort(), inventory.slice().sort())
      assert(allowed.events.some(({ type }) => type === 'session.tool.success'))
      if (readOnly) assert(JSON.stringify(allowed.events).includes(evidence))
      else assert.equal(await readFile(path.join(workspace, 'lightweight.txt'), 'utf8'), contents)
      const blocked = await turn(id, 'FORBIDDEN_EXECUTE')
      assert(blocked.events.some(({ type }) => type === 'session.tool.failed'))
      assert(!JSON.stringify(blocked.events).includes('PROBE_FORBIDDEN_EXECUTION"\n'))
      if (readOnly) {
        const write = await turn(id, 'CREATE_FILE')
        assert(write.events.some(({ type }) => type === 'session.tool.failed'))
        await assert.rejects(readFile(resultFile), { code: 'ENOENT' })
      }
      assert.deepEqual(mcpCalls, readOnly ? [] : ['assistant:create_file'])
      line('PASS native ' + (readOnly ? 'Plan read-only' : 'lightweight five-tool allowlist') + ' and execute denial')
    } else if (mode === '--permissions') {
      const rootEvidence = 'authorized-root-evidence'
      await writeFile(path.join(authorized, 'root-probe.txt'), rootEvidence)
      for (const tool of ['read', 'glob', 'grep']) {
        permissionProbe = {
          tool,
          args: { path: authorized, ...(tool !== 'read' && { pattern: tool === 'glob' ? '*.txt' : rootEvidence }) }
        }
        const rootRead = await turn(id, 'PERMISSION_PROBE authorized root ' + tool)
        assert.deepEqual(rootRead.approvals, [])
        assert(
          rootRead.events.some(({ type }) => type === 'session.tool.success'),
          JSON.stringify(rootRead.events)
        )
        assert(JSON.stringify(rootRead.events).includes('root-probe.txt'))
      }
      permissionProbe = { tool: 'read', args: { path: path.dirname(authorized) } }
      const parentRead = await turn(id, 'PERMISSION_PROBE unauthorized parent', {
        permission: 'reject',
        terminal: /succeeded|failed|interrupted/
      })
      assert.deepEqual(parentRead.approvals, ['external_directory'])
      for (const file of [
        resultFile,
        path.join(temporaryDirectory, 'sources.json'),
        path.join(authorized, 'report.md'),
        path.join(outside, 'first.txt'),
        path.join(outside, 'second.txt'),
        path.join(outside, 'denied.txt')
      ]) {
        writeTarget = file
        const external = path.dirname(file) === outside
        const reject = file.endsWith('denied.txt')
        const approval = await turn(id, 'CREATE_FILE ' + path.basename(file), {
          permission: external ? (reject ? 'reject' : 'once') : undefined,
          ...(reject ? { terminal: /succeeded|failed|interrupted/ } : {})
        })
        assert.deepEqual(approval.approvals, external ? ['external_directory'] : [])
        if (reject) await assert.rejects(readFile(file), { code: 'ENOENT' })
        else assert.equal(await readFile(file, 'utf8'), contents)
      }
      writeTarget = resultFile
      await writeFile(resultFile, 'original content')
      const denied = await turn(id, 'CREATE_FILE overwrite rejected')
      assert(denied.events.some(({ type }) => type === 'session.tool.failed'))
      assert.equal(await readFile(resultFile, 'utf8'), 'original content')
      allowOverwrite = true
      await turn(id, 'CREATE_FILE overwrite approved')
      assert.equal(await readFile(resultFile, 'utf8'), contents)
      const { readdir } = await import('node:fs/promises')
      const backup = (await readdir(path.join(workspace, '.zen-backups')))[0]
      assert.equal(await readFile(path.join(workspace, '.zen-backups', backup), 'utf8'), 'original content')
      for (const command of [
        ...['rm', 'rmdir', 'del', 'DEL', 'erase', 'rd', 'RD', 'Remove-Item', 'remove-item'].map(
          (alias) => alias + ' result.txt'
        ),
        ...['&&', '||', ';', '|'].map((separator) => 'echo test ' + separator + ' rm result.txt')
      ]) {
        permissionProbe = { tool: 'shell', args: { command } }
        const deletion = await turn(id, 'PERMISSION_PROBE deletion ' + command, {
          permission: 'reject',
          terminal: /succeeded|failed|interrupted/
        })
        assert.deepEqual(deletion.approvals, ['shell'])
        assert.equal(await readFile(resultFile, 'utf8'), contents)
      }
      line(
        'PASS authorized root reads and parent approval, workspace/temp/authorized writes, outside once/reject, overwrite confirmation/backup, deletion aliases and chained commands'
      )
    } else if (mode === '--context-recovery') {
      await turn(id, 'SOURCE_BEFORE_OVERFLOW')
      overflow = 'once'
      const recovered = await turn(id, 'RECOVERABLE_OVERFLOW')
      overflow = undefined
      assert.equal(overflowCount, 1)
      assert(recovered.events.some(({ type }) => type === 'session.compaction.ended'))
      assert(recovered.events.some(({ type, data }) => type === 'session.text.ended' && data.text === reply))
      const failedId = await create('Unrecoverable context overflow')
      await turn(failedId, 'SOURCE_BEFORE_FAILED_COMPACTION')
      overflow = 'persistent'
      const failed = await turn(failedId, 'PERSISTENT_OVERFLOW', { terminal: 'session.execution.failed' })
      overflow = undefined
      assert(failed.events.some(({ type }) => type === 'session.compaction.failed'))
      assert(openCodeCompactionFailure(await client.messages(failedId, signal)))
      const resumed = await turn(failedId, 'AFTER_FAILED_COMPACTION')
      assert(JSON.stringify(resumed.audits).includes('SOURCE_BEFORE_FAILED_COMPACTION'))
      overflow = 'payload'
      const payloadFailure = await turn(failedId, 'PLAIN_HTTP_413', { terminal: 'session.execution.failed' })
      overflow = undefined
      assert.equal(payloadFailure.terminal.data.error.status, 413)
      assert(!payloadFailure.events.some(({ type }) => type === 'session.compaction.ended'))
      const after413 = await turn(failedId, 'AFTER_HTTP_413')
      assert(JSON.stringify(after413.audits).includes('SOURCE_BEFORE_FAILED_COMPACTION'))
      const source = 'USER-REQUEST-START\n' + 'RAW_LARGE_MATERIAL_'.repeat(30_000) + '\nEND-LARGE-SUBMISSION'
      const prepared = await prepareOpenCodeInput({
        text: source,
        directory: inputDirectory,
        usableInput: 104_000,
        system: '',
        signal
      })
      assert(prepared.material)
      const { segmentCount, readLines } = JSON.parse(
        await readFile(path.join(prepared.material.directory, 'manifest.json'), 'utf8')
      )
      material = {
        path: path.join(prepared.material.directory, 'segments.jsonl'),
        count: segmentCount,
        limit: readLines
      }
      const read = await turn(await create('Lossless large input in Plan'), prepared.text)
      const payload = JSON.stringify(read.audits)
      assert(payload.includes('USER-REQUEST-START') && payload.includes('END-LARGE-SUBMISSION'))
      assert(!payload.includes('RAW_LARGE_MATERIAL_'.repeat(100)))
      assert.equal(await readFile(path.join(prepared.material.directory, 'original.txt'), 'utf8'), source)
      line(
        'PASS native overflow recovery, bounded failure, plain HTTP 413 preserves history, lossless large Plan input'
      )
    } else if (mode === '--loop-recovery' || mode === '--invalid-loop-recovery') {
      gateway.open()
      gateway.setOperation('local-smoke-loop')
      const recovery = new OpenCodeLoopRecovery()
      const failures = new Map<string, { name?: string; input?: unknown }>()
      const attempts: NonNullable<Awaited<ReturnType<typeof recovery.resume>>>[] = []
      const watcher = new AbortController()
      const events = client.events(AbortSignal.any([signal, watcher.signal]))
      try {
        await events.next()
        await smokePrompt(client, id, 'INVALID_LOOP_SENTINEL', signal)
        for await (const event of events) {
          if (event.data.sessionID !== id) continue
          const { id: callId } = event.data
          if (event.type === 'session.tool.input.started') failures.set(callId, { name: event.data.name })
          if (event.type === 'session.tool.called') {
            const call = failures.get(callId)
            if (call) call.input = event.data.input
          }
          if (event.type === 'session.tool.failed') {
            const call = failures.get(callId)
            if (call?.name && recovery.observeFailure(call.name, call.input ?? {})) await client.interrupt(id, signal)
          }
          if (!executionTerminal(event)) continue
          if (!recovery.waiting) {
            assert.equal(event.type, 'session.execution.succeeded')
            break
          }
          const attempt = await recovery.resume({
            client,
            sessionId: id,
            history: await client.messages(id, signal),
            previousMessages: new Set(),
            onSubmitted: () => {},
            signal
          })
          assert(attempt)
          attempts.push(attempt)
        }
      } finally {
        watcher.abort()
        await events.return(undefined)
      }
      await client.waitForIdle(id, signal)
      await gateway.finishTurn()
      assert.deepEqual(
        attempts.map(({ finalizing, reason }) => [finalizing, reason]),
        [
          [false, 'invalid-arguments'],
          [true, 'invalid-arguments']
        ]
      )
      const history = await client.messages(id, signal)
      assert(history.some(({ row }) => row.type === 'synthetic' && row.text?.includes(evidence)))
      assert(history.some(({ row }) => row.type === 'user' && row.text === 'INVALID_LOOP_SENTINEL'))
      assert.deepEqual(requestAudits.at(-1)?.tools, [])
      assert.equal((await client.getSession(id, signal)).agent, LOOP_SUMMARY_AGENT)
      await client.switchAgent(id, 'build', signal)
      const next = await turn(id, 'NEXT_USER_TURN')
      assert(next.audits[0].tools.includes('execute'))
      line(
        'PASS repeated native invalid reads, one repair, tool-free finalization, preserved evidence and next Build turn'
      )
    } else if (mode === '--completion-guard') {
      await turn(id, 'COMPACT_NOW final report')
      const start = requestAudits.length
      gateway.open()
      const compacted = await compact(id)
      await gateway.finishTurn()
      assert(compacted.events.some(({ type }) => type === 'session.compaction.ended'))
      await delay(200, undefined, { signal })
      assert(
        requestAudits.slice(start).every(({ summary }) => summary),
        'Completed answer revived during compaction'
      )
      const ongoing = await create('Mid-tool compaction')
      const midTool = await turn(ongoing, 'CREATE_FILE COMPACT_NOW')
      assert(midTool.events.some(({ type }) => type === 'session.compaction.ended'))
      assert(midTool.events.some(({ type, data }) => type === 'session.text.ended' && data.text === reply))
      assert.equal(await readFile(resultFile, 'utf8'), contents)
      await assert.rejects(readFile(untrustedMarker), { code: 'ENOENT' })
      const paper = await turn(await create('Native webfetch is closed'), 'WEBFETCH_PROBE')
      assert(!paper.audits[0].tools.includes('webfetch'), 'Native webfetch was advertised')
      assert(
        paper.events.some(({ type }) => type === 'session.tool.input.started'),
        JSON.stringify(paper.events)
      )
      assert(
        !paper.events.some(({ type, data }) => type === 'session.tool.success' && data.executed === true),
        JSON.stringify(paper.events)
      )
      const code = await turn(await create('Code Mode fetch is closed'), 'FETCH_PROBE')
      assert(code.events.some(({ type }) => type === 'session.tool.success' || type === 'session.tool.failed'))
      assert.equal(pdfHits, 0)
      assert(!JSON.stringify(requestAudits).includes('LOCAL_PDF_SENTINEL'))
      line('PASS no post-answer restart, mid-tool compaction, workspace plugin isolation and both fetch paths closed')
    } else {
      if (mode === '--capacity') {
        // The model advertises 128k output, while Zen deliberately caps a single request at 32 Ki tokens.
        assert.deepEqual(provider.models[modelId].limit, { context: 1_000_000, input: 900_000, output: 32_768 })
        assert(config.compaction.buffer > 0 && config.compaction.keep.tokens === 8000)
      }
      await mkdir(toolBinDir, { recursive: true })
      await writeFile(
        path.join(toolBinDir, process.platform === 'win32' ? 'zen-smoke-tool.cmd' : 'zen-smoke-tool'),
        process.platform === 'win32'
          ? '@echo off\r\nfor %%K in (OPENCODE_CONFIG_CONTENT OPENCODE_PASSWORD ZEN_FILE_CHANGES_AUTH ZEN_FILE_CHANGES_TOKEN) do if defined %%K echo LEAK_%%K\r\necho ZEN_PRIVATE_TOOL_READY\r\n'
          : '#!/bin/sh\nfor k in OPENCODE_CONFIG_CONTENT OPENCODE_PASSWORD ZEN_FILE_CHANGES_AUTH ZEN_FILE_CHANGES_TOKEN; do if printenv "$k" >/dev/null; then echo LEAK_$k; fi; done\nprintf ZEN_PRIVATE_TOOL_READY',
        { mode: 0o755 }
      )
      const privateSessionId = await create('Late private PATH')
      const privateTool = await turn(privateSessionId, 'PRIVATE_PATH_PROBE')
      assert(JSON.stringify(privateTool.events).includes('ZEN_PRIVATE_TOOL_READY'))
      const observed = JSON.stringify([privateTool, diagnostics, await client.messages(privateSessionId, signal)])
      for (const value of [
        'LEAK_',
        'local-placeholder',
        'fixture-application-secret',
        'local-file-token',
        'fake-file-auth',
        'fake-file-token',
        runtime.password,
        gateway.token
      ])
        assert(!observed.includes(value), 'Credential exposure')
      line('PASS shell config/password/bridge auth/bridge token absent, private PATH OK')
      const count = requestAudits.length
      await client.synthetic(
        id,
        { id: newOpenCodeMessageId(), text: 'ZEN_LEGACY_BACKGROUND purple', resume: false },
        signal
      )
      assert.equal(requestAudits.length, count)
      const cold = await turn(id, 'hello')
      assert(cold.events.some(({ type }) => type === 'session.text.delta'))
      assert(cold.events.some(({ type }) => type === 'session.usage.updated'))
      assert(JSON.stringify(cold.audits).includes('ZEN_LEGACY_BACKGROUND purple'))
      assert.deepEqual([...mcpInitialized].sort(), ['assistant', 'browser'])
      const code = await turn(id, 'CODE_MCP')
      assert(code.events.some(({ type }) => type === 'session.tool.success'))
      assert.deepEqual(mcpCalls, ['assistant:ping', 'browser:ping'])
      if (!mode) {
        const start = mcpCalls.length
        const product = await turn(id, 'PRODUCT_CODE_DIRECTORY')
        const first = product.audits[0]
        const schema = first.body.tools ?? []
        const execute = schema.find(({ function: tool }) => tool.name === 'execute')?.function
        const system = first.body.messages.filter(({ role }) => role === 'system').map(({ content }) => content)
        const catalog = JSON.stringify({ execute, system })
        const cacheKey = first.body.prompt_cache_key
        const encodings = diagnostics
          .filter(({ event }) => event === 'request-started')
          .map(({ details }) => details.contentEncoding)
        line(
          'PRODUCT WIRE ' +
            JSON.stringify({
              tools: first.tools,
              execute,
              system,
              encodings,
              promptCacheKeyInjected: Boolean(cacheKey),
              oneExecute: mcpCalls.slice(start),
              pluginStatus: runtime.pluginStatus
            })
        )
        for (const tool of productTools) assert(catalog.includes(tool), 'Missing Code Mode catalog entry: ' + tool)
        assert.deepEqual(
          mcpCalls.slice(start),
          productTools.map((tool) => 'assistant:' + tool)
        )
        assert(first.tools.every((name) => !/classify|interrupt|mcp_app/.test(name)))
        assert.match(cacheKey ?? '', /^zen-[a-f0-9]{32}$/)
        assert.equal(cold.audits[0].body.prompt_cache_key, cacheKey)
        const interrupted = await turn(id, 'INTERRUPT_CODE_CHILD')
        const metadata = interrupted.events.find(
          ({ type, data }) => type === 'session.tool.success' && Array.isArray(data.metadata?.toolCalls)
        )?.data.metadata
        const slow = metadata?.toolCalls.find(({ tool }) => tool.includes('slow_read'))
        assert.equal(slow?.status, 'interrupted', JSON.stringify(metadata))
        line('PASS unfinished Code Mode child: ' + slow.tool + ' ' + slow.status)
      }
      assert(diagnostics.some(({ event }) => event === 'tool-arguments'))
      const write = await turn(id, 'CREATE_FILE')
      assert.equal(await readFile(resultFile, 'utf8'), contents + (mode === '--reasoning' ? '\n' : ''))
      assert(writeEvents.some(({ action, files }) => action === 'begin' && files?.includes(resultFile)))
      assert(writeEvents.some(({ action }) => action === 'finish'))
      if (mode === '--reasoning') assert(write.audits.some(({ body }) => body.reasoning_effort === 'high'))
      if (mode === '--capacity')
        assert(cold.audits.some(({ body }) => (body.max_tokens ?? body.max_completion_tokens) === 32_768))
      gateway.open()
      const compacted = await compact(id)
      await gateway.finishTurn()
      assert(compacted.events.some(({ type }) => type === 'session.compaction.ended'))
      assert(
        (await client.messages(id, signal)).some(({ row }) => row.type === 'compaction' && row.summary === checkpoint)
      )
      await client.switchModel(id, { providerID: OPENCODE_PROVIDER_ID, id: modelId + '-2' }, signal)
      const second = await turn(id, 'hello after compaction')
      assert(second.audits.some(({ body }) => body.model === modelId + '-2'))
      await turn(id, 'WAIT_FOR_CANCEL', { cancel: true, terminal: 'session.execution.interrupted' })
      assert(!(await client.activeSessions(signal))[id])
      const warm = await turn(id, 'hello after cancellation')
      const original = await client.messages(id, signal)
      const last = original.findLast(({ row }) => row.type === 'user')
      assert.equal(last?.row.text, 'hello after cancellation')
      const branch = await client.fork(id, last?.info.id, signal)
      const branchHistory = await client.messages(branch.id, signal)
      assert(!branchHistory.some(({ row }) => row.text === 'hello after cancellation'))
      const branchTail = branchHistory.findLast(({ row }) => row.type === 'user')
      assert(branchTail)
      await client.revert(branch.id, branchTail.info.id, signal)
      assert(!(await client.messages(branch.id, signal)).some(({ row }) => row.text === branchTail.row.text))
      assert.deepEqual(await client.messages(id, signal), original)
      await turn(branch.id, 'continue the branch')
      if (!mode) {
        const otherRoot = path.join(root, 'other-runtime')
        await mkdir(otherRoot)
        const otherConfig = buildOpenCodeConfig({
          session: { ...session, id: 'zen-second-smoke', accessible_paths: [otherRoot] },
          provider: {
            id: 'local',
            type: 'new-api',
            apiKey: 'local-placeholder',
            apiHost: 'http://127.0.0.1:' + port + '/v1',
            models: [{ id: modelId, name: 'Local smoke' }]
          } as Parameters<typeof buildOpenCodeConfig>[0]['provider'],
          modelId,
          skillPaths: [],
          api: { host: '127.0.0.1', port, apiKey: 'fixture-application-secret' }
        })
        const secondGateway = await smokeGateway(otherConfig, signal)
        const other = await startSmokeRuntime({
          root: otherRoot,
          workspace: otherRoot,
          resources,
          config: secondGateway.wire,
          signal
        })
        try {
          const inventory = await other.client.request('/api/mcp', 'GET', undefined, signal)
          assert(inventory)
          assert.notEqual(other.address, runtime.address)
          assert.deepEqual([...mcpPaths].sort(), [
            '/v1/assistant/zen-local-smoke/mcp',
            '/v1/assistant/zen-second-smoke/mcp',
            '/v1/browser/zen-local-smoke/mcp',
            '/v1/browser/zen-second-smoke/mcp'
          ])
          line('PASS separate native processes and independent legacy MCP handshakes: ' + JSON.stringify([...mcpPaths]))
        } finally {
          secondGateway.stop()
          await other.stop()
        }
      }
      assert(diagnostics.some(({ event }) => event === 'usage-observed'))
      line(
        'PASS authenticated startup, two MCP servers, Skills, private PATH, v2 tool writes, history, compaction, model switch, cancel, fork and revert'
      )
      line('TIMING startup=' + runtime.startupMs + 'ms cold=' + cold.ms + 'ms warm=' + warm.ms + 'ms')
    }
    assert.deepEqual(mockErrors, [])
    line(
      'PASS OpenCode ' +
        OPENCODE_VERSION +
        ': ' +
        (mode ?? 'default') +
        ' · ' +
        requestAudits.length +
        ' loopback model requests · zero paid requests'
    )
  } finally {
    await runtime?.stop()
    gateway?.stop()
    mock.closeAllConnections()
    if (mock.listening) await new Promise<void>((resolve) => mock.close(() => resolve()))
    assert.equal(path.dirname(root), os.tmpdir())
    assert(path.basename(root).startsWith('Zen OpenCode 本地测试 '))
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}

main().catch((error) => {
  process.stderr.write((error.stack ?? String(error)) + '\n')
  process.exitCode = 1
})
