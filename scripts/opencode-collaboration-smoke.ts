// Zero-cost collaboration integration using native jobs, local model/MCP and generated files.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type ServerResponse } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { listenOnLoopback } from '../packages/shared/utils/loopbackServer'
import { authorizeNativeFileChange } from '../src/main/mcpServers/assistantFileSafety'
import {
  assistantMcpAlias,
  buildOpenCodeConfig,
  OPENCODE_VERSION
} from '../src/main/services/agents/services/opencode/config'
import {
  AssistantFileChangeStore,
  AssistantFileChangeTurn
} from '../src/main/services/agents/services/opencode/fileChanges'
import { createOpenCodeGateway } from '../src/main/services/agents/services/opencode/gateway'
import { getOpenCodeSharedInstructions } from '../src/main/services/agents/services/opencode/instructions'
import { type SubagentJob, subagentJob } from '../src/main/services/agents/services/opencode/protocol'
import { answerOpenCodeQuestion, questionCall } from '../src/main/services/agents/services/opencode/questions'
import { OpenCodeSubagents } from '../src/main/services/agents/services/opencode/subagents'
import { executionTerminal, smokeArguments, smokePrompt, startSmokeRuntime } from './opencode-smoke-support'

const answer = 'Synthetic result returned.'
const finding = 'Synthetic background finding'
const commonMarker = 'ZEN_SHARED_CHILD_REQUIREMENT'
const parentMarker = 'ZEN_PARENT_INSTRUCTIONS'
const modelId = 'zen-test'
const mcpId = 'synthetic-mcp'
const alias = assistantMcpAlias(mcpId)

function send(res: ServerResponse, delta: object) {
  if (!res.headersSent) res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  const base = { id: 'chatcmpl_collaboration', object: 'chat.completion.chunk', created: 1, model: modelId }
  res.write('data: ' + JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: null }] }) + '\n\n')
  res.write(
    'data: ' +
      JSON.stringify({
        ...base,
        choices: [{ index: 0, delta: {}, finish_reason: 'content' in delta ? 'stop' : 'tool_calls' }],
        usage: { prompt_tokens: 200, completion_tokens: 10, total_tokens: 210 }
      }) +
      '\n\n'
  )
  res.end('data: [DONE]\n\n')
}

