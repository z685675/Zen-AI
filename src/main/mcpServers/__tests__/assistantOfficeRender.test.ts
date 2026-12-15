import { EventEmitter } from 'node:events'

import AdmZip from 'adm-zip'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { recalculateWorkbook, renderOfficeBufferToPdf } from '../assistantOfficeRender'

const { spawn, writeFile } = vi.hoisted(() => ({ spawn: vi.fn(), writeFile: vi.fn() }))
vi.mock('node:child_process', () => ({ spawn }))
vi.mock('node:fs/promises', () => ({
  default: {
    access: async () => {
      throw new Error('no LibreOffice')
    },
    mkdtemp: async () => 'private-copy',
    mkdir: vi.fn(),
    rm: async () => undefined,
    writeFile
  }
}))
vi.unmock('node:path')
vi.unmock('node:os')

function childProcess() {
  return Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    kill: vi.fn(),
    exitCode: null
  })
}

const marker = 'ZEN_OFFICE_PID=4711,639012345678901234\r\n'
const input = new AdmZip().toBuffer()
beforeEach(() => {
  vi.useFakeTimers()
  vi.stubEnv('VITEST', undefined)
  vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.resetAllMocks()
  vi.unstubAllEnvs()
  vi.useRealTimers()
})

it.each(['xlsx', 'pptx'])('waits for guarded cleanup of a private %s host after timeout', async (format) => {
  const script = childProcess()
  const cleanup = childProcess()
  spawn.mockReturnValueOnce(script).mockReturnValueOnce(cleanup)
  const run =
    format === 'xlsx' ? recalculateWorkbook(input, 'required') : renderOfficeBufferToPdf('pptx', input, 'required')
  await vi.advanceTimersByTimeAsync(0)
  expect(spawn).toHaveBeenCalledOnce()
  script.stdout.emit('data', marker.slice(0, 18))
  script.stdout.emit('data', marker.slice(18))
  await vi.advanceTimersByTimeAsync(60_000)
  expect(script.kill).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1500)
  expect(script.kill).toHaveBeenCalledOnce()
  const command = spawn.mock.calls[1][1].at(-1)
  expect(command).toContain('Get-Process -Id 4711')
  expect(command).toContain(format === 'xlsx' ? 'EXCEL' : 'POWERPNT')
  expect(command).toContain('Ticks -eq 639012345678901234')
  expect(command).toContain('MainWindowHandle -eq 0')
  expect(command).toContain('automation|embedding')
  expect(command).not.toContain('Get-Process -Name')
  expect(writeFile.mock.calls[1][1]).toContain('FinalReleaseComObject')
  script.emit('close', 1)
  cleanup.emit('close', 0)
  await expect(run).resolves.toMatchObject({ reason: 'Microsoft Office timed out' })
  expect(spawn).toHaveBeenCalledTimes(2)
})

it.each([
  ['', false],
  ['ZEN_OFFICE_PID=4711,invalid\n', false],
  [marker + 'ZEN_OFFICE_EXITED=1\r\n', false],
  [marker, true]
] as const)('only checks a still-owned host on abnormal exit (%s)', async (output, expected) => {
  const script = childProcess()
  const cleanup = childProcess()
  spawn.mockReturnValueOnce(script).mockReturnValueOnce(cleanup)
  const run = recalculateWorkbook(input, 'required')
  await vi.advanceTimersByTimeAsync(0)
  script.stdout.emit('data', output)
  script.emit('close', 1)
  expect(spawn).toHaveBeenCalledTimes(expected ? 2 : 1)
  cleanup.emit('close', 0)
  await expect(run).resolves.toMatchObject({ status: 'failed' })
})
