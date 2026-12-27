import { createHash } from 'node:crypto'
import type * as FsPromises from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { type Client, createClient } from '@libsql/client'
import { DEFAULT_OPENCODE_AGENT_ID } from '@shared/config/agents'
import type { GetAgentSessionResponse } from '@types'
import { eq, getTableColumns, getTableName } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/libsql'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { captureAccount } from '../../../accountScope'
import { nativeBinding, scopedRoot } from '../opencode/storage'

const fixture = vi.hoisted(() => ({
  data: '',
  forbidden: '',
  accesses: [] as string[],
  db: undefined as any,
  runtime: undefined as any
}))
vi.mock('node:fs/promises', async (load) => {
  const original = await load<typeof FsPromises>()
  const wrapped = new Proxy(original.default, {
    get(target, key, receiver) {
      const originalMethod = Reflect.get(target, key, receiver)
      if (typeof originalMethod !== 'function') return originalMethod
      return (...args: unknown[]) => {
        const pathnameCount = ['copyFile', 'cp', 'rename', 'link', 'symlink'].includes(String(key)) ? 2 : 1
        for (const value of args.slice(0, pathnameCount)) {
          if (typeof value !== 'string' || !fixture.forbidden) continue
          const relative = path.relative(fixture.forbidden, path.resolve(value))
          if (relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))) {
            fixture.accesses.push(String(key) + ' ' + value)
            throw new Error('Attempted access to the 1.19.6 runtime directory')
          }
        }
        return Reflect.apply(originalMethod, target, args)
      }
    }
  })
  return { ...original, default: wrapped }
})
vi.mock('@main/utils', async (load) => ({
  ...(await load<Record<string, unknown>>()),
  getDataPath: (name?: string) =>
    name === 'Files' ? path.join(fixture.data, 'Data', name) : name ? path.join(fixture.data, name) : fixture.data
}))
vi.mock('@main/apiServer/services/models', () => ({ modelsService: {} }))
vi.mock('@main/services/RemoteModelPolicyService', () => ({ remoteModelPolicyService: {} }))
vi.mock('@main/services/ConfigManager', () => ({ configManager: { getLanguage: () => 'zh-CN' } }))
vi.mock('../../BaseService', () => ({
  BaseService: class {
    async getDatabase() {
      return fixture.db
    }
  }
}))
vi.mock('../claudecode/commands', () => ({ builtinSlashCommands: [] }))
vi.mock('../opencode/prepare', () => ({ prepareOpenCodeRuntime: async () => fixture.runtime }))

import { sessionMessagesTable, sessionsTable } from '../../database/schema'
import { agentMessageRepository } from '../../database/sessionMessageRepository'
import { applyAutomationProfile } from '../automation/profile'
import { planNativeHistory } from '../opencode/history'
import { type NativeHistoryRow, projectHistory } from '../opencode/protocol'
import { assertOpenCodeStorage, openCodeSessionDirectory } from '../opencode/storage'
import { continueOpenCodeV1 } from '../opencode/upgrade'
import { SessionService } from '../SessionService'

const fs = (await vi.importActual<typeof FsPromises>('node:fs/promises')).default
const now = '2026-10-01T01:00:00.000Z'
const current = '2026-11-01T01:00:00.000Z'
const id = 'upgrade-sentinel'
const legacyDigest = createHash('sha256').update(id).digest('hex')
const marker = 'Old business decision must survive'
const draft = 'Current desktop draft should not be historical context'
let db: Client
let temp: string
let session: GetAgentSessionResponse
let oldPath: string
let initialFiles: Record<string, { bytes: string; hash: string }>

function message(messageId: string, role: 'user' | 'assistant', text: string, createdAt = now, askId?: string) {
  const block = { id: messageId + '-text', messageId, type: 'main_text', content: text }
  return {
    message: {
      id: messageId,
      role,
      createdAt,
      askId,
      assistantId: DEFAULT_OPENCODE_AGENT_ID,
      blocks: [block.id],
      status: 'success'
    },
    blocks: [block]
  } as any
}

async function bytesUnder(root: string, prefix = ''): Promise<Record<string, { bytes: string; hash: string }>> {
  const files: Record<string, { bytes: string; hash: string }> = {}
  for (const entry of await fs.readdir(path.join(root, prefix), { withFileTypes: true })) {
    const relative = path.join(prefix, entry.name)
    if (entry.isDirectory()) Object.assign(files, await bytesUnder(root, relative))
    else {
      const bytes = await fs.readFile(path.join(root, relative))
      files[relative] = { bytes: bytes.toString('base64'), hash: createHash('sha256').update(bytes).digest('hex') }
    }
  }
  return files
}

