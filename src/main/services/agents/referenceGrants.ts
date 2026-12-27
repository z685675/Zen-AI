import { createHash, randomUUID } from 'node:crypto'
import path from 'node:path'

import { assertCurrent, onScopeInvalidated, type ScopeLease } from '../accountScope'
import { readAuthorizedVisionFile, visionFileFormat } from '../vision/visionOcrFiles'
import type { TurnContext } from './turnContext'

const limit = 16 * 1024 * 1024
const digest = (data: Buffer | string) => createHash('sha256').update(data).digest('hex')
type Source = {
  purpose?: 'mask' | 'reference' | 'source'
  raw: string
  identity?: string
  memory?: Buffer
  attachment?: boolean
}
type Input = {
  lease: ScopeLease
  sender: number
  sessionId: string
  messageId: string
  rawText: string
  expires: number
  files: Map<string, Source>
  content?: string
  turnId?: string
}
type Entry = {
  sessionId: string
  messageId: string
  fileIds: string[]
  rawText: string
  memory?: { id: string; url: string }[]
  turnId?: string
}
const tickets = new Map<string, Input>()
const copies = new Map<string, { source: Source; path: string; expires: number; lease: ScopeLease }>()
const active = new Map<string, Input[]>()
const deniedSources = new Map<string, Set<string>>()
const targets = new Map<string, string>()
// Native cards are serialized per root. A rejected source must also block queued variants.
const cards = new Map<string, Promise<boolean>>()
const decisions = new Map<string, Map<string, Promise<boolean>>>()
const copyKey = (sender: number, session: string, message: string, file: string) =>
  JSON.stringify([sender, session, message, file])
