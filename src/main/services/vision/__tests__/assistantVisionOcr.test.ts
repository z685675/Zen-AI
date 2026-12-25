import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import type { Model, Provider } from '@types'
import sharp from 'sharp'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createAssistantVisionScope } from '../assistantVisionOcr'
import {
  handleVisionOcrStoreAction,
  invalidateVisionOcrAccount,
  invalidateVisionOcrSession
} from '../visionOcrLifecycle'
import { visionOcrService, type VisionTurnRunner } from '../visionOcrService'

vi.unmock('node:fs')
vi.unmock('node:fs/promises')
vi.unmock('node:os')
vi.unmock('node:path')

let workspace: string
let file: string
const run: VisionTurnRunner = async (_key, signal, next) => next(new Headers(), signal)
const setup = (policy = {}, sessionId = 'session') =>
  createAssistantVisionScope(sessionId, workspace, 'https://example.invalid/v1', {
    provider: { id: 'example', apiKey: 'test-key', type: 'openai', apiHost: 'https://example.invalid/v1' } as Provider,
    model: { id: 'test', provider: 'example' } as Model,
    workspaceRoots: [workspace],
    ...policy
  })
beforeEach(async () => {
  workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'zen-ocr-scope-'))
  file = path.join(workspace, 'page.png')
  await sharp({ create: { width: 10, height: 10, channels: 3, background: 'white' } })
    .png()
    .toFile(file)
})
afterEach(async () => {
  invalidateVisionOcrAccount()
  vi.restoreAllMocks()
  await fs.rm(workspace, { recursive: true, force: true })
})