async function nativeFixture() {
  const scope = await captureAccount(id, temp)
  const binding = path.join(scopedRoot(openCodeSessionDirectory(id), scope, 'initial'), 'binding.json')
  const rows = new Map<string, NativeHistoryRow[]>()
  const queue = new Map<string, Array<any>>()
  let counter = 0
  const create = () => {
    const id = 'ses_v2_' + ++counter
    rows.set(id, [])
    return { id }
  }
  const bindSession = async (nativeId: string) => {
    await fs.mkdir(path.dirname(binding), { recursive: true })
    await fs.writeFile(binding, JSON.stringify(nativeBinding(scope, temp, nativeId)))
  }
  const client = {
    synthetic: vi.fn(async (id, payload) => {
      queue.set(id, [...(queue.get(id) ?? []), { id: payload.id, type: 'synthetic', payload }])
    }),
    inbox: async (id: string) => queue.get(id) ?? [],
    createSession: async () => create(),
    messages: async (id: string) => projectHistory(rows.get(id) ?? []),
    fork: async (id: string, before?: string) => {
      const next = create()
      const existing = rows.get(id)!
      const selected = before
        ? existing.slice(
            0,
            existing.findIndex((row) => row.id === before)
          )
        : existing
      rows.set(
        next.id,
        selected.map((row) => ({ ...row, id: next.id + row.id }))
      )
      return next
    },
    revert: async (id: string, boundary: string) => {
      const existing = rows.get(id)!
      rows.set(
        id,
        existing.slice(
          0,
          existing.findIndex((row) => row.id === boundary)
        )
      )
    }
  }
  return {
    client,
    bindSession,
    release: vi.fn(),
    binding,
    session: async (signal: AbortSignal, initialize?: (id: string) => Promise<void>) => {
      await assertOpenCodeStorage(path.dirname(binding))
      const bound = await fs.readFile(binding, 'utf8').catch(() => undefined)
      if (bound) return JSON.parse(bound).id as string
      const next = create()
      await initialize?.(next.id)
      signal.throwIfAborted()
      await bindSession(next.id)
      return next.id
    },
    deliver: (nativeId: string) => {
      const existing = rows.get(nativeId)!
      for (const queued of queue.get(nativeId) ?? []) {
        existing.push({
          id: queued.id,
          type: 'synthetic',
          text: queued.payload.text,
          metadata: queued.payload.metadata,
          time: { created: 1 }
        })
      }
      queue.delete(nativeId)
      existing.push({ id: 'msg_fresh', type: 'user', text: draft, time: { created: 2 } })
      existing.push({
        id: 'msg_answer',
        type: 'assistant',
        time: { created: 3, completed: 4 },
        content: [{ type: 'text', text: 'new response' }]
      })
    }
  }
}

