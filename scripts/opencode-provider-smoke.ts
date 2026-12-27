// Real pinned runtime and Zen gateway with four loopback-only provider fixtures.
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type ServerResponse } from 'node:http'
import os from 'node:os'
import path from 'node:path'

import { listenOnLoopback } from '../packages/shared/utils/loopbackServer'
import { buildOpenCodeConfig, OPENCODE_VERSION } from '../src/main/services/agents/services/opencode/config'
import { getOpenCodeSharedInstructions } from '../src/main/services/agents/services/opencode/instructions'
import { smokeGateway } from './opencode-smoke-support'
import { observeTurn, smokeArguments, smokePrompt, startSmokeRuntime } from './opencode-smoke-support'

const modelId = 'zen-protocol-smoke'
const reply = 'LOOPBACK_PROTOCOL_REPLY'
const rootPrefix = 'zen-opencode-provider-'
const formats = [
  { protocol: 'chat', endpoint: 'openai', route: '/v1/chat/completions', cacheKey: true },
  { protocol: 'responses', endpoint: 'openai-response', route: '/v1/responses', cacheKey: true },
  { protocol: 'anthropic', endpoint: 'anthropic', route: '/v1/messages', cacheKey: false },
  {
    protocol: 'gemini',
    endpoint: 'gemini',
    route: '/v1beta/models/' + modelId + ':streamGenerateContent',
    cacheKey: false
  }
] as const
type Protocol = (typeof formats)[number]['protocol']

