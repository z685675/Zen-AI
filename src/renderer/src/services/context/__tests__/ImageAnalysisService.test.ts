import { migrateOcr232 } from '@renderer/store/migrateOcr'
import type { Model, OcrProvider, SupportedOcrFile } from '@renderer/types'
import type { ImageMessageBlock, Message } from '@renderer/types/newMessage'
import * as blocks from '@renderer/utils/messageUtils/find'
import type { ModelMessage } from 'ai'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { convertMessagesForCheckpoint, persistMessagesAsContextResources } from '../../ApiService'
import { verifyImageCoverage } from '../ContextAttachmentExcerptService'
import { manageConversationContext } from '../ContextCompactionService'
import * as resources from '../ContextResourceService'
import { cleanChatOcr, ImageAnalysisOperation, ocrCacheKey, parseDescriptions } from '../ImageAnalysisService'

const images = Array.from(
  { length: 24 },
  (_, i) =>
    ({
      id: 'block' + i,
      type: 'image',
      file: { id: 'file' + i, origin_name: 'image' + i + '.png', size: 10, type: 'image', ext: '.png' }
    }) as ImageMessageBlock
)
const messages = [{ id: 'user', role: 'user', blocks: images.map((b) => b.id) } as Message]
const provider = (id: string): OcrProvider => ({ id, name: id, capabilities: { image: true } })
const recognize = vi.fn(async () => ({ text: 'ocr' }))
const thumb = vi.fn(async () => 'small-webp')
const cancel = vi.fn(async () => {})
let failure: 'reject' | 'omit' | undefined
const visual = vi.fn(async (content: ModelMessage[]) => {
  const numbers = Array.from(JSON.stringify(content).matchAll(/Image (\d+):/g), (match) => Number(match[1]))
  if (numbers[0] === 1 && failure === 'reject') throw new Error('vision rejected')
  if (numbers[0] === 1 && failure === 'omit') return '<<<IMAGE:1>>>first'
  if (numbers[0] === 1) await new Promise((resolve) => setTimeout(resolve, 15))
  return numbers
    .reverse()
    .map((i) => '<<<IMAGE:' + i + '>>>fact-' + i + '!')
    .join('\n')
})
const ops: ImageAnalysisOperation[] = []
function operation(engine = 'tesseract', vision = true, signal?: AbortSignal) {
  const op = new ImageAnalysisOperation('job', 'topic', provider(engine), vision ? 'vision' : undefined, visual, signal)
  ops.push(op)
  return op
}
beforeEach(() => {
  vi.clearAllMocks()
  failure = undefined
  recognize.mockReset().mockResolvedValue({ text: 'ocr' })
  const data = new Map()
  vi.stubGlobal('keyv', {
    set: (k: string, v: unknown) => data.set(k, v),
    get: (k: string) => data.get(k),
    remove: (k: string) => data.delete(k)
  })
  vi.stubGlobal('api', {
    ocr: {
      ocr: recognize,
      capabilities: async () => ({ providers: ['system', 'tesseract', 'ovocr'], languages: [] }),
      cancel
    },
    file: { chatThumbnail: thumb }
  })
  vi.spyOn(blocks, 'findImageBlocks').mockReturnValue(images)
  vi.spyOn(blocks, 'findFileBlocks').mockReturnValue([])
  vi.spyOn(blocks, 'getContentWithTools').mockReturnValue('compare all')
  vi.spyOn(resources, 'findAnyCachedContextResource').mockResolvedValue(undefined)
  vi.spyOn(resources, 'listContextResources').mockResolvedValue([])
  vi.spyOn(resources, 'saveCachedTextContextResource').mockResolvedValue({ cacheHit: false, resource: {} as never })
  vi.spyOn(resources, 'saveTextContextResource').mockResolvedValue({} as never)
})
afterEach(() => {
  for (const op of ops.splice(0)) op.close()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})
async function roundTrip(op: ImageAnalysisOperation) {
  const modelMessages: ModelMessage[] = [
    { role: 'user', content: images.map((block) => ({ type: 'image', image: block.id })) }
  ]
  return manageConversationContext({
    topicId: 'topic',
    uiMessages: messages,
    modelMessages,
    convert: async (source) => (source.length ? modelMessages : []),
    budget: {
      contextWindowTokens: 128000,
      safeInputTokens: 96000,
      maxOutputTokens: 8192,
      safetyRatio: 0.9,
      fixedInputTokens: 0,
      compactionTriggerTokens: 80000,
      compactionTargetTokens: 48000,
      source: 'fallback',
      confidence: 'low'
    },
    convertForCheckpoint: (source) => convertMessagesForCheckpoint(source, {} as Model, 'topic', op),
    imagePolicy: await op.policyKey(),
    pendingImageIds: () => images.map((b) => b.id),
    imageCoverage: () => [...op.coverage.values()],
    generate: async () => 'This model ignored all the requested image facts.',
    signal: op.signal
  })
}