beforeEach(async () => {
  temp = await fs.mkdtemp(path.join(process.env.TEMP ?? process.env.TMP ?? process.cwd(), 'zen-open-code-upgrade-'))
  fixture.data = temp
  oldPath = path.join(temp, 'OpenCode')
  const oldSession = path.join(oldPath, legacyDigest)
  await fs.mkdir(path.join(oldSession, 'data'), { recursive: true })
  const realFixture = process.env.ZEN_TEST_OPENCODE_V1_FIXTURE
  if (realFixture) await fs.cp(realFixture, oldSession, { recursive: true })
  else {
    await fs.writeFile(path.join(oldSession, 'data', 'opencode.db'), 'SQLite format 3\0v1 sentinel bytes')
    await fs.writeFile(path.join(oldSession, 'binding.json'), JSON.stringify({ id: 'ses_old', version: '1.19.6' }))
  }
  initialFiles = await bytesUnder(oldPath)
  fixture.accesses = []
  fixture.forbidden = oldPath
  db = createClient({ url: pathToFileURL(path.join(temp, 'agents.db')).href })
  fixture.db = drizzle(db)
  for (const table of [sessionsTable, sessionMessagesTable]) {
    const columns = Object.values(getTableColumns(table))
      .map((column) => '"' + column.name + '" ' + column.getSQLType() + (column.primary ? ' PRIMARY KEY' : ''))
      .join(', ')
    await db.execute('CREATE TABLE "' + getTableName(table) + '" (' + columns + ')')
  }
  session = {
    id,
    agent_id: DEFAULT_OPENCODE_AGENT_ID,
    model: 'fixture:model',
    accessible_paths: [temp],
    configuration: {}
  } as GetAgentSessionResponse
  await fixture.db.insert(sessionsTable).values({
    ...session,
    agent_type: 'claude-code',
    name: 'Original session',
    accessible_paths: JSON.stringify([temp]),
    configuration: '{}',
    created_at: now,
    updated_at: now
  })
  for (const payload of [
    message('old-user', 'user', marker),
    message('old-answer', 'assistant', 'noted', now, 'old-user')
  ]) {
    await fixture.db.insert(sessionMessagesTable).values({
      session_id: id,
      role: payload.message.role,
      content: JSON.stringify(payload),
      metadata: JSON.stringify({ ownerKey: (await captureAccount(id, temp)).ownerKey }),
      agent_session_id: 'ses_old',
      created_at: now,
      updated_at: now
    })
  }
  fixture.runtime = await nativeFixture()
})
afterEach(async () => {
  const probe = fixture.accesses
  fixture.forbidden = ''
  db.close()
  expect(probe).toEqual([])
  expect(await bytesUnder(oldPath)).toEqual(initialFiles)
  await fs.rm(temp, { recursive: true, force: true }).catch((error: NodeJS.ErrnoException) => {
    if (process.platform !== 'win32' || error.code !== 'EBUSY') throw error
  })
})

const initialize = (session: GetAgentSessionResponse) => {
  const signal = new AbortController().signal
  return fixture.runtime.session(signal, (nativeId: string) =>
    continueOpenCodeV1(session, fixture.runtime, nativeId, 16_000, signal)
  )
}

