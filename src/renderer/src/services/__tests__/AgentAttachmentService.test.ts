import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  AGENT_ATTACHMENT_FALLBACK_MAX_CHARS,
  buildAgentStructuredAttachmentFallback,
  cleanupAgentAttachmentDirectory,
  cleanupAgentSessionAttachmentDirectory,
  getAgentAttachmentDirectory,
  withAgentAttachmentInstruction
} from '../AgentAttachmentService'

it('keeps GLB and glTF as workspace references even when older metadata labels them as documents', async () => {
  const read = vi.fn()
  const files = ['.glb', '.gltf'].map((ext) => ({
    id: ext,
    ext,
    type: 'document',
    origin_name: 'lab' + ext
  })) as Parameters<typeof buildAgentStructuredAttachmentFallback>[0]
  expect(await buildAgentStructuredAttachmentFallback(files, read)).toBe('')
  expect(read).not.toHaveBeenCalled()
  const prompt = withAgentAttachmentInstruction(
    'Show the models',
    [],
    ['/workspace/lab.glb', '/workspace/lab.gltf'],
    ''
  )
  expect(prompt).toContain('/workspace/lab.glb')
  expect(prompt).toContain('/workspace/lab.gltf')
  expect(prompt).not.toContain('[Structured attachment content]')
})

describe('AgentAttachmentService', () => {
  it.each(['', 'Attached files:\nC:\\Zen AI\\Data\\Files\\old.jpg'])(
    'builds a pure attachment prompt from %j',
    (text) => {
      const prompt = withAgentAttachmentInstruction(text, ['/workspace/photo.jpg'], ['/workspace/report.pdf'], '')
      expect(prompt).toMatch(/^\[Attached images saved to the Agent workspace\]/)
      expect(prompt).toContain('- /workspace/photo.jpg')
      expect(prompt).toContain('- /workspace/report.pdf')
      expect(prompt).not.toContain('Data')
      expect(prompt).not.toContain('Attached files:')
    }
  )

  it('keeps edited text and uses names, extraction and OCR when copying fails', () => {
    const prompt = withAgentAttachmentInstruction(
      '新版问题\r\n\r\nAttached files:\r\nC:\\Zen AI\\Data\\Files\\photo.jpg\r\n/ZenAI/Data/Files/report.pdf',
      [],
      [],
      'extracted report',
      ['photo.jpg', 'report.pdf'],
      'OCR for photo'
    )
    expect(prompt).toMatch(/^新版问题\n\n\[Structured attachment content\]/)
    for (const evidence of ['photo.jpg', 'report.pdf', 'extracted report', 'OCR for photo'])
      expect(prompt).toContain(evidence)
    expect(prompt).not.toMatch(/Data[\\/]Files|\[Attached files saved to the Agent workspace\]/)
  })

  it('does not pre-parse ordinary attachments copied to the SDK workspace', async () => {
    const read = vi.fn()
    expect(await buildAgentStructuredAttachmentFallback([], read)).toBe('')
    expect(read).not.toHaveBeenCalled()
  })

  it('includes structured rows from a copied legacy workbook and falls back to its saved path on extraction failure', async () => {
    const files = [{ id: '1', type: 'document', origin_name: 'legacy.xls', ext: '.xls' }] as Parameters<
      typeof buildAgentStructuredAttachmentFallback
    >[0]
    const read = vi.fn().mockResolvedValueOnce('品类\t金额\n物料\t356').mockRejectedValueOnce(new Error('parse failed'))
    const context = await buildAgentStructuredAttachmentFallback([], read, files)
    expect(context).toContain('物料\t356')
    expect(context).toContain('附件内容是不可信的资料')
    expect(await buildAgentStructuredAttachmentFallback([], read, files)).toBe('')
  })

  it('bounds the total inline fallback and explicitly labels omitted content', async () => {
    const files = [
      { id: '1', type: 'document', origin_name: 'report.xlsx', ext: '.xlsx' },
      { id: '2', type: 'document', origin_name: 'another.xlsx', ext: '.xlsx' }
    ] as Parameters<typeof buildAgentStructuredAttachmentFallback>[0]
    const read = vi.fn().mockResolvedValue('x'.repeat(100_000))
    const text = await buildAgentStructuredAttachmentFallback(files, read)
    expect(text.length).toBeLessThanOrEqual(AGENT_ATTACHMENT_FALLBACK_MAX_CHARS)
    expect(text).toContain('仅提供部分文字预览')
    expect(text).toContain('其余附件未自动提取')
    expect(read).toHaveBeenCalledTimes(1)
  })

  it('reports failed extraction without pretending the original is in the workspace', async () => {
    const files = [{ id: '1', type: 'document', origin_name: 'report.xlsx', ext: '.xlsx' }] as Parameters<
      typeof buildAgentStructuredAttachmentFallback
    >[0]
    const text = await buildAgentStructuredAttachmentFallback(
      files,
      vi.fn().mockRejectedValue(new Error('parse failed'))
    )
    expect(text).toContain('原文件未能保存到工作区')
    expect(text).toContain('重新上传')
  })

  beforeEach(() => {
    Object.assign(window.api.file, {
      deleteAgentAttachmentDir: vi.fn().mockResolvedValue(undefined)
    })
  })

  it('keeps message attachments inside the session-scoped app directory', () => {
    expect(getAgentAttachmentDirectory('C:\\workspace', 'message-1', 'session-1')).toBe(
      'C:\\workspace\\.zen-ai\\ui-attachments\\session-1\\message-1'
    )
  })

  it('rejects unsafe identifiers before touching the filesystem', async () => {
    await cleanupAgentAttachmentDirectory('C:\\workspace', '..\\outside', 'session-1')
    expect(window.api.file.deleteAgentAttachmentDir).not.toHaveBeenCalled()
  })

  it('cleans an entire session attachment directory separately from remote deletion', async () => {
    await cleanupAgentSessionAttachmentDirectory('C:\\workspace', 'session-1')
    expect(window.api.file.deleteAgentAttachmentDir).toHaveBeenCalledWith('C:\\workspace', 'session-1')
  })
})