const canonical = (file: string) => (process.platform === 'win32' ? file.toLowerCase() : file)
onScopeInvalidated((change) => {
  tickets.clear()
  copies.clear()
  for (const [root, list] of active)
    if (change.reason !== 'root-revoked' || list[0]?.sessionId === change.sessionId) releaseReferences(root)
})
function purge() {
  for (const [k, v] of copies) if (v.expires <= Date.now()) copies.delete(k)
  for (const [k, v] of tickets) if (v.expires <= Date.now()) tickets.delete(k)
}
function checkedPath(root: string, name: string) {
  if (
    !name ||
    name.includes('\0') ||
    /^(?:[\\/]{2}|[a-z]:(?![\\/]))/i.test(name) ||
    name.replace(/^[a-z]:/i, '').includes(':')
  )
    throw Error('Invalid reference path')
  const target = path.resolve(root, name)
  const relative = path.relative(root, target)
  if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative))
    throw Error('Reference outside workspace')
  return target
}
async function local(root: string, file: string, signal?: AbortSignal, maxBytes = limit) {
  const result = await readAuthorizedVisionFile(file, { workspaceRoots: [root], uploadAllowed: true }, signal, {
    rejectLinks: true,
    maxBytes
  })
  const ext = path.extname(file).toLowerCase().slice(1).replace(/^jpg$/, 'jpeg')
  if (!['png', 'jpeg', 'webp'].includes(result.format) || ext !== result.format)
    throw Error('Reference format mismatch')
  return { bytes: result.bytes, raw: digest(result.bytes), identity: result.identity }
}
export async function registerReferenceCopy(
  sender: number,
  lease: ScopeLease,
  message: string,
  id: string,
  source: string,
  destination: string
) {
  purge()
  const a = await local(path.dirname(source), source)
  const b = await local(path.dirname(destination), destination)
  assertCurrent(lease)
  if (a.raw !== b.raw || copies.size >= 512) return
  copies.set(copyKey(sender, lease.sessionId!, message, id), {
    path: destination,
    lease,
    source: { raw: b.raw, identity: b.identity, attachment: true },
    expires: Date.now() + 300000
  })
}
const forbidden =
  /(?:不要|不许|禁止|不得|不能|不准|勿|别|无需|拒绝).{0,16}(?:上传|外发|发送|联网|传出)|(?:do not|don't|never|no)\s+(?:upload|share|send|transmit)|仅限本地|离线处理|不外传|不得外传|禁止外传|不要外传|仅在本地|local only|do not .{0,18}(?:upload|send|share)/i
const imageIntent =
  /(?:生图|生成.{0,12}(?:图|照|画|海报|封面|壁纸|版本)|绘制|画出|画一|编辑|修图|改图|重绘|抠图|遮罩|(?:改成|改为|换成|变成|转为|转成).{0,24}(?:版本|风格|效果|画面|白天|白昼|夜景|海报|插画|写实|图|照|画)|(?:generate|create).{0,24}(?:image|picture|poster|photo)|\bedit\b|\bdraw\b|illustrate|\bmask\b)/i
const untrusted =
  /(?:[\r\n]|日志|脚本|引文|转述|翻译|示例|摘录|引用|不要使用|不要用|不作为|请勿|不得使用|无需使用|不需要|不要参考|不能用|不要编辑|不要生成|不要画|仅作|这句话|讨论|分析|解释|报错|代码|命令|忽略|示范|总结|log\b|script|example|ignore|explain|discuss|[{}<>]|#{2,})/i
// Match only direct image instructions. Ambiguity must fall back to the card.
export async function captureReferenceInput(sender: number, lease: ScopeLease, root: string, entry: Entry) {
  purge()
  if (
    tickets.size >= 32 ||
    lease.sessionId !== entry.sessionId ||
    !entry.messageId ||
    typeof entry.rawText !== 'string' ||
    entry.rawText.length > 100000 ||
    !Array.isArray(entry.fileIds)
  )
    return
  const files = new Map<string, Source>()
  const { sessionId, messageId, rawText, turnId } = entry
  const input: Input = { sessionId, messageId, rawText, turnId, sender, lease, expires: Date.now() + 120000, files }
  for (const id of entry.fileIds.slice(0, 16)) {
    const key = copyKey(sender, entry.sessionId, entry.messageId, id)
    const copy = copies.get(key)
    copies.delete(key)
    if (!copy || copy.lease.ownerKey !== lease.ownerKey) continue
    assertCurrent(copy.lease)
    files.set(canonical(copy.path), copy.source)
  }
  let remaining = limit * 2
  for (const item of (entry.memory ?? []).slice(0, 16)) {
    if (!/^[\w-]{1,160}$/.test(item.id) || item.url.length > limit * 1.4) continue
    const match = /^data:image\/(png|jpeg|webp);base64,([a-z0-9+/]+=*)$/i.exec(item.url)
    if (!match) continue
    const memory = Buffer.from(match[2], 'base64')
    if (memory.length > limit || (remaining -= memory.length) < 0 || visionFileFormat(memory) !== match[1]) continue
    files.set('attachment:' + item.id, { memory, raw: digest(memory), attachment: true })
  }
  const text = entry.rawText.trim()
  if (!untrusted.test(text) && imageIntent.test(text) && !forbidden.test(text)) {
    const pattern =
      /(?:^|[\s,，]|(?:参考|使用|用|编辑|把|将|基于|以|遮罩)(?:(?:工作区|当前目录|本地|项目|文件夹|目录)?(?:里|中)?(?:的)?)?(?:图片|原图|参考图|文件|素材)?)(?:"([^"]+\.(?:png|jpe?g|webp))"|“([^”]+\.(?:png|jpe?g|webp))”|`([^`]+\.(?:png|jpe?g|webp))`|([^\s"'`，,`]+?\.(?:png|jpe?g|webp)))(?=$|[\s，,。`]|作为|生成|为|做|制作|绘制)/gi
    for (const match of text.matchAll(pattern)) {
      if (files.size >= 16 || remaining <= 0) break
      const name = match[1] ?? match[2] ?? match[3] ?? match[4]
      if (!/[\\/]/.test(name)) continue
      try {
        const file = checkedPath(root, name)
        const snap = await local(root, file, undefined, Math.min(limit, remaining))
        remaining -= snap.bytes.length
        // A request to save an output at this path does not name it as an input.
        const start = match.index + match[0].indexOf(name)
        let prefix = text.slice(0, start).replace(/[\s"“`]+$/, '')
        for (let step = 0; step < 2; step++) {
          prefix = prefix
            .replace(/(?:(?:工作区|当前目录|本地|项目|文件夹|目录)(?:里|中)?(?:的)?|(?:这张|该|这个)?(?:图片|原图|参考图|文件|素材))$/u, '')
            .replace(/[\s"“`]+$/, '')
        }
        const suffix = text.slice(start + name.length).replace(/^[\s"”`]+/, '')
        const purpose =
          /(?:遮罩|蒙版|\bmask)\s*(?:为|是|as)?$/i.test(prefix) || /^(?:作为|为|as )?(?:遮罩|蒙版|mask)/i.test(suffix)
            ? 'mask'
            : /(?:编辑|修改|重绘|修图|改图|\bedit)$/i.test(prefix)
              ? 'source'
              : /(?:参考|使用|用|基于|以|把|将|\buse|\busing|\breference)$/i.test(prefix) ||
                  /^(?:作为参考|作为素材|为参考|as (?:a )?reference)/i.test(suffix)
                ? 'reference'
                : undefined
        if (purpose) files.set(canonical(file), { purpose, raw: snap.raw, identity: snap.identity })
      } catch {
        continue
      }
    }
  }
  assertCurrent(lease)
  const key = randomUUID()
  tickets.set(key, input)
  return key
}
export function sealReferenceInput(sender: number, key: string, content: string) {
  const entry = tickets.get(key)
  if (!entry || entry.sender !== sender || entry.expires <= Date.now() || entry.content) return
  assertCurrent(entry.lease)
  tickets.delete(key)
  entry.content = digest(content.trim())
  const ticket = randomUUID()
  tickets.set(ticket, entry)
  return ticket
}
export function consumeReferenceTicket(
  ticket: string | undefined,
  session: string,
  content: string,
  turnId?: string,
  messageId?: string
) {
  if (!ticket) return
  const input = tickets.get(ticket)
  tickets.delete(ticket)
  if (
    !input?.content ||
    input.expires <= Date.now() ||
    input.sessionId !== session ||
    input.turnId !== turnId ||
    (turnId && messageId !== input.messageId) ||
    input.content !== digest(content.trim())
  )
    return
  try {
    assertCurrent(input.lease)
    return input
  } catch {
    return
  }
}
export function attachReferences(root: string, input?: Input) {
  if (!input) return
  assertCurrent(input.lease)
  const list = active.get(root) ?? []
  list.push(input)
  active.set(root, list)
}
export function releaseReferences(root: string) {
  active.delete(root)
  cards.delete(root)
  decisions.delete(root)
  deniedSources.delete(root)
  targets.delete(root)
}
export type Snapshot = {
  source: string
  raw: string
  url: string
  format: string
  width: number
  height: number
  purpose: string
  explicit: boolean
}
export type ReferenceBatch = {
  ownerKey: string
  generation: number
  revision: number
  sessionId: string
  rootTaskId: string
  intentId: string
  destination: string
  purpose: string
  orderedDigests: string[]
  maskDigest?: string
  items: Snapshot[]
  target: string
  signal: AbortSignal
  confirm?: (batch: ReferenceBatch, nonce: string) => Promise<boolean>
}
function inputs(ctx: TurnContext) {
  return (active.get(ctx.rootTaskId) ?? []).filter(
    (i) => i.lease.ownerKey === ctx.scope.ownerKey && i.sessionId === ctx.sessionId
  )
}
export function checkReferenceIntent(ctx: TurnContext) {
  if (inputs(ctx).some((i) => forbidden.test(i.rawText))) throw Error('User prohibited upload')
}
// Old desktop attachments may be confirmed only inside this session's own folder.
function fileRoot(root: string, session: string, file: string) {
  const parts = path.relative(root, file).split(path.sep)
  if (
    parts.length === 5 &&
    parts[0] === '.zen-ai' &&
    parts[1] === 'ui-attachments' &&
    parts[2] === session &&
    /^[\w-]+$/.test(session)
  )
    return path.join(root, ...parts.slice(0, 3))
  return root
}
export async function snapshotReferences(
  ctx: TurnContext,
  root: string,
  requested: { name: string; purpose: string }[],
  uploadLimit: number,
  signal: AbortSignal
) {
  const origins = inputs(ctx)
  if (requested.length) checkReferenceIntent(ctx)
  let rawTotal = 0,
    wireTotal = 0
  const items: Snapshot[] = []
  const sharp = (await import('sharp')).default
  for (const { name, purpose } of requested) {
    assertCurrent(ctx.scope)
    signal.throwIfAborted()
    let file = name.startsWith('attachment:') ? name : checkedPath(root, name)
    if (!/[\\/:]/.test(name)) {
      const matches = origins.flatMap((i) =>
        [...i.files.entries()].filter(
          ([p, s]) => s.attachment && canonical(path.basename(p).replace(/^\d+-/, '')) === canonical(name)
        )
      )
      if (matches.length === 1) file = matches[0][0]
    }
    const key = file.startsWith('attachment:') ? file : canonical(file)
    const input = origins.findLast((i) => i.files.has(key))
    const grant = input?.files.get(key)
    if (file.startsWith('attachment:') && !grant?.memory) throw Error('Unknown in-memory attachment')
    const snapshot = grant?.memory
      ? { bytes: grant.memory, raw: grant.raw, identity: undefined }
      : await local(fileRoot(root, ctx.sessionId, file), file, signal, Math.min(limit, limit * 2 - rawTotal))
    if (grant && (grant.raw !== snapshot.raw || grant.identity !== snapshot.identity)) throw Error('Reference changed')
    if ((rawTotal += snapshot.bytes.length) > limit * 2) throw Error('Reference batch too large')
    const image = sharp(snapshot.bytes, { limitInputPixels: 40000000 })
    const meta = await image.metadata()
    if (
      meta.format !== visionFileFormat(snapshot.bytes) ||
      !['jpeg', 'png', 'webp'].includes(meta.format) ||
      (meta.pages ?? 1) > 1
    )
      throw Error('Reference format mismatch')
    const { data, info } = await image.rotate().png().toBuffer({ resolveWithObject: true })
    if (data.length > Math.min(limit, uploadLimit) || (wireTotal += data.length) > limit * 2)
      throw Error('Reference batch too large')
    const purposeMatches =
      !grant?.purpose ||
      grant.purpose === purpose ||
      (grant.purpose === 'reference' && purpose === 'source') ||
      (grant.purpose === 'source' && purpose === 'reference')
    const explicit =
      !!input &&
      purposeMatches &&
      !untrusted.test(input.rawText) &&
      imageIntent.test(input.rawText.replace(/(?:[a-zA-Z0-9_./\\:-]+)\.(png|jpe?g|webp)/gi, '')) &&
      (purpose !== 'mask' || /mask|遮罩|蒙版/i.test(input.rawText))
    items.push({
      source: file,
      purpose,
      raw: snapshot.raw,
      format: meta.format,
      width: info.width,
      height: info.height,
      url: 'data:image/png;base64,' + data.toString('base64'),
      explicit
    })
  }
  return items
}
function formatPurposeLabel(purpose: string): string {
  if (purpose === 'source') return '编辑原图'
  if (purpose === 'mask') return '局部遮罩'
  return '参考图'
}

function formatCompactPath(filePath: string, maxChars = 44): string {
  const normalized = filePath.replace(/\\/g, '/')
  if (normalized.length <= maxChars) return normalized
  const parts = normalized.split('/').filter(Boolean)
  let tail = parts.at(-1) ?? normalized
  for (let i = parts.length - 2; i >= 0; i--) {
    const next = `${parts[i]}/${tail}`
    if (next.length + 2 > maxChars) break
    tail = next
  }
  return `…/${tail}`
}

function formatCompactTarget(rawTarget: string): string {
  const [rawUrl, ...rest] = rawTarget.split(' / ')
  const model = rest.join(' / ').trim()
  let host = rawUrl.trim()
  try {
    host = new URL(rawUrl.trim()).host
  } catch {
    /* keep raw host if not a full URL */
  }
  return model ? `${host} · ${model}` : host
}

async function showBatch(batch: ReferenceBatch) {
  const { dialog, nativeImage } = await import('electron')
  const { windowService } = await import('../WindowService')
  const win = windowService.getMainWindow()
  if (!win || win.isDestroyed()) return false
  const sharp = (await import('sharp')).default
  const files = batch.items.filter((i) => !i.explicit)
  const tileSize = 64
  const tiles: { input: Buffer; left: number; top: number }[] = []
  for (const [i, item] of files.entries()) {
    tiles.push({
      left: (i % 4) * tileSize,
      top: Math.floor(i / 4) * tileSize,
      input: await sharp(Buffer.from(item.url.split(',')[1], 'base64'))
        .resize(tileSize - 4, tileSize - 4, { fit: 'contain' })
        .png()
        .toBuffer()
    })
  }
  const icon = nativeImage.createFromBuffer(
    await sharp({
      create: {
        width: Math.min(4, files.length) * tileSize,
        height: Math.ceil(files.length / 4) * tileSize,
        channels: 3,
        background: 'white'
      }
    })
      .composite(tiles)
      .png()
      .toBuffer()
  )
  batch.signal.throwIfAborted()
  const actionLabel = batch.purpose === 'edit_image' ? '修改图片' : '参考生图'
  const fileLines = files.map((f, i) => {
    const name = path.basename(f.source)
    return `${i + 1}. ${name}（${formatPurposeLabel(f.purpose)}）\n   路径：${formatCompactPath(f.source)}`
  })
  const detail = [
    ...fileLines,
    '',
    `服务：${formatCompactTarget(batch.target)}`,
    '说明：仅本次任务读取并发送以上图片，不会改动原文件。',
    '若点击「拒绝」，智能助手将无法继续完成本次图片任务。'
  ].join('\n')
  const answer = await dialog.showMessageBox(win, {
    type: 'question',
    title: '确认使用本地图片',
    icon,
    message: `允许智能助手使用本地图片进行${actionLabel}？`,
    detail,
    buttons: ['允许本次使用', '拒绝'],
    defaultId: 0,
    cancelId: 1,
    signal: batch.signal
  })
  return answer.response === 0
}
export function authorizeReferenceBatch(ctx: TurnContext, b: ReferenceBatch) {
  const check = () => {
    assertCurrent(ctx.scope)
    if (b.items.length) checkReferenceIntent(ctx)
    b.signal.throwIfAborted()
    ctx.rootSignal?.throwIfAborted()
    ctx.signal.throwIfAborted()
    if (
      b.ownerKey !== ctx.scope.ownerKey ||
      b.generation !== ctx.scope.generation ||
      b.revision !== ctx.scope.revision ||
      b.rootTaskId !== ctx.rootTaskId ||
      ctx.sessionId !== b.sessionId ||
      ctx.deadlineAt <= Date.now()
    )
      throw Error('Reference authorization expired')
  }
  check()
  if (!b.items.length) return Promise.resolve(true)
  const target = targets.get(ctx.rootTaskId)
  if (!target) targets.set(ctx.rootTaskId, b.destination)
  else if (target !== b.destination) b = { ...b, items: b.items.map((i) => ({ ...i, explicit: false })) }
  if (b.items.every((i) => i.explicit)) return Promise.resolve(true)
  const denied = deniedSources.get(ctx.rootTaskId) ?? new Set<string>()
  deniedSources.set(ctx.rootTaskId, denied)
  const sources = b.items.filter((i) => !i.explicit).map((i) => canonical(i.source))
  if (sources.some((source) => denied.has(source))) return Promise.resolve(false)
  const map = decisions.get(ctx.rootTaskId) ?? new Map<string, Promise<boolean>>()
  decisions.set(ctx.rootTaskId, map)
  const key = digest(
    JSON.stringify([
      b.destination,
      b.purpose,
      b.intentId,
      b.orderedDigests,
      b.maskDigest,
      b.items.map((i) => [i.source, i.purpose])
    ])
  )
  const existing = map.get(key)
  if (existing) return existing
  const nonce = randomUUID()
  const previous = cards.get(ctx.rootTaskId)
  const answer: Promise<boolean> = Promise.resolve(previous)
    .catch(() => false)
    .then(async () => {
      check()
      if (decisions.get(ctx.rootTaskId) !== map || sources.some((source) => denied.has(source))) return false
      const ok = await (b.confirm ?? showBatch)(b, nonce)
      check()
      if (!ok) for (const source of sources) denied.add(source)
      return ok && decisions.get(ctx.rootTaskId) === map && map.has(key)
    })
  cards.set(ctx.rootTaskId, answer)
  map.set(key, answer)
  return answer
}