function send(res: ServerResponse, protocol: Protocol, refused: boolean) {
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  const event = (data: object, type?: string) =>
    res.write((type ? 'event: ' + type + '\n' : '') + 'data: ' + JSON.stringify(data) + '\n\n')
  if (protocol === 'chat') {
    const base = { id: 'chatcmpl_loopback', model: modelId, object: 'chat.completion.chunk', created: 1 }
    event({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: reply }, finish_reason: null }] })
    event({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })
    res.end('data: [DONE]\n\n')
    return
  }
  if (protocol === 'responses') {
    const response = { id: 'resp_loopback', model: modelId, created_at: 1, object: 'response' }
    const item = { id: 'msg_loopback', type: 'message', role: 'assistant' }
    const kind = refused ? 'refusal' : 'output_text'
    const text = refused ? 'LOOPBACK_STRUCTURED_REFUSAL' : reply
    const part = refused ? { type: kind, refusal: text } : { type: kind, text, annotations: [] }
    const itemIndex = { item_id: item.id, output_index: 0, content_index: 0 }
    const output = [{ ...item, status: 'completed', content: [part] }]
    event({ type: 'response.created', response: { ...response, status: 'in_progress', output: [] } })
    event({
      type: 'response.output_item.added',
      output_index: 0,
      item: { ...item, status: 'in_progress', content: [] }
    })
    event({ type: 'response.' + kind + '.delta', ...itemIndex, delta: text })
    event({ type: 'response.' + kind + '.done', ...itemIndex, ...(refused ? { refusal: text } : { text }) })
    event({ type: 'response.output_item.done', output_index: 0, item: output[0] })
    event({
      type: 'response.completed',
      response: {
        ...response,
        status: 'completed',
        output,
        usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 }
      }
    })
  } else if (protocol === 'anthropic') {
    const message = {
      id: 'msg_loopback',
      type: 'message',
      role: 'assistant',
      model: modelId,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 0 }
    }
    const frame = (type: string, fields = {}) => event({ type, ...fields }, type)
    frame('message_start', { message })
    frame('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
    frame('content_block_delta', { index: 0, delta: { type: 'text_delta', text: reply } })
    frame('content_block_stop', { index: 0 })
    frame('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 4 } })
    frame('message_stop')
  } else {
    event({
      candidates: [{ index: 0, content: { role: 'model', parts: [{ text: reply }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 4, totalTokenCount: 14 }
    })
  }
  res.end()
}

async function probe(format: (typeof formats)[number], resources?: string, variant?: 'override' | 'native') {
  const root = await mkdtemp(path.join(os.tmpdir(), rootPrefix))
  const signal = AbortSignal.timeout(45_000)
  const bodies: Record<string, any>[] = []
  const errors: unknown[] = []
  const captures: Array<{ pathname: string; contentEncoding: string; cacheKey?: string }> = []
  const encodings: unknown[] = []
  let refused = false
  const mock = createServer(async (req, res) => {
    try {
      const pathname = new URL(req.url ?? '', 'http://127.0.0.1').pathname
      assert.equal(pathname, format.route)
      const auth =
        format.protocol === 'anthropic'
          ? 'x-api-key'
          : format.protocol === 'gemini'
            ? 'x-goog-api-key'
            : 'authorization'
      assert.equal(req.headers[auth], auth === 'authorization' ? 'Bearer local-fixture' : 'local-fixture')
      assert(!req.headers['x-zen-runtime-token'] && !req.url?.includes('key='))

      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(Buffer.from(chunk))
      const raw = Buffer.concat(chunks).toString('utf8')
      assert(!raw.includes('local-fixture') && !raw.includes('fixture-application-secret'))
      const body = JSON.parse(raw)
      bodies.push(body)
      captures.push({
        pathname,
        contentEncoding: req.headers['content-encoding'] ?? 'identity',
        cacheKey: body.prompt_cache_key
      })
      send(res, format.protocol, refused)
    } catch (error) {
      errors.push(error)
      if (!res.headersSent) res.writeHead(500)
      res.end()
    }
  })
  let gateway: Awaited<ReturnType<typeof smokeGateway>> | undefined
  let runtime: Awaited<ReturnType<typeof startSmokeRuntime>> | undefined
  try {
    const port = await listenOnLoopback(mock)
    const sessionId = 'zen-protocol-' + format.protocol
    const config = buildOpenCodeConfig({
      session: { id: sessionId, accessible_paths: [root], configuration: { permission_mode: 'plan' } } as Parameters<
        typeof buildOpenCodeConfig
      >[0]['session'],
      provider: {
        id: 'local',
        type: 'new-api',
        apiKey: 'local-fixture',
        apiHost: 'http://127.0.0.1:' + port,
        models: [{ id: modelId, name: 'Loopback protocol fixture', endpoint_type: format.endpoint }]
      } as Parameters<typeof buildOpenCodeConfig>[0]['provider'],
      modelId,
      skillPaths: [],
      api: { host: '127.0.0.1', port, apiKey: '' }
    })
    if (variant) {
      for (const agent of [config.agents.build, config.agents.plan]) {
        if (variant === 'override') Object.assign(agent, { system: "You are Zen AI's assistant." })
        else Reflect.deleteProperty(agent, 'system')
      }
      if (!config.plugins.includes('-opencode.tool.cross-session')) config.plugins.push('-opencode.tool.cross-session')
      assert(config.plugins.includes('-opencode.tool.session-search'))
      assert(config.policies.some((p) => p.resource === 'opencode_session_*:*' && p.effect === 'deny'))
    }
    gateway = await smokeGateway(
      config,
      signal,
      (_, event, details) => {
        if (event === 'request-started') encodings.push(details.contentEncoding)
      },
      sessionId,
      undefined,
      true
    )
    const start = () =>
      startSmokeRuntime({ root, workspace: root, resources, config: structuredClone(gateway!.wire), signal })
    runtime = await start()
    if (variant) {
      const questions = [
        '核验销售表总额',
        '只读检查合同条款',
        '整理产品说明书',
        '分析施工记录',
        '汇总门诊排班',
        '比较发票金额',
        '制作教学提纲',
        '排查测试失败'
      ]
      let sid = (await runtime.client.createSession('Golden', signal)).id
      for (const [step, stage] of [
        'cold',
        'plan',
        'build',
        'update',
        'restart',
        'branch',
        'repeat',
        'final'
      ].entries()) {
        if (stage === 'restart') {
          await runtime.stop()
          runtime = await start()
        }
        const client = runtime.client
        if (stage === 'branch') sid = (await client.fork(sid, undefined, signal)).id
        const agent = stage === 'plan' ? 'plan' : 'build'
        await client.switchAgent(sid, agent, signal)
        const system = getOpenCodeSharedInstructions({
          id: sessionId,
          accessible_paths: [root],
          configuration: { permission_mode: agent }
        } as never)
        const marker = 'ZEN_EPOCH_' + step
        await client.setInstructions(sid, 'zen-session', [system, marker, 'ZEN_HARD_BOUNDARY'].join('\n'), signal)
        const handle = gateway.open()
        try {
          const result = await observeTurn(client, sid, () => smokePrompt(client, sid, questions[step], signal), signal)
          assert.equal(result.terminal.type, 'session.execution.succeeded')
        } finally {
          await handle.finish('success')
        }
        const body = bodies.at(-1)!
        const raw = JSON.stringify(body)
        const messages = body.messages ?? body.input ?? body.contents
        const header =
          body.system ??
          body.systemInstruction ??
          body.instructions ??
          messages.filter((m: any) => ['system', 'developer'].includes(m.role))
        const tools = JSON.stringify(body.tools ?? [])
        assert(!tools.includes('opencode_session_search'))
        const epochs = raw.match(/ZEN_EPOCH_\d+/g)
        process.stdout.write(
          JSON.stringify({
            protocol: format.protocol,
            variant,
            stage,
            systemBytes: Buffer.byteLength(JSON.stringify(header)),
            toolsBytes: Buffer.byteLength(tools),
            historyBytes: Buffer.byteLength(
              JSON.stringify(messages.filter((m: any) => !['system', 'developer'].includes(m.role)))
            ),
            epochs,
            identity: raw.includes('Zen AI'),
            native: JSON.stringify(header).slice(0, 90),
            tools: tools.length
          }) + '\n'
        )
        assert(
          raw.includes(marker) &&
            raw.includes('ZEN_HARD_BOUNDARY') &&
            raw.includes('Zen AI 是用户当前使用的桌面产品') &&
            raw.includes('Plan 只读') &&
            tools.length > 2
        )
        assert.deepEqual(
          epochs?.sort(),
          Array.from({ length: step + 1 }, (_, i) => 'ZEN_EPOCH_' + i)
        )
      }
      assert.deepEqual(errors, [])
      return
    }
    const { client } = runtime
    const { id } = await client.createSession('Protocol fixture', signal)
    const run = async () => {
      const handle = gateway!.open()
      try {
        return await observeTurn(
          client,
          id,
          () => smokePrompt(client, id, 'Return the local fixture reply', signal),
          signal
        )
      } finally {
        await handle.finish('success')
      }
    }
    const first = await run()
    assert.deepEqual(errors, [])
    assert.equal(first.terminal.type, 'session.execution.succeeded', JSON.stringify(first.terminal))
    assert((await client.messages(id, signal)).some(({ parts }) => parts.some(({ text }) => text === reply)))
    const sameSession = await run()
    assert.equal(sameSession.terminal.type, 'session.execution.succeeded')
    if (format.cacheKey) {
      if (format.protocol === 'responses') assert.equal(captures[0]?.cacheKey, id)
      else assert.match(captures[0]?.cacheKey ?? '', /^zen-[a-f0-9]{32}$/)
      assert.equal(captures[1]?.cacheKey, captures[0]?.cacheKey)
    } else assert(captures.every(({ cacheKey }) => cacheKey === undefined))
    if (format.protocol === 'responses') {
      refused = true
      const result = await run()
      const step = result.events.find(
        ({ type, data }) => type === 'session.step.failed' && data.finish === 'content-filter'
      )
      assert(step, 'Structured refusal did not produce a content-filter step: ' + JSON.stringify(result.events))
      assert.equal(result.terminal.type, 'session.execution.failed')
      const { info, row } = (await client.messages(id, signal)).findLast(({ row }) => row.type === 'assistant')!
      assert.equal(row.finish, 'content-filter')
      assert.equal(info.error?.name, 'provider.content-filter')
      process.stdout.write(
        'PASS responses refusal ' + JSON.stringify({ finish: row.finish, terminal: result.terminal.type }) + '\n'
      )
    }
    assert(encodings.length >= 2 && encodings.every((encoding) => encoding === 'identity'))
    assert(captures.every(({ contentEncoding }) => contentEncoding === 'identity'))
    assert.deepEqual(errors, [])
    process.stdout.write(
      'PASS provider wire ' +
        JSON.stringify({
          version: OPENCODE_VERSION,
          endpoint: format.route,
          encodings,
          loopbackRequests: captures.length,
          cacheKeySource: format.protocol === 'responses' ? 'native-session' : format.cacheKey ? 'zen-gateway' : 'none',
          cacheKeyStable: format.cacheKey,
          paidRequests: 0
        }) +
        '\n'
    )
  } finally {
    await runtime?.stop()
    gateway?.stop()
    mock.closeAllConnections()
    if (mock.listening) await new Promise<void>((resolve) => mock.close(() => resolve()))
    assert(path.dirname(path.resolve(root)) === path.resolve(os.tmpdir()) && path.basename(root).startsWith(rootPrefix))
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}

async function main() {
  const { mode, resources } = smokeArguments()
  if (mode === '--comparison') {
    for (const format of formats)
      for (const variant of ['override', 'native'] as const) await probe(format, resources, variant)
    return
  }
  assert(!mode, 'Expected only an optional resources directory')
  for (const format of formats) await probe(format, resources)
}

main().catch((error) => {
  process.stderr.write(String(error.stack ?? error) + '\n')
  process.exitCode = 1
})
