import fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

vi.unmock('node:os')
vi.unmock('node:fs/promises')

import { copyHandoffAttachmentsToWorkspace, validateHandoffAttachmentsInput } from '../handoffAttachments'

const tempDirs: string[] = []

async function makeTempDir() {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'zen-handoff-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })))
})

describe('handoffAttachments', () => {
  it('validates input arrays and rejects malformed entries', () => {
    expect(validateHandoffAttachmentsInput([])).toBeUndefined()
    expect(validateHandoffAttachmentsInput([{ path: '' }])).toBeUndefined()
    expect(validateHandoffAttachmentsInput([{ path: 'C:/tmp/a.xlsx', name: 'a.xlsx' }])).toEqual([
      { path: 'C:/tmp/a.xlsx', name: 'a.xlsx' }
    ])
  })

  it('copies attachments safely into handoff-attachments and deduplicates collisions', async () => {
    const srcDir = await makeTempDir()
    const wsDir = await makeTempDir()
    const fileA = path.join(srcDir, 'budget.xlsx')
    const fileB = path.join(srcDir, 'budget-copy.xlsx')
    await fs.writeFile(fileA, 'sheet-1')
    await fs.writeFile(fileB, 'sheet-2')

    const res = await copyHandoffAttachmentsToWorkspace(wsDir, [
      { path: fileA, name: 'budget.xlsx' },
      { path: fileB, name: '../budget.xlsx' },
      { path: path.join(srcDir, 'missing.pdf'), name: 'missing.pdf' }
    ])

    expect(res.copied).toHaveLength(2)
    expect(res.copied[0]?.relativePath).toBe('handoff-attachments/budget.xlsx')
    expect(res.copied[1]?.relativePath).toBe('handoff-attachments/budget-2.xlsx')
    expect(await fs.readFile(res.copied[0]!.workspacePath, 'utf8')).toBe('sheet-1')
    expect(await fs.readFile(res.copied[1]!.workspacePath, 'utf8')).toBe('sheet-2')
    expect(res.failed).toEqual([{ name: 'missing.pdf', reason: 'copy_failed' }])
  })
})
