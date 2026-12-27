// pnpm smoke:opencode:attachments [packaged-resources-directory]
// Real pinned native executable, isolated HOME/config, generated fixtures, loopback mock only.
// A FAIL is intentional evidence, not an expected-failure exemption. No runtime behavior is patched.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import sharp from 'sharp'

import { type OpenCodeEvent } from '../src/main/services/agents/services/opencode/client'
import { openCodeCompactionFailure } from '../src/main/services/agents/services/opencode/compactionGuard'
import { buildOpenCodeConfig, OPENCODE_VERSION } from '../src/main/services/agents/services/opencode/config'
import type { HistoryEntry } from '../src/main/services/agents/services/opencode/protocol'
import { newOpenCodeMessageId } from '../src/main/services/agents/services/opencode/turnInput'
import { executionTerminal, smokeArguments, startSmokeRuntime } from './opencode-smoke-support'

export const IMAGE_LIMIT = 5 * 1024 * 1024
const EVENT_LIMIT = 64 * 1024 * 1024
const TEMP_PREFIX = 'zen-opencode-attachments-'
const MODEL = 'local-only'
const PDF_MODEL = 'local-pdf'
// A generated empty one-page Standard Security PDF with a nonempty user password.
const LOCKED_PDF = Buffer.from(
  'JVBERi0xLjQKMSAwIG9iago8PCAvVHlwZSAvQ2F0YWxvZyAvUGFnZXMgMiAwIFIgPj4KZW5kb2JqCjIgMCBvYmoKPDwgL1R5cGUg' +
    'L1BhZ2VzIC9LaWRzIFszIDAgUl0gL0NvdW50IDEgPj4KZW5kb2JqCjMgMCBvYmoKPDwgL1R5cGUgL1BhZ2UgL1BhcmVudCAyIDAg' +
    'UiAvTWVkaWFCb3ggWzAgMCAzMDAgMzAwXSA+PgplbmRvYmoKNCAwIG9iago8PCAvRmlsdGVyIC9TdGFuZGFyZCAvViAxIC9SIDIg' +
    'L08gPGI4MDhlZWMxYWY0ZjUwNWQyNjc3MTJmNzU2YWUxMDgzNWE2MTUwZjVhMTE3Mjk2ZDU0OWIyZDA3ZWMyZDJjMDA+IC9VIDw2' +
    'NTg0MDhhODIwNTkxMGY3NjA0Yzk5MjI2ZmY3ZTFhMmNkMGJmYTMxMzlhMjM1YzA5ZTVjM2U5ZDhmZTcyM2FjPiAvUCAtNCA+Pgpl' +
    'bmRvYmoKeHJlZgowIDUKMDAwMDAwMDAwMCA2NTUzNSBmIAowMDAwMDAwMDA5IDAwMDAwIG4gCjAwMDAwMDAwNTggMDAwMDAgbiAK' +
    'MDAwMDAwMDExNSAwMDAwMCBuIAowMDAwMDAwMTg2IDAwMDAwIG4gCnRyYWlsZXIKPDwgL1NpemUgNSAvUm9vdCAxIDAgUiAvRW5j' +
    'cnlwdCA0IDAgUiAvSUQgWzxlYWMyYzIzZGYzZDFiMTU2NmQxNzk2YzgyZDYyODgxZD4gPGVhYzJjMjNkZjNkMWIxNTY2ZDE3OTZj' +
    'ODJkNjI4ODFkPl0gPj4Kc3RhcnR4cmVmCjM4MQolJUVPRgo=',
  'base64'
)
type Attachment = { data: string; mime: string }
type AttachmentHistory = HistoryEntry['row'] & { files?: Attachment[] }
type Audit = { kind: 'summary' | 'turn'; bytes: number; body: Record<string, any> }