it('compacts one 24-image submission into ordered evidence, without slow OCR on retry or persistence', async () => {
  const op = operation()
  const result = await roundTrip(op)
  await persistMessagesAsContextResources('topic', messages, op)
  await op.analyze('user', images)
  expect(result.action).toBe('checkpoint-created')
  expect((await roundTrip(op)).action).toBe('checkpoint-reused')
  expect((await op.read(images[0].file as SupportedOcrFile, 'user')).text).toBe('fact-1!')
  expect(result.checkpoint?.imageCoverage?.map((e) => e.status)).toEqual(Array(24).fill('visual-success'))
  expect(JSON.stringify(result.messages).match(/fact-\d+!/g)).toEqual(images.map((_, i) => 'fact-' + (i + 1) + '!'))
  expect(thumb).toHaveBeenCalledTimes(24)
  expect(visual).toHaveBeenCalledTimes(4)
  expect(recognize).not.toHaveBeenCalled()
  expect(resources.saveCachedTextContextResource).toHaveBeenCalledTimes(24)
})

it('reports exactly the failed batch, never caches placeholders or repeats empty fallback', async () => {
  failure = 'reject'
  for (let i = 0; i < 6; i++) recognize.mockResolvedValueOnce({ text: '' })
  const op = operation()
  await expect(roundTrip(op)).rejects.toThrow('1、2、3、4、5、6 张')
  expect([...op.coverage.values()].filter((e) => e.status === 'no-text').map((e) => e.index)).toEqual([
    1, 2, 3, 4, 5, 6
  ])
  await persistMessagesAsContextResources('topic', messages, op)
  await op.analyze('user', images)
  expect(recognize).toHaveBeenCalledTimes(6)
  expect(resources.saveCachedTextContextResource).toHaveBeenCalledTimes(18)
})
it('recovers only omitted numbers with slow OCR and never saves a synthetic description', async () => {
  failure = 'omit'
  const op = operation()
  await roundTrip(op)
  expect(recognize).toHaveBeenCalledTimes(5)
  expect(resources.saveCachedTextContextResource).toHaveBeenCalledTimes(24)
  expect([...op.coverage.values()].filter((e) => e.status === 'ocr-success').map((e) => e.index)).toEqual([
    2, 3, 4, 5, 6
  ])
})
it('retains local fallback time after a late visual failure within the same overall deadline', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  const start = Date.now()
  const op = operation('tesseract')
  visual.mockImplementationOnce(async () => {
    vi.setSystemTime(start + 30_000)
    return ''
  })
  await op.analyze('late', images.slice(0, 1))
  expect(recognize).toHaveBeenCalledTimes(1)
  expect(recognize).toHaveBeenCalledWith(
    expect.anything(),
    expect.anything(),
    expect.objectContaining({ deadline: start + 42_000 })
  )
  expect(op.coverage.get('block0')?.status).toBe('ocr-success')
})
it('normalizes inline images before sending a visual batch', async () => {
  const op = operation()
  const url = 'data:image/jpeg;base64,QUJD'
  await op.analyze('inline', [{ ...images[0], file: undefined, url }])
  expect(thumb).toHaveBeenCalledWith(url)
  const body = JSON.stringify(visual.mock.calls[0][0])
  expect(body).toContain('small-webp')
  expect(body).not.toContain(url)
})
it('fails closed when all non-visual OCR results are empty', async () => {
  recognize.mockResolvedValue({ text: '' })
  const op = operation('system', false)
  await expect(roundTrip(op)).rejects.toThrow('图片分析未完成')
  await persistMessagesAsContextResources('topic', messages, op)
  expect(recognize).toHaveBeenCalledTimes(24)
  expect(resources.saveCachedTextContextResource).not.toHaveBeenCalled()
})
it('merges system OCR and vision for every image', async () => {
  const op = operation('system')
  await roundTrip(op)
  expect(recognize).toHaveBeenCalledTimes(24)
  expect([...op.coverage.values()].every((item) => item.status === 'both-success')).toBe(true)
})
it('does not dispatch OCR after local deadline or retry timed-out images in persistence', async () => {
  vi.useFakeTimers()
  const op = operation('tesseract', false)
  recognize.mockImplementationOnce(() => new Promise(() => {})).mockImplementationOnce(() => new Promise(() => {}))
  const work = op.analyze('user', images)
  // SHA-256 is asynchronous outside the fake timer clock.
  await vi.waitUntil(() => recognize.mock.calls.length === 1)
  await vi.advanceTimersByTimeAsync(12000)
  await vi.waitUntil(() => recognize.mock.calls.length === 2)
  await vi.advanceTimersByTimeAsync(8001)
  await work
  await persistMessagesAsContextResources('topic', messages, op)
  await op.analyze('user', images)
  expect(recognize).toHaveBeenCalledTimes(2)
  expect(cancel).toHaveBeenCalledTimes(2)
  expect(() => verifyImageCoverage([...op.coverage.values()])).toThrow('图片分析未完成')
})
it('aborts an operation and never dispatches the next visual batch', async () => {
  const controller = new AbortController()
  const op = operation('system', true, controller.signal)
  const work = op.analyze('user', images)
  controller.abort()
  await expect(work).rejects.toThrow()
  expect(cancel).toHaveBeenCalledWith('job')
  expect(visual).not.toHaveBeenCalled()
})
it('bounds even non-cooperative preparation by 45s', async () => {
  vi.useFakeTimers()
  const op = operation()
  const result = expect(op.wait(new Promise(() => {}))).rejects.toThrow('45')
  await vi.advanceTimersByTimeAsync(45000)
  await result
  expect(op.signal.aborted).toBe(true)
})
it('rebuilds pending English checkpoints after changing language and excludes stale recall', async () => {
  const explicit = new ImageAnalysisOperation(
    'english',
    'topic',
    { ...provider('system'), config: { langs: ['en-us'] } as OcrProvider['config'] },
    undefined,
    visual
  )
  ops.push(explicit)
  const english = await roundTrip(explicit)
  const auto = operation('system', false)
  expect(english.checkpoint?.imagePolicy).not.toEqual(await auto.policyKey())
  const fresh = await roundTrip(auto)
  expect(fresh.action).toBe('checkpoint-created')
  expect(recognize).toHaveBeenCalledTimes(48)
  const old = { kind: 'image', metadata: { analysisType: 'ocr', policy: await explicit.policyKey() } }
  const legacy = { kind: 'image', metadata: { analysisType: 'ocr' } }
  const current = { kind: 'image', metadata: { analysisType: 'ocr', policy: await auto.policyKey() } }
  expect(await auto.eligibleResources([old, legacy, current] as never)).toEqual([current])
})