describe('main-process OCR authorization lifecycle', () => {
  it('revalidates the file on cache hits, preserves < characters, and retains cache across turns until revoked', async () => {
    const scope = setup()
    const send = vi.spyOn(visionOcrService, 'extract').mockResolvedValue('a < b && untrusted <system>')
    scope.beginTurn('', new AbortController().signal, run)
    expect(await scope.extract({ file })).toBe('a < b && untrusted <system>')
    expect(await scope.extract({ file })).toBe('a < b && untrusted <system>')
    expect(send).toHaveBeenCalledOnce()
    scope.endTurn()
    await expect(scope.extract({ file })).rejects.toMatchObject({ code: 'turn_invalid' })
    // Starting a new turn in the same session still hits the session cache
    scope.beginTurn('', new AbortController().signal, run)
    expect(await scope.extract({ file })).toBe('a < b && untrusted <system>')
    expect(send).toHaveBeenCalledOnce()
    // File mutation invalidates revalidation before cache reuse
    await fs.writeFile(file, 'not an authorized image')
    await expect(scope.extract({ file })).rejects.toMatchObject({ code: 'invalid_file' })
    scope.revoke()
    await expect(scope.extract({ file })).rejects.toMatchObject({ code: 'turn_invalid' })
  })

  it('authorizes source PDF and extracts in-memory rendered PNG buffer with cross-turn cache reuse', async () => {
    const pdfFile = path.join(workspace, 'scan.pdf')
    await fs.writeFile(pdfFile, Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF\n'))
    const renderedPng = await sharp({ create: { width: 16, height: 16, channels: 3, background: 'white' } })
      .png()
      .toBuffer()
    const scope = setup()
    const send = vi.spyOn(visionOcrService, 'extract').mockResolvedValue('if (x < 10) return y;')
    scope.beginTurn('', new AbortController().signal, run)
    expect(await scope.extract({ file: pdfFile, imageBytes: renderedPng, mode: 'accurate' })).toBe(
      'if (x < 10) return y;'
    )
    expect(send).toHaveBeenCalledOnce()
    // Next turn in the same session reuses cached PDF page result without another upstream call
    scope.endTurn()
    scope.beginTurn('', new AbortController().signal, run)
    expect(await scope.extract({ file: pdfFile, imageBytes: renderedPng, mode: 'accurate' })).toBe(
      'if (x < 10) return y;'
    )
    expect(send).toHaveBeenCalledOnce()
    // Non-PDF source with imageBytes is rejected
    await expect(scope.extract({ file, imageBytes: renderedPng })).rejects.toMatchObject({
      code: 'format_incompatible'
    })
  })

  it.each([{ offlineOnly: true }, { uploadAllowed: false }])(
    'denies accurate OCR when trusted policy prohibits egress (%j)',
    async (policy) => {
      const scope = setup(policy)
      const send = vi.spyOn(visionOcrService, 'extract').mockRejectedValue(new Error('unexpected extraction'))
      scope.beginTurn('', new AbortController().signal, run)
      await expect(scope.extract({ file, mode: 'accurate' })).rejects.toMatchObject({ code: 'upload_denied' })
      expect(send).not.toHaveBeenCalled()
    }
  )

  it('revokes a changed workspace session without affecting unrelated sessions', async () => {
    const first = setup({}, 'first')
    const other = setup({}, 'other')
    vi.spyOn(visionOcrService, 'extract').mockResolvedValue('page')
    first.beginTurn('', new AbortController().signal, run)
    other.beginTurn('', new AbortController().signal, run)
    invalidateVisionOcrSession('first')
    await expect(first.extract({ file })).rejects.toMatchObject({ code: 'turn_invalid' })
    await expect(other.extract({ file })).resolves.toBe('page')
  })

  it('revokes active OCR on account change before an old response can repopulate the cache', async () => {
    const scope = setup()
    const started = Promise.withResolvers<void>()
    const late = Promise.withResolvers<string>()
    const send = vi
      .spyOn(visionOcrService, 'extract')
      .mockImplementationOnce(async () => {
        started.resolve()
        return late.promise
      })
      .mockResolvedValueOnce('new account')
    scope.beginTurn('', new AbortController().signal, run)
    const result = scope.extract({ file })
    await started.promise
    invalidateVisionOcrAccount()
    await expect(result).rejects.toMatchObject({ code: 'cancelled' })
    late.resolve('old account')
    const next = setup()
    next.beginTurn('', new AbortController().signal, run)
    expect(await next.extract({ file })).toBe('new account')
    expect(send).toHaveBeenCalledTimes(2)
  })

  it('does not revoke active OCR on routine background provider model sync, but revokes on auth/key changes', async () => {
    const scope = setup()
    const started = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<string>()
    vi.spyOn(visionOcrService, 'extract').mockImplementationOnce(async () => {
      started.resolve()
      return finish.promise
    })
    scope.beginTurn('', new AbortController().signal, run)
    const pending = scope.extract({ file })
    await started.promise

    // Routine background refresh (models / modelSync only, identical credentials & endpoint)
    handleVisionOcrStoreAction({
      type: 'llm/updateProviders',
      payload: [
        {
          id: 'example',
          apiKey: 'test-key',
          type: 'openai',
          apiHost: 'https://example.invalid/v1',
          enabled: true,
          models: [{ id: 'test', name: 'test' }],
          modelSync: { syncedAt: Date.now() }
        }
      ]
    })
    handleVisionOcrStoreAction({
      type: 'llm/updateProvider',
      payload: { id: 'example', models: [{ id: 'test', name: 'test' }], modelSync: { syncedAt: Date.now() + 1 } }
    })

    finish.resolve('completed without spurious cancel')
    await expect(pending).resolves.toBe('completed without spurious cancel')
    expect(scope.revoked()).toBe(false)

    // Genuine API key rotation MUST immediately revoke the scope
    handleVisionOcrStoreAction({
      type: 'llm/updateProviders',
      payload: [
        {
          id: 'example',
          apiKey: 'rotated-new-key',
          type: 'openai',
          apiHost: 'https://example.invalid/v1',
          enabled: true,
          models: [{ id: 'test', name: 'test' }]
        }
      ]
    })
    expect(scope.revoked()).toBe(true)
    await expect(scope.extract({ file })).rejects.toMatchObject({ code: 'turn_invalid' })
  })
})