// Independent observer: lets us distinguish native delivery from the product client's frame guard.
// Bounded, fragmentation-safe, handles CRLF split across chunks, and releases every stream in finally.
export async function* decodeEvents(chunks: AsyncIterable<Uint8Array>, limit = EVENT_LIMIT) {
  const parts: Uint8Array[] = []
  let size = 0
  let lf = 0
  let cr = false
  for await (const chunk of chunks) {
    let start = 0
    for (let i = 0; i < chunk.length; i++) {
      const b = chunk[i]
      if (b === 10 && lf) {
        const end = i + 1
        const bytes = size + end - start - lf - (cr ? 2 : 1)
        if (bytes > limit) throw new Error('Observer event frame exceeded ' + limit + ' bytes')
        parts.push(chunk.subarray(start, end))
        const frame = Buffer.concat(parts).toString('utf8', 0, bytes)
        const data = frame
          .split(/\r?\n/)
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).trimStart())
          .join('\n')
        size = 0
        parts.length = 0
        lf = 0
        cr = false
        start = end
        if (data && data !== '[DONE]') yield { event: JSON.parse(data) as OpenCodeEvent, bytes }
        continue
      }
      if (b === 10) lf = cr ? 2 : 1
      else if (b !== 13 || cr) lf = 0
      cr = b === 13
      if (size + i + 1 - start - lf - Number(cr) > limit)
        throw new Error('Observer event frame exceeded ' + limit + ' bytes')
    }
    if (start < chunk.length) {
      parts.push(chunk.subarray(start))
      size += chunk.length - start
    }
  }
  if (size > limit) throw new Error('Observer event frame exceeded ' + limit + ' bytes')
  if (size && Buffer.concat(parts).toString('utf8').trim())
    throw new Error('Observer event stream ended with an incomplete frame')
}

export function hasCompletedSummary(
  messages: Array<{ row: Pick<HistoryEntry['row'], 'type' | 'status' | 'summary' | 'error'> }>
) {
  return messages.some(
    ({ row }) => row.type === 'compaction' && row.status === 'completed' && !row.error && row.summary?.trim()
  )
}

export function assertTextOnlySummary(body: unknown) {
  const serialized = JSON.stringify(body)
  assert(!serialized.includes(';base64,'), 'Compaction request leaked a base64 data URL')
  assert(!/"(?:image_url|file_data|data)"\s*:/.test(serialized), 'Compaction request contains media fields')
  assert(!/[A-Za-z0-9+/]{1024}/.test(serialized), 'Compaction request contains a base64-sized opaque run')
}

export function assertScopedTemp(root: string) {
  assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()), 'Unexpected cleanup parent')
  assert(path.basename(root).startsWith(TEMP_PREFIX), 'Unexpected cleanup basename')
}