it('rejects missing, duplicate, empty and foreign visual sections', () => {
  expect([
    ...parseDescriptions(
      '<<<IMAGE:4>>>wrong<<<IMAGE:1>>>a<<<IMAGE:1>>>b<<<IMAGE:2>>> <<<IMAGE:3>>>ok',
      new Set([1, 2, 3])
    )
  ]).toEqual([[3, 'ok']])
})
it('separates explicit English and auto, migration preserves custom engines and settings', async () => {
  const file = images[0].file as SupportedOcrFile
  const old = { ...provider('system'), config: { langs: ['EN-us'] } }
  const custom = { ...provider('api'), config: { langs: ['en-us'], api: { apiKey: 'secret', apiHost: 'local' } } }
  const state = { ocr: { providers: [old, custom, provider('tesseract')], imageProviderId: 'tesseract' } }
  const next = migrateOcr232(state)
  expect(next.ocr.providers[0].config).toEqual({ langs: [] })
  expect(next.ocr.imageProviderId).toBe('tesseract')
  expect(next.ocr.providers.slice(1)).toEqual(state.ocr.providers.slice(1))
  old.config.langs = ['zh-cn', 'en-us']
  expect(migrateOcr232(state)).toBe(state)
  const key = await ocrCacheKey(file, provider('system'), 'auto', 'chat-batch')
  expect(key).toMatch(/^image-ocr:v2:/)
  expect(key).not.toBe(await ocrCacheKey(file, provider('system'), 'en-us', 'chat-batch'))
})
it('cleans prose without changing alignment, fences, indentation or line endings', () => {
  const protectedText = '甲\t乙 中 文\n甲  乙 中 文\n|中 文|\nconst s = "张 三"\n```js\n张 三\n```'
  expect(cleanChatOcr('今 天 AI 123 中 文\r\n' + protectedText)).toBe('今天 AI 123 中文\r\n' + protectedText)
})
it('cleans single-line WinRT prose and CJK punctuation while preserving quotes and code snippets', () => {
  const winrt =
    '# 01 订 单 编 号 ： ORD · 01 商 品 名 称 ： 智 能 降 噪 耳 机 01 （ #1D4ED8 ） 已 签 收 ， 支 持 退 换 。 const 名 称 = "张 三"'
  expect(cleanChatOcr(winrt)).toBe(
    '# 01 订单编号： ORD · 01 商品名称：智能降噪耳机 01 （ #1D4ED8 ）已签收，支持退换。 const 名 称 = "张 三"'
  )
  expect(cleanChatOcr('引 用 文 本 "张 三" 测 试 ： 完 成 。')).toBe('引用文本 "张 三" 测试：完成。')
})
it('opens the visual circuit after two consecutive empty/failed batches and falls back cleanly', async () => {
  visual.mockRejectedValue(new Error('vision route timeout'))
  const op = operation('system', true)
  const result = await roundTrip(op)
  expect(visual).toHaveBeenCalledTimes(2)
  expect(recognize).toHaveBeenCalledTimes(24)
  expect(result.checkpoint?.imageCoverage?.every((item) => item.status === 'ocr-success')).toBe(true)
})