async function main() {
  const { resources, mode } = smokeArguments()
  assert.equal(mode, undefined, 'Usage: pnpm exec tsx scripts/opencode-collaboration-smoke.ts [resources]')
  const root = await mkdtemp(path.join(os.tmpdir(), 'Zen-native-collaboration-'))
  const workspace = path.join(root, 'workspace')
  const file = path.join(workspace, 'fixture.txt')
  const original = 'Synthetic local audit fixture.\n'
  const controller = new AbortController()
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(100_000)])
  const fileStore = new AssistantFileChangeStore(path.join(root, 'journal'), 'phase-five')
  const fileTurn = new AssistantFileChangeTurn(fileStore, 'smoke-turn', [workspace], signal)
  const waiting = new Map<string, ServerResponse>()
  const calls: Array<{ text: string; common: boolean; parent: boolean; tools: string[] }> = []
  const mockErrors: unknown[] = []
  let externalCalls = 0
  let foreignChild = ''
  let runtime: Awaited<ReturnType<typeof startSmokeRuntime>> | undefined
  let gateway: Awaited<ReturnType<typeof createOpenCodeGateway>> | undefined
  const provider = createServer(async (req, res) => {
    try {
      if (req.method === 'GET' && req.url?.endsWith('/mcp')) {
        res.writeHead(405).end()
        return
      }
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(Buffer.from(chunk))
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {}
      assert.equal(req.headers.authorization, 'Bearer synthetic-placeholder')
      if (req.url?.endsWith('/file-changes')) {
        assert.equal(req.headers['x-zen-file-change-token'], 'synthetic-local-secret')
        if (body.action === 'begin') {
          for (const target of body.files)
            await authorizeNativeFileChange(target, [workspace], async () => true, signal)
          await fileTurn.begin(body.callId, body.files)
        } else await fileTurn.finish(body.callId)
        res.writeHead(204).end()
        return
      }
      if (req.url?.endsWith('/integrations/' + mcpId + '/mcp')) {
        if (body.id === undefined) {
          res.writeHead(202).end()
          return
        }
        let result
        if (body.method === 'initialize')
          result = {
            protocolVersion: body.params.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: 'smoke', version: '1' }
          }
        else if (body.method === 'tools/list')
          result = {
            tools: [
              { name: 'lookup', description: 'Synthetic lookup', inputSchema: { type: 'object', properties: {} } }
            ]
          }
        else {
          assert.equal(body.method, 'tools/call')
          assert.equal(body.params.name, 'lookup')
          externalCalls++
          result = { content: [{ type: 'text', text: 'Synthetic lookup passed' }] }
        }
        res
          .writeHead(200, { 'Content-Type': 'application/json' })
          .end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }))
        return
      }
      assert.equal(req.url, '/v1/chat/completions')
      const userIndex = body.messages.findLastIndex((item: { role: string }) => item.role === 'user')
      const text = JSON.stringify(body.messages[userIndex]?.content)
      const all = JSON.stringify(body.messages)
      const parent = all.includes(parentMarker)
      const result = body.messages.slice(userIndex + 1).some((item: { role: string }) => item.role === 'tool')
      const tools = (body.tools ?? []).map((tool: { function: { name: string } }) => tool.function.name)
      calls.push({ text, common: all.includes(commonMarker), parent, tools })
      const call = (name: string, args: unknown, index = 0) => ({
        index,
        id: 'collaboration-' + calls.length + '-' + index,
        type: 'function',
        function: { name, arguments: JSON.stringify(args) }
      })
      const child = (agent: string, prompt: string, index = 0, sessionID?: string) =>
        call('subagent', { agent, description: prompt, prompt, sessionID }, index)
      const clarification = call('question', {
        questions: [
          {
            header: 'Formats',
            question: 'Choose formats',
            multiple: true,
            options: [
              { label: 'A,B', description: 'Comma is part of one choice' },
              { label: 'C', description: 'Second choice' }
            ]
          }
        ]
      })
      let toolCalls: ReturnType<typeof call>[] | undefined
      let response = answer
      if (text.includes(finding)) response = 'Integrated background finding.'
      else if (/HOLD_(?:ONE|TWO|CANCEL|STOP)/.test(text) && !parent) {
        const marker = /HOLD_(?:ONE|TWO|CANCEL|STOP)/.exec(text)![0]
        assert(!waiting.has(marker), 'Duplicate child request ' + marker)
        waiting.set(marker, res)
        res.writeHead(200, { 'Content-Type': 'text/event-stream' }).flushHeaders()
        return
      } else if (!result) {
        if (text.includes('ROOT_PARALLEL'))
          toolCalls = [
            child('explore', 'HOLD_ONE'),
            child('explore', 'HOLD_TWO', 1),
            child('explore', 'CHILD_OVER_LIMIT', 2)
          ]
        else if (text.includes('ROOT_CANCEL')) toolCalls = [child('explore', 'HOLD_CANCEL')]
        else if (text.includes('ROOT_STOP')) toolCalls = [child('explore', 'HOLD_STOP')]
        else if (text.includes('ROOT_GENERAL')) toolCalls = [child('general', 'CHILD_FORM')]
        else if (text.includes('ROOT_OWNED') || text.includes('ROOT_FOREIGN'))
          toolCalls = [child('explore', 'CHILD_RESUMED', 0, foreignChild)]
        else if (text.includes('ROOT_FILE_MCP'))
          toolCalls = [
            call('write', { path: file, content: 'Checked replacement\n' }),
            call('execute', { code: 'console.log(await tools.' + alias + '.lookup({}))' }, 1)
          ]
        else if ((parent && text.includes('ROOT_SKIP_FORM')) || (!parent && text.includes('CHILD_FORM')))
          toolCalls = [clarification]
      }
      send(res, toolCalls ? { tool_calls: toolCalls } : { content: response })
    } catch (error) {
      mockErrors.push(error)
      if (!res.headersSent) res.writeHead(500)
      res.end()
    }
  })
  try {
    await mkdir(workspace)
    await writeFile(file, original)
    const port = await listenOnLoopback(provider)
    const session = {
      id: 'synthetic',
      accessible_paths: [workspace],
      instructions: commonMarker,
      configuration: {}
    } as Parameters<typeof buildOpenCodeConfig>[0]['session']
    const config = buildOpenCodeConfig({
      session,
      provider: {
        id: 'local',
        type: 'new-api',
        apiHost: 'http://127.0.0.1:' + port + '/v1',
        apiKey: 'synthetic-placeholder',
        models: [{ id: modelId, name: 'Local collaboration' }]
      } as Parameters<typeof buildOpenCodeConfig>[0]['provider'],
      modelId,
      skillPaths: [],
      api: { host: '127.0.0.1', port, apiKey: 'synthetic-placeholder' },
      integrationIds: [mcpId]
    })
    config.mcp!.servers = { [alias]: config.mcp!.servers[alias] }
    const configuredProvider = config.providers['zen-selected']
    gateway = await createOpenCodeGateway(configuredProvider.settings.baseURL, () => {})
    configuredProvider.settings.baseURL = gateway.baseURL
    configuredProvider.headers['x-zen-runtime-token'] = gateway.token
    runtime = await startSmokeRuntime({
      root,
      workspace,
      resources,
      config,
      signal,
      subagentConcurrency: 2,
      subagentTurnLimit: 2,
      environment: {
        ZEN_FILE_CHANGES_URL: 'http://127.0.0.1:' + port + '/v1/assistant/synthetic/file-changes',
        ZEN_FILE_CHANGES_AUTH: 'Bearer synthetic-placeholder',
        ZEN_FILE_CHANGES_TOKEN: 'synthetic-local-secret'
      }
    })
    const { client } = runtime
    const nativeSignal = signal
    let generalApprovals = 0
    let externalApprovals = 0
    let answered = 0
    let skipped = 0
    let maxActive = 0
    const hold = async (name: string) => {
      const deadline = AbortSignal.any([nativeSignal, AbortSignal.timeout(5000)])
      while (!waiting.has(name)) await delay(20, undefined, { signal: deadline })
      return waiting.get(name)!
    }
    async function turn(text: string, existing?: string) {
      const id = existing ?? (await client.createSession('Synthetic collaboration', signal)).id
      await client.setInstructions(
        id,
        'zen-session',
        getOpenCodeSharedInstructions(session) + '\n' + parentMarker,
        signal
      )
      const local = new AbortController()
      const stream = client.events(AbortSignal.any([signal, local.signal]))
      const tree = new OpenCodeSubagents(client, id, 'synthetic', signal, (items) => {
        maxActive = Math.max(maxActive, items.filter((job) => job.status === 'running').length)
      })
      const start = calls.length
      const previous = new Set((await client.messages(id, signal)).map(({ row }) => row.id))
      const jobs = new Map<string, SubagentJob>()
      let outcomes = 0
      let started = 0
      let didRelease = false
      try {
        await stream.next()
        await smokePrompt(client, id, text, signal)
        for await (const event of stream) {
          const job = subagentJob(event)
          if (job?.sessionID === id) {
            jobs.set(job.id, job)
            await tree.observe(job)
          }
          const sessionID = event.data.form?.sessionID ?? event.data.sessionID
          if (!sessionID || !tree.owns(sessionID)) continue
          if (sessionID !== id) tree.child(event, sessionID)
          if (event.type === 'permission.asked') {
            const { action, resources } = event.data
            if (action === 'subagent') {
              assert.equal(text, 'ROOT_GENERAL')
              assert(resources.includes('general'))
              generalApprovals++
            } else {
              assert.equal(text, 'ROOT_FILE_MCP')
              assert.match(JSON.stringify(event.data), /lookup|zen_external/)
              assert.equal(externalCalls, 0, 'Selected MCP executed before approval')
              externalApprovals++
            }
            await client.replyPermission(sessionID, event.data.id, 'once', undefined, signal)
          }
          if (event.type === 'form.created') {
            const form = event.data.form
            assert(questionCall(form))
            assert((await client.forms(signal)).some(({ id }) => id === form.id))
            await answerOpenCodeQuestion({
              question: form,
              client,
              toolCallId: tree.toolCallPrefix(sessionID) + ':' + questionCall(form),
              signal,
              ask: async (_name, input) => {
                assert.equal((input.questions as { multiSelect: boolean }[])[0].multiSelect, true)
                if (text === 'ROOT_SKIP_FORM') {
                  skipped++
                  return { behavior: 'deny', message: 'Synthetic skip' }
                }
                answered++
                return { behavior: 'allow', updatedInput: { nativeAnswers: [['A,B', 'C']] } }
              }
            })
          }
          if (sessionID !== id) continue
          if (event.type === 'session.execution.started') started++
          if (!executionTerminal(event)) continue
          assert.equal(event.type, 'session.execution.succeeded', JSON.stringify(event.data))
          outcomes++
          await tree.refresh()
          if (text === 'ROOT_PARALLEL' && !didRelease) {
            assert(tree.unfinished, 'Parent should finish independently with two jobs still running')
            const first = await hold('HOLD_ONE')
            const second = await hold('HOLD_TWO')
            assert.equal(maxActive, 2)
            didRelease = true
            send(first, { content: finding + ' one' })
            send(second, { content: finding + ' two' })
            continue
          }
          if (text === 'ROOT_CANCEL' || text === 'ROOT_STOP') {
            assert(tree.unfinished)
            const response = await hold(text === 'ROOT_CANCEL' ? 'HOLD_CANCEL' : 'HOLD_STOP')
            const closed = once(response, 'close', { signal: AbortSignal.timeout(6000) })
            if (text === 'ROOT_CANCEL') {
              await client.interrupt(id, signal)
              await tree.cancelBackground()
            } else await runtime!.stop()
            await closed
            if (text === 'ROOT_CANCEL') assert(!tree.unfinished)
            return { id, history: [], jobs: [], outcomes }
          }
          const history = (await client.messages(id, signal)).filter(({ row }) => !previous.has(row.id))
          if (tree.unfinished || tree.pendingResult(history)) continue
          assert(started && outcomes)
          const childCalls = calls.slice(start).filter(({ text, parent }) => !parent && /CHILD_|HOLD_/.test(text))
          assert(
            childCalls.every(({ common, parent }) => common && !parent),
            'Child instructions must stay scoped'
          )
          assert(
            history.some(({ parts }) =>
              parts.some(({ text }) => text === answer || text === 'Integrated background finding.')
            )
          )
          return { id, history, jobs: [...jobs.values()], outcomes }
        }
        throw new Error('Native collaboration event stream closed before completion')
      } finally {
        tree.close()
        local.abort()
        await stream.return(undefined).catch(() => undefined)
      }
    }
    const parallel = await turn('ROOT_PARALLEL')
    assert(parallel.outcomes >= 2)
    assert.equal(parallel.jobs.filter(({ status }) => status === 'completed').length, 2)
    assert(parallel.history.some(({ row }) => row.type === 'synthetic' && row.metadata?.source === 'subagent'))
    assert(parallel.history.some(({ parts }) => parts.some(({ text }) => text === 'Integrated background finding.')))
    assert(
      parallel.history.some(({ parts }) => parts.some(({ state }) => state?.error?.includes('Subagent limit reached')))
    )
    assert(!calls.some(({ text }) => text.includes('CHILD_OVER_LIMIT')))
    assert(calls.some(({ text, parent }) => text.includes(finding) && parent))
    const exploreRequests = calls.filter(({ text, parent }) => !parent && /HOLD_(ONE|TWO)/.test(text))
    assert.equal(exploreRequests.length, 2)
    for (const call of exploreRequests) {
      assert.deepEqual(call.tools.slice().sort(), ['glob', 'grep', 'read'])
    }
    foreignChild = parallel.jobs[0].childSessionID
    assert.equal((await client.getSession(foreignChild, signal)).parentID, parallel.id)
    await turn('ROOT_OWNED', parallel.id)
    const resumed = calls.filter(({ text, parent }) => !parent && text.includes('CHILD_RESUMED')).length
    assert(resumed > 0)
    const cross = await turn('ROOT_FOREIGN')
    assert.equal(calls.filter(({ text, parent }) => !parent && text.includes('CHILD_RESUMED')).length, resumed)
    assert(
      cross.history.some(({ parts }) =>
        parts.some(({ state }) => state?.error?.includes('belongs to another conversation'))
      )
    )
    const general = await turn('ROOT_GENERAL')
    assert.equal(generalApprovals, 1)
    assert.equal(answered, 1, JSON.stringify(calls.slice(-6)))
    assert.equal(general.jobs[0].agent.toLowerCase(), 'general')
    assert(calls.some(({ text, parent }) => !parent && text.includes('CHILD_FORM')))
    await turn('ROOT_SKIP_FORM')
    assert.equal(skipped, 1)
    await turn('ROOT_FILE_MCP')
    assert.equal(externalApprovals, 1)
    assert.equal(externalCalls, 1)
    assert.equal(await readFile(file, 'utf8'), 'Checked replacement\n')
    const records = await fileStore.list()
    assert.equal(records.length, 1)
    assert.equal(
      await fileStore.restore(records[0].id, [workspace], async () => assert.fail('Expected restore')),
      'restored'
    )
    assert.equal(await readFile(file, 'utf8'), original)
    await turn('ROOT_CANCEL')
    await turn('ROOT_STOP')
    assert.deepEqual(mockErrors, [])
    process.stdout.write(
      'PASS OpenCode ' +
        OPENCODE_VERSION +
        ' structured and bounded jobs, ownership, question forms, MCP approval, file restoration, cancellation and runtime shutdown (' +
        calls.length +
        ' loopback model requests; zero paid requests).\n'
    )
  } finally {
    controller.abort('Test complete')
    await runtime?.stop()
    gateway?.stop()
    await fileTurn.close()
    provider.closeAllConnections()
    if (provider.listening) await new Promise<void>((resolve) => provider.close(() => resolve()))
    assert.equal(path.dirname(root), os.tmpdir())
    assert(path.basename(root).startsWith('Zen-native-collaboration-'))
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}

main().catch((error) => {
  process.stderr.write((error.stack ?? String(error)) + '\n')
  process.exitCode = 1
})