// One-page structurally valid PDF with a large uncompressed content stream; no parser/download dependency.
export function makePdf(bytes = 9_900_000) {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R >>',
    `<< /Length ${bytes} >>\nstream\n${' '.repeat(bytes - 4)}q\nQ\nendstream`
  ]
  let pdf = '%PDF-1.4\n'
  const offsets = [0]
  for (const [index, object] of objects.entries()) {
    offsets.push(Buffer.byteLength(pdf))
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`
  }
  const start = Buffer.byteLength(pdf)
  pdf += `xref\n0 5\n0000000000 65535 f \n${offsets
    .slice(1)
    .map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`)
    .join('')}trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`
  return Buffer.from(pdf)
}

async function imageInfo(url: string) {
  const match = /^data:(image\/[^;]+);base64,(.*)$/s.exec(url)
  assert(match, 'Expected a native base64 image')
  const metadata = await sharp(Buffer.from(match[2], 'base64')).metadata()
  return { mime: match[1], base64Bytes: Buffer.byteLength(match[2]), width: metadata.width, height: metadata.height }
}

async function assertResized(url: string) {
  const info = await imageInfo(url)
  assert(info.width > 0 && info.width <= 2000 && info.height > 0 && info.height <= 2000, JSON.stringify(info))
  assert(info.base64Bytes <= IMAGE_LIMIT, JSON.stringify(info))
  return info
}

function imageUrls(body: Audit['body']) {
  return body.messages.flatMap((message: any) =>
    Array.isArray(message.content)
      ? message.content.filter((part: any) => part.type === 'image_url').map((part: any) => part.image_url.url)
      : []
  ) as string[]
}

async function main() {
  const { smokeGateway } = await import('./opencode-smoke-support')
  const { mode: argument, resources } = smokeArguments()
  assert.equal(argument, undefined, 'Usage: pnpm smoke:opencode:attachments [resources]')
  const root = await mkdtemp(path.join(os.tmpdir(), TEMP_PREFIX))
  const workspace = path.join(root, 'workspace')
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(new Error('Attachment smoke exceeded 180 seconds')), 180_000)
  const audits: Audit[] = []
  const unexpectedRoutes: string[] = []
  const results: Array<{ name: string; status: 'PASS' | 'FAIL'; detail: unknown }> = []
  let mode: 'normal' | 'read-pdf' | 'fail-summary' = 'normal'
  let summaryReply = '## Objective\nLOCAL_SUMMARY_CHECKPOINT'
  const pdfPath = path.join(workspace, 'large-9.9MB.pdf')
  const mock = createServer((req, res) => {
    void (async () => {
      if (req.url !== '/v1/chat/completions' || req.method !== 'POST') {
        unexpectedRoutes.push(`${req.method} ${req.url}`)
        res.writeHead(404).end()
        return
      }
      assert.equal(req.headers.authorization, 'Bearer local-placeholder')
      assert.equal(req.headers['x-zen-task-id'], 'attachment-smoke')
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk)
      const raw = Buffer.concat(chunks)
      const body = JSON.parse(raw.toString())
      assert([MODEL, PDF_MODEL].includes(body.model))
      const serialized = JSON.stringify(body.messages)
      const summary =
        serialized.includes('You MUST summarize the conversation above') ||
        serialized.includes('Update the existing checkpoint')
      audits.push({ kind: summary ? 'summary' : 'turn', bytes: raw.length, body })
      if (summary && mode === 'fail-summary') {
        res
          .writeHead(400, { 'Content-Type': 'application/json' })
          .end(JSON.stringify({ error: { message: 'LOCAL_COMPACTION_FAILURE', type: 'invalid_request_error' } }))
        return
      }
      const tool = mode === 'read-pdf' && !summary && !body.messages.some((message: any) => message.role === 'tool')
      const delta = tool
        ? {
            tool_calls: [
              {
                index: 0,
                id: 'call_local_read_pdf',
                type: 'function',
                function: { name: 'read', arguments: JSON.stringify({ path: pdfPath }) }
              }
            ]
          }
        : { content: summary ? summaryReply : 'LOCAL_MOCK_REPLY' }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      const chunk = (value: unknown) => res.write(`data: ${JSON.stringify(value)}\n\n`)
      const base = { id: 'chatcmpl_local', object: 'chat.completion.chunk', created: 1, model: MODEL }
      chunk({ ...base, choices: [{ index: 0, delta, finish_reason: null }] })
      chunk({
        ...base,
        choices: [{ index: 0, delta: {}, finish_reason: tool ? 'tool_calls' : 'stop' }],
        usage: { prompt_tokens: 2000, completion_tokens: 20, total_tokens: 2020 }
      })
      res.end('data: [DONE]\n\n')
    })().catch((error) => {
      unexpectedRoutes.push(`Mock failure: ${error.message}`)
      if (!res.headersSent) res.writeHead(500)
      res.end()
    })
  })
  let gateway: Awaited<ReturnType<typeof smokeGateway>> | undefined
  let runtime: Awaited<ReturnType<typeof startSmokeRuntime>> | undefined
  const check = async (name: string, run: () => Promise<unknown>) => {
    try {
      const detail = await run()
      results.push({ name, status: 'PASS', detail })
      process.stdout.write(`PASS ${name}: ${JSON.stringify(detail)}\n`)
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      results.push({ name, status: 'FAIL', detail })
      process.stderr.write(`FAIL ${name}: ${detail}\n`)
      process.exitCode = 1
    }
  }
  try {
    await mkdir(workspace, { recursive: true })
    mock.listen(0, '127.0.0.1')
    await once(mock, 'listening')
    const port = (mock.address() as { port: number }).port
    const config = buildOpenCodeConfig({
      session: {
        id: 'attachment-smoke',
        accessible_paths: [workspace],
        configuration: { permission_mode: 'default' }
      } as Parameters<typeof buildOpenCodeConfig>[0]['session'],
      provider: {
        id: 'attachment-smoke',
        type: 'new-api',
        apiKey: 'local-placeholder',
        apiHost: `http://127.0.0.1:${port}/v1`,
        models: [{ id: MODEL, name: 'Local mock', contextWindowTokens: 128_000, maxOutputTokens: 16_000 }]
      } as Parameters<typeof buildOpenCodeConfig>[0]['provider'],
      modelId: MODEL,
      skillPaths: [],
      api: { host: '127.0.0.1', port, apiKey: 'fixture-application-secret' }
    })
    // The attachment harness has no MCP fixture. Its native read is the only tool it requests.
    config.mcp = undefined
    const provider = config.providers['zen-selected']
    const pdfModel = provider.models[MODEL]
    provider.models[PDF_MODEL] = {
      ...pdfModel,
      modelID: PDF_MODEL,
      capabilities: { ...pdfModel.capabilities, input: ['text', 'image', 'pdf'] }
    }
    gateway = await smokeGateway(config, controller.signal)
    gateway.setOperation('attachment-smoke')
    runtime = await startSmokeRuntime({ root, workspace, resources, config: gateway.wire, signal: controller.signal })
    const { client, address, binary, password } = runtime
    process.stdout.write(`NATIVE ${OPENCODE_VERSION} ${binary}\n`)
    const headers = {
      Authorization: `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`,
      Accept: 'text/event-stream'
    }
    const session = async (title: string) => (await client.createSession(title, controller.signal)).id
    const history = (id: string) => client.messages(id, controller.signal)
    const compact = (id: string) =>
      client.request(`/api/session/${id}/compact`, 'POST', { id: newOpenCodeMessageId() }, controller.signal)
    const pdfAttachment = (event: OpenCodeEvent) =>
      event.type === 'session.tool.success' &&
      event.data.content?.find((file: any) => file.type === 'file' && file.mime === 'application/pdf')
    const observed = async (id: string, submit: () => Promise<unknown>, productObserver = false) => {
      const local = new AbortController()
      const timer = setTimeout(() => local.abort(new Error('Native operation exceeded 35 seconds')), 35000)
      const signal = AbortSignal.any([local.signal, controller.signal])
      const stream = await fetch(`${address}/api/event`, { headers, signal })
      assert(
        stream.ok && stream.body && stream.headers.get('content-type')?.startsWith('text/event-stream'),
        'Native observer handshake failed'
      )
      const reader = stream.body.getReader()
      async function* chunks() {
        while (true) {
          const next = await reader.read()
          if (next.done) return
          yield next.value
        }
      }
      const iterator = decodeEvents(chunks())
      let productError: string | undefined
      let productSawPdf = false
      let productTask: Promise<void> | undefined
      let maxEventBytes = 0
      const events: OpenCodeEvent[] = []
      let completedPdfBytes = 0
      try {
        await iterator.next() // native server.connected handshake precedes submission
        if (productObserver) {
          const productIterator = client.events(signal)
          await productIterator.next()
          productTask = (async () => {
            try {
              for await (const event of productIterator) {
                if (event.data.sessionID === id && pdfAttachment(event)) productSawPdf = true
              }
            } catch (error) {
              if (!signal.aborted) productError = error instanceof Error ? error.message : String(error)
            }
          })()
        }
        const consume = (async () => {
          for await (const { event, bytes } of iterator) {
            if (event.data.sessionID !== id) continue
            maxEventBytes = Math.max(maxEventBytes, bytes)
            const pdf = pdfAttachment(event)
            if (pdf) completedPdfBytes = Buffer.from(pdf.uri.split(',')[1], 'base64').length
            // Keep only terminal/compaction events, without attachment bodies.
            if (executionTerminal(event) || event.type.startsWith('session.compaction.')) events.push(event)
            if (executionTerminal(event)) return
          }
          throw new Error('Native event stream ended before completion')
        })()
        gateway!.open()
        await Promise.all([consume, submit()])
        await client.waitForIdle(id, signal)
        if (productObserver && completedPdfBytes) {
          const deadline = Date.now() + 3000
          while (!productSawPdf && !productError && Date.now() < deadline)
            await new Promise((resolve) => setTimeout(resolve, 10))
        }
        return { maxEventBytes, completedPdfBytes, events, productError, productSawPdf }
      } finally {
        await gateway!.finishTurn()
        clearTimeout(timer)
        local.abort()
        await reader.cancel().catch(() => undefined)
        await iterator.return(undefined).catch(() => undefined)
        await productTask
      }
    }
    const turn = async (
      id: string,
      text: string,
      files: Array<{ uri: string; name: string }> = [],
      productObserver = false
    ) => {
      const result = await observed(
        id,
        () => client.prompt(id, { id: newOpenCodeMessageId(), text, files }, controller.signal),
        productObserver
      )
      assert.equal(result.events.at(-1)?.type, 'session.execution.succeeded', JSON.stringify(result.events))
      const messages = await history(id)
      assert(
        messages.some((message) => message.parts.some((part) => part.text === 'LOCAL_MOCK_REPLY')),
        'Native reply missing'
      )
      return result
    }
    // Deterministic high-entropy pixels exercise both dimension and encoded-byte limits.
    const width = 2600,
      height = 2200
    const pixels = Buffer.alloc(width * height * 3)
    let seed = 0x12345678
    for (let index = 0; index < pixels.length; index++) {
      seed ^= seed << 13
      seed ^= seed >>> 17
      seed ^= seed << 5
      pixels[index] = seed & 255
    }
    const png = await sharp(pixels, { raw: { width, height, channels: 3 } })
      .png()
      .toBuffer()
    const jpeg = await sharp(pixels, { raw: { width, height, channels: 3 } })
      .jpeg({ quality: 100, chromaSubsampling: '4:4:4' })
      .toBuffer()
    const pngPath = path.join(workspace, 'oversized.png')
    const jpegPath = path.join(workspace, 'oversized.jpg')
    const textPath = path.join(workspace, 'notes.txt')
    const pdf = makePdf()
    await Promise.all([
      writeFile(pngPath, png),
      writeFile(jpegPath, jpeg),
      writeFile(pdfPath, pdf),
      writeFile(textPath, 'MULTI_FILE_TEXT_SENTINEL')
    ])
    const file = (filePath: string) => ({ name: path.basename(filePath), uri: pathToFileURL(filePath).href })
    await check('password-protected PDF becomes a text notice and the session stays healthy', async () => {
      const locked = path.join(workspace, 'password-protected.pdf')
      await writeFile(locked, LOCKED_PDF)
      const id = await session('Encrypted PDF')
      await client.switchModel(id, { providerID: 'zen-selected', id: PDF_MODEL }, controller.signal)
      const start = audits.length
      const result = await turn(id, 'Inspect the encrypted file', [file(locked)])
      const request = JSON.stringify(audits.slice(start).map(({ body }) => body.messages))
      assert.match(request, /the PDF is password protected/i)
      assert(!request.includes(LOCKED_PDF.toString('base64')))
      assert(!result.events.some(({ type }) => type.startsWith('session.compaction.')))
      await turn(id, 'Follow up without the encrypted PDF')
      return {
        notice: 'the PDF is password protected',
        mediaSent: false,
        compactionFailure: false,
        nextTurnSucceeded: true
      }
    })
    for (const [name, source, mime, input] of [
      ['PNG file URL', png, 'image/png', file(pngPath)],
      [
        'JPEG data URL',
        jpeg,
        'image/jpeg',
        {
          name: 'oversized.jpg',
          uri: `data:image/jpeg;base64,${jpeg.toString('base64')}`
        }
      ]
    ] as const) {
      await check(`oversized ${name}`, async () => {
        assert(source.toString('base64').length > IMAGE_LIMIT, 'Fixture must exceed encoded limit')
        assert(source.length <= 20 * 1024 * 1024, 'Fixture must fit the native input cap before resize')
        const id = await session(name)
        const start = audits.length
        await turn(id, `Inspect ${mime}`, [input])
        const urls = audits.slice(start).flatMap((audit) => imageUrls(audit.body))
        assert.equal(urls.length, 1, 'Model must receive exactly one image')
        const output = await assertResized(urls[0])
        const saved = (await history(id)).flatMap(({ row }) => (row as AttachmentHistory).files ?? [])[0]
        assert(saved, 'Normalized file not persisted')
        await assertResized(`data:${saved.mime};base64,${saved.data}`)
        return {
          inputBytes: source.length,
          inputBase64Bytes: source.toString('base64').length,
          inputDimensions: `${width}x${height}`,
          output
        }
      })
    }
    await check('multi-file PNG + JPEG + text', async () => {
      const id = await session('Multi-file')
      const start = audits.length
      await turn(id, 'Inspect all files', [file(pngPath), file(jpegPath), file(textPath)])
      const requests = audits.slice(start)
      const urls = requests.flatMap((audit) => imageUrls(audit.body))
      assert.equal(urls.length, 2)
      assert(JSON.stringify(requests.map((audit) => audit.body.messages)).includes('MULTI_FILE_TEXT_SENTINEL'))
      return {
        images: await Promise.all(urls.map(assertResized)),
        textRetained: true,
        requestBytes: requests.map((audit) => audit.bytes)
      }
    })
    await check('native cropped media keeps the stored images and completes the turn', async () => {
      const inputs = await Promise.all(
        Array.from({ length: 6 }, async (_, index) => {
          const name = path.join(workspace, 'budget-image-' + index + '.jpg')
          await writeFile(name, jpeg)
          return file(name)
        })
      )
      const id = await session('Media budget')
      const start = audits.length
      const result = await turn(id, 'Inspect the six images within the provider budget', inputs)
      const request = audits.slice(start).find(({ kind }) => kind === 'turn')!
      const retained = imageUrls(request.body)
      const retainedBytes = retained.reduce((sum, uri) => sum + uri.slice(uri.indexOf(',') + 1).length, 0)
      assert(retained.length > 0 && retained.length < inputs.length)
      assert(retainedBytes <= 15 * 1024 * 1024)
      assert.match(JSON.stringify(request.body.messages), /This image was removed to reduce the request size/)
      const saved = (await history(id)).find(({ row }) => row.type === 'user')?.row as AttachmentHistory
      assert.equal(saved.files?.length, 6)
      assert(!result.events.some(({ type }) => type.startsWith('session.compaction.')))
      return { stored: inputs.length, retained: retained.length, retainedBytes, compactionFailure: false }
    })
    const pdfSession = await session('Native PDF read and compaction')
    let pdfObservation: Awaited<ReturnType<typeof observed>> | undefined
    await check('native 9.9MB PDF read and large event', async () => {
      mode = 'read-pdf'
      const start = audits.length
      try {
        pdfObservation = await turn(pdfSession, `READ_LARGE_PDF ${pdfPath}`, [], true)
        assert.equal(pdfObservation.completedPdfBytes, pdf.length, 'Native tool did not attach the complete PDF')
        assert(pdfObservation.maxEventBytes > 8_000_000, 'Expected a PDF event larger than the old client guard')
        const providerRequests = audits.slice(start)
        const providerMessages = JSON.stringify(providerRequests.map((audit) => audit.body.messages))
        const unsupportedPdfNotice = providerMessages.includes('this model does not support pdf input')
        assert(unsupportedPdfNotice, 'Expected native PDF unsupported-input notice for the product image-only model')
        assert(
          !providerMessages.includes('data:application/pdf;base64,'),
          'Unsupported PDF was sent to an image-only provider'
        )
        return {
          fixtureBytes: pdf.length,
          ...pdfObservation,
          unsupportedPdfNotice,
          note: 'PDF is not resized; native emits the complete base64 attachment. UI rendering is outside this harness.'
        }
      } finally {
        mode = 'normal'
      }
    })
    await check('product client consumes native large PDF event', async () => {
      assert(pdfObservation, 'Native PDF operation did not complete')
      assert(!pdfObservation.productError, pdfObservation.productError)
      assert(pdfObservation.productSawPdf, 'Product client did not consume the PDF attachment event')
      return { productSawPdf: true, uiRenderingTested: false }
    })
    await check('native compaction strips base64 and retains recent turns / paths', async () => {
      // Force media into the old head while leaving short recent turns eligible for the 8000-token tail.
      await turn(pdfSession, 'OLD_IMAGE_FOR_SUMMARY', [file(pngPath)])
      for (const text of ['RECENT_TURN_ONE exact decision purple', `RECENT_TURN_TWO keep path ${textPath}`]) {
        await turn(pdfSession, text)
      }
      const before = await history(pdfSession)
      const start = audits.length
      summaryReply = `## Objective\nLOCAL_SUMMARY_CHECKPOINT\nRECENT_TURN_ONE exact decision purple\nRelevant files: ${pdfPath}\n${pngPath}`
      const result = await observed(pdfSession, () => compact(pdfSession))
      const summaries = audits.slice(start).filter((audit) => audit.kind === 'summary')
      assert.equal(summaries.length, 1, 'Expected exactly one summary model request')
      assertTextOnlySummary(summaries[0].body)
      const serialized = JSON.stringify(summaries[0].body)
      assert(
        serialized.includes('large-9.9MB.pdf') && serialized.includes('oversized.png'),
        'Summary input lost file paths/names'
      )
      assert(serialized.includes('[Attached application/pdf:'), 'Tool PDF attachment descriptor lost')
      assert(
        result.events.some((event) => event.type === 'session.compaction.ended'),
        'Successful compaction event missing'
      )
      const after = await history(pdfSession)
      assert(hasCompletedSummary(after), 'Finished error-free summary checkpoint missing')
      assert(
        before.every((message) => after.some((item) => item.info.id === message.info.id)),
        'Compaction deleted stored history'
      )
      assert(
        after.some(({ row }) => row.type === 'compaction' && row.status === 'completed'),
        'Retained-tail checkpoint missing'
      )
      const nextStart = audits.length
      await turn(pdfSession, 'AFTER_COMPACTION')
      const next = JSON.stringify(audits.slice(nextStart).map((audit) => audit.body.messages))
      assert(next.includes('LOCAL_SUMMARY_CHECKPOINT'))
      assert(serialized.includes('RECENT_TURN_ONE'), 'Summary input lost the earlier decision')
      assert(
        /<recent-context>[\s\S]*RECENT_TURN_TWO/.test(next),
        'Latest exchange missing from the retained native tail'
      )
      assert(
        next.includes('RECENT_TURN_ONE') && next.includes('RECENT_TURN_TWO'),
        'Next model request lost recent turns'
      )
      assert(
        next.includes('notes.txt') && next.includes('large-9.9MB.pdf'),
        'Next model request lost file path context'
      )
      return {
        summaryBytes: summaries[0].bytes,
        base64Absent: true,
        recentTurnsRetained: true,
        originalHistoryRetained: true,
        events: result.events.map((event) => event.type)
      }
    })
    await check('failed native compaction never reports success / hides history', async () => {
      const id = await session('Failed compaction')
      await turn(id, 'FAILURE_HISTORY_SENTINEL')
      const start = audits.length
      mode = 'fail-summary'
      let result: Awaited<ReturnType<typeof observed>>
      try {
        result = await observed(id, () => compact(id))
      } finally {
        mode = 'normal'
      }
      assert(
        audits.slice(start).some((audit) => audit.kind === 'summary'),
        'Failure mock was not exercised'
      )
      const messages = await history(id)
      assert(!hasCompletedSummary(messages), 'Failed summary falsely accepted as a completed checkpoint')
      const failed = messages.find(({ row }) => row.type === 'compaction' && row.status === 'failed' && row.error)
      assert(failed, 'Failed summary did not persist its error')
      assert(
        !result.events.some((event) => event.type === 'session.compaction.ended'),
        'Failed compaction emitted success'
      )
      assert(
        result.events.some((event) => event.type === 'session.compaction.failed'),
        'Failed compaction emitted no error'
      )
      const nextStart = audits.length
      await turn(id, 'CONTINUE_AFTER_FAILED_COMPACTION')
      assert(
        JSON.stringify(audits.slice(nextStart).map((audit) => audit.body.messages)).includes(
          'FAILURE_HISTORY_SENTINEL'
        ),
        'Failed compaction hid original context'
      )
      return {
        checkpointStatus: failed.row.status,
        error: failed.row.error?.type,
        successEventAbsent: true,
        historyStillSent: true
      }
    })
    await check('empty native compaction is discarded without losing original context', async () => {
      const id = await session('Empty compaction guard')
      await turn(id, 'EMPTY_SUMMARY_ORIGINAL_SENTINEL')
      summaryReply = ''
      try {
        await observed(id, () => compact(id))
      } finally {
        summaryReply = '## Objective\nLOCAL_SUMMARY_CHECKPOINT'
      }
      const after = await history(id)
      assert(openCodeCompactionFailure(after), 'Expected native empty-summary failure')
      assert(after.some(({ parts }) => parts.some((part) => part.text === 'EMPTY_SUMMARY_ORIGINAL_SENTINEL')))
      const start = audits.length
      await turn(id, 'CONTINUE_AFTER_EMPTY_SUMMARY')
      assert(
        JSON.stringify(audits.slice(start).map((audit) => audit.body.messages)).includes(
          'EMPTY_SUMMARY_ORIGINAL_SENTINEL'
        ),
        'Guard failed to restore original context for the next request'
      )
      return { nativeEmptyCheckpointDetected: true, originalContextRestored: true, paidRequests: 0 }
    })
    await check('loopback mock / native still healthy', async () => {
      assert.deepEqual(unexpectedRoutes, [])
      assert.equal((await client.request<{ version: string }>('/api/info')).version, OPENCODE_VERSION)
      return { mockRequests: audits.length, paidRequests: 0, provider: 'loopback-only', unexpectedRoutes }
    })
    process.stdout.write(
      `RESULT ${JSON.stringify({ version: OPENCODE_VERSION, results, mockRequests: audits.length, paidRequests: 0 })}\n`
    )
  } finally {
    clearTimeout(timeout)
    controller.abort()
    await runtime?.stop()
    gateway?.stop()
    mock.closeAllConnections()
    if (mock.listening) await new Promise<void>((resolve) => mock.close(() => resolve()))
    assertScopedTemp(root)
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    process.stdout.write(`CLEANUP ${root}\n`)
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`)
    process.exitCode = 1
  })
}