describe('1.19.6 display-only upgrade and isolated 2.4.2 binding', () => {
  it.each(['matched', 'different bytes', 'missing original'])(
    'preserves the original display payload and validates the workspace copy (%s)',
    async (scenario) => {
      const workspace = path.join(temp, 'workspace')
      const copyDirectory = path.join(workspace, '.zen-ai', 'ui-attachments', id, 'old-user')
      const copiedImage = path.join(copyDirectory, '01-photo.jpg')
      const original = path.join(temp, 'Data', 'Files', 'original-uuid.jpg')
      const missing = path.join(temp, 'Data', 'Files', 'missing-uuid.pdf')
      await fs.mkdir(copyDirectory, { recursive: true })
      await fs.writeFile(copiedImage, 'authorized image')
      if (scenario !== 'missing original') {
        await fs.mkdir(path.dirname(original), { recursive: true })
        await fs.writeFile(original, scenario === 'matched' ? 'authorized image' : 'superseded image')
      }
      const old = message('old-user', 'user', `${marker}\n\nAttached files:\n${original}\n${missing}`)
      old.blocks.push(
        {
          id: 'photo',
          messageId: 'old-user',
          type: 'image',
          file: { id: 'original-uuid', ext: '.jpg', path: original, origin_name: 'photo.jpg' }
        },
        {
          id: 'report',
          messageId: 'old-user',
          type: 'file',
          file: { id: 'missing-uuid', ext: '.pdf', path: missing, origin_name: 'report.pdf' }
        }
      )
      old.message.blocks.push('photo', 'report')
      const saved = JSON.stringify(old)
      await fixture.db.update(sessionMessagesTable).set({ content: saved }).where(eq(sessionMessagesTable.role, 'user'))

      await initialize({ ...session, accessible_paths: [workspace] })
      const context = fixture.runtime.client.synthetic.mock.calls[0][1].text
      if (scenario === 'matched') expect(context).toContain(JSON.stringify(copiedImage))
      else {
        expect(context).not.toContain('01-photo.jpg')
        expect(context).toContain('{"attachment":"photo.jpg","availability":"Cannot read directly.')
      }
      expect(context).toContain('report.pdf')
      expect(context).toContain('Cannot read directly')
      expect(context).not.toMatch(/Data[\\/]+Files|original-uuid|missing-uuid/)
      const [row] = await fixture.db.select().from(sessionMessagesTable).where(eq(sessionMessagesTable.role, 'user'))
      expect(row.content).toBe(saved)
      const [display] = await agentMessageRepository.getSessionHistory(id)
      expect(display.blocks[1]).toMatchObject({ file: { path: original, origin_name: 'photo.jpg' } })
    }
  )

  it.each(['desktop', 'schedule', 'wechat', 'feishu'] as const)(
    'continues the same bound %s conversation before publishing the v2 binding',
    async (source) => {
      const runtime = fixture.runtime
      const display = await agentMessageRepository.getSessionHistory(id)
      expect(display.map(({ message }) => message.id)).toEqual(['old-user', 'old-answer'])
      expect(display.every(({ message }) => message.providerMetadata?.legacyContinuation?.openCodeV1)).toBe(true)
      expect(display[0].blocks[0]).toMatchObject({ content: marker })
      await expect(fs.access(runtime.binding)).rejects.toMatchObject({ code: 'ENOENT' })
      // Desktop can persist the outgoing draft before native execution starts.
      if (source === 'desktop')
        await agentMessageRepository.persistUserMessage({
          sessionId: id,
          payload: message('new-user', 'user', draft, current)
        })
      const profile = source === 'wechat' || source === 'schedule' ? source : undefined
      const bound = await initialize(
        profile ? applyAutomationProfile(session, { kind: profile, workspace: temp }) : session
      )
      expect(runtime.client.synthetic).toHaveBeenCalledTimes(1)
      const context = runtime.client.synthetic.mock.calls[0][1].text
      expect(context).toContain(marker)
      expect(context).not.toContain(draft)
      expect(await initialize(session)).toBe(bound)
      expect(runtime.client.synthetic).toHaveBeenCalledTimes(1)
      expect(
        (await fixture.db.select().from(sessionMessagesTable))
          .slice(0, 2)
          .map((row: any) => JSON.parse(row.content).message.id)
      ).toEqual(['old-user', 'old-answer'])
    }
  )

  it.each(['retry', 'delete'] as const)(
    'performs %s on v2 while keeping original v1 messages readable',
    async (action) => {
      const runtime = fixture.runtime
      const bound = await initialize(session)
      runtime.deliver(bound)
      const added = message('new-user', 'user', draft, current)
      added.message.providerMetadata = { opencode: { user_message_id: 'msg_fresh' } }
      await agentMessageRepository.persistUserMessage({ sessionId: id, payload: added })
      await agentMessageRepository.persistAssistantMessage({
        sessionId: id,
        agentSessionId: bound,
        payload: message('new-answer', 'assistant', 'fresh', current, 'new-user')
      })
      const display = await agentMessageRepository.getSessionHistory(id)
      const native = await runtime.client.messages(bound)
      expect(planNativeHistory(native, display, 'new-answer', 'fork').keepDisplay).toHaveLength(4)
      const service = new SessionService()
      vi.spyOn(service, 'getSession').mockResolvedValue(session)
      await expect(service.changeOpenCodeHistory(DEFAULT_OPENCODE_AGENT_ID, id, 'old-user', action)).rejects.toThrow(
        'read-only'
      )
      await expect(
        service.changeOpenCodeHistory(DEFAULT_OPENCODE_AGENT_ID, id, 'new-user', action)
      ).resolves.toMatchObject({ id })
      const kept = await agentMessageRepository.getSessionHistory(id)
      expect(kept.map(({ message }) => message.id)).toEqual(
        action === 'retry' ? ['old-user', 'old-answer', 'new-user'] : ['old-user', 'old-answer']
      )
      expect(kept[0].message.providerMetadata?.legacyContinuation?.openCodeV1).toBe(true)
      const original = (
        await fixture.db.select().from(sessionMessagesTable).where(eq(sessionMessagesTable.session_id, id))
      )[0]
      expect(original.agent_session_id).toBe('ses_old')
      expect(JSON.parse(original.content).message.providerMetadata).toBeUndefined()
    }
  )

  it('preserves previously imported display entries exactly once during native edits', async () => {
    const copied = message('old-imported', 'user', 'Existing legacy snapshot')
    copied.message.providerMetadata = {
      legacyContinuation: { source_session_id: 'earlier', source_message_id: 'copy' }
    }
    await fixture.db.insert(sessionMessagesTable).values({
      session_id: id,
      role: 'user',
      content: JSON.stringify(copied),
      metadata: JSON.stringify({ ownerKey: (await captureAccount(id, temp)).ownerKey }),
      agent_session_id: '',
      created_at: now,
      updated_at: now
    })
    const bound = await initialize(session)
    fixture.runtime.deliver(bound)
    const fresh = message('new-user', 'user', draft, current)
    fresh.message.providerMetadata = { opencode: { user_message_id: 'msg_fresh' } }
    await agentMessageRepository.persistUserMessage({ sessionId: id, payload: fresh })
    const service = new SessionService()
    vi.spyOn(service, 'getSession').mockResolvedValue(session)
    await service.changeOpenCodeHistory(DEFAULT_OPENCODE_AGENT_ID, id, 'new-user', 'delete')
    const items = (await agentMessageRepository.getSessionHistory(id)).filter(
      ({ message }) => message.id === 'old-imported'
    )
    expect(items).toHaveLength(1)
    expect(items[0].message.providerMetadata?.legacyContinuation).toEqual({
      source_session_id: 'earlier',
      source_message_id: 'copy',
      openCodeV1: true
    })
  })

  it('publishes no binding if native synthetic admission failed and retries from the display transcript', async () => {
    const runtime = fixture.runtime
    runtime.client.synthetic.mockRejectedValueOnce(new Error('local seed failed'))
    await expect(initialize(session)).rejects.toThrow('local seed failed')
    await expect(fs.access(runtime.binding)).rejects.toMatchObject({ code: 'ENOENT' })
    const bound = await initialize(session)
    expect(await runtime.client.inbox(bound)).toHaveLength(1)
    expect(runtime.client.synthetic).toHaveBeenCalledTimes(2)
  })

  it('leaves original display payloads read-only before and after a native binding exists', async () => {
    const attemptedEdit = message('old-user', 'user', 'should not replace the archive')
    for (const stage of ['before', 'after']) {
      if (stage === 'after') await initialize(session)
      const result = await agentMessageRepository.persistUserMessage({ sessionId: id, payload: attemptedEdit })
      expect(result.content).toMatchObject({ blocks: [{ content: marker }] })
      const viewing = await agentMessageRepository.getSessionHistory(id)
      expect(viewing[0].blocks[0]).toMatchObject({ content: marker })
    }
  })

  it('retains pending imported context when retrying a v2 draft after local admission failed', async () => {
    const first = await initialize(session)
    await agentMessageRepository.persistUserMessage({
      sessionId: id,
      payload: message('new-user', 'user', draft, current)
    })
    const service = new SessionService()
    vi.spyOn(service, 'getSession').mockResolvedValue(session)
    await service.changeOpenCodeHistory(DEFAULT_OPENCODE_AGENT_ID, id, 'new-user', 'retry')
    const next = await initialize(session)
    expect(next).not.toBe(first)
    const [seed] = await fixture.runtime.client.inbox(next)
    expect(seed.payload.text).toContain(marker)
    expect(seed.payload.text).not.toContain(draft)
  })

  it('binds an empty display directly without importing old native state', async () => {
    await fixture.db.delete(sessionMessagesTable).where(eq(sessionMessagesTable.session_id, id))
    expect(await initialize(session)).toMatch(/^ses_v2_/)
    expect(fixture.runtime.client.synthetic).not.toHaveBeenCalled()
  })

  it('rejects a v2 database hardlink without opening the old file', async () => {
    const root = openCodeSessionDirectory(id)
    await fs.mkdir(path.join(root, 'data'), { recursive: true })
    const link = path.join(root, 'data', 'opencode.db')
    await fs.link(path.join(oldPath, legacyDigest, 'data', 'opencode.db'), link)
    try {
      await expect(assertOpenCodeStorage(root)).rejects.toThrow('linked database or binding')
    } finally {
      await fs.unlink(link)
    }
  })
})

it('keeps unattributed and foreign rows out of both display and native recovery', async () => {
  await fixture.db.update(sessionMessagesTable).set({ metadata: null })
  expect(await agentMessageRepository.getSessionHistory(id)).toEqual([])
  expect(await agentMessageRepository.readOpenCodeUpgradeTranscript(id)).toEqual([])
  await fixture.db.update(sessionMessagesTable).set({ metadata: JSON.stringify({ ownerKey: 'foreign' }) })
  expect(await agentMessageRepository.getSessionHistory(id)).toEqual([])
  expect(await agentMessageRepository.readOpenCodeUpgradeTranscript(id)).toEqual([])
})
