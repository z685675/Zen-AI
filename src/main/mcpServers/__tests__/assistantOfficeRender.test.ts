import type * as ChildProcess from 'node:child_process'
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

it('limits Excel retries to the three selected operations and parses only safe diagnostics', async () => {
  const child = childProcess()
  spawn.mockReturnValueOnce(child)
  const run = recalculateWorkbook(input, 'required')
  await vi.advanceTimersByTimeAsync(0)
  const script = writeFile.mock.calls[1][1] as string
  expect(script.match(/Invoke-ExcelStep '[a-z]+'/g)).toEqual([
    "Invoke-ExcelStep 'open'",
    "Invoke-ExcelStep 'recalc'",
    "Invoke-ExcelStep 'save'"
  ])
  expect(script).toContain("$code -notin @('0x80010001','0x800AC472')")
  expect(script).toContain('$retry -ge 2')
  expect(script).toContain('300 * ($retry + 1)')
  expect(script).toContain("Start-OfficeStage 'export'")
  child.stdout.emit('data', 'ZEN_OFFICE_STAGE=com-create\r\nZEN_OFFICE_STAGE_MS=20\r\nZEN_OFFICE_STAGE=save\r\n')
  child.stdout.emit('data', 'ZEN_OFFICE_STAGE_MS=925\r\nZEN_OFFICE_HRESULT=0x800AC472\r\n')
  child.stdout.emit('data', 'ZEN_OFFICE_STAGE=secret\nZEN_OFFICE_HRESULT=0x80010001 secret.xlsx\n')
  child.emit('close', 1)
  const result = await run
  expect(result.diagnostics).toEqual({
    stage: 'save',
    stageMs: 925,
    hresult: '0x800AC472',
    timings: { 'com-create': 20, save: 925 }
  })
  expect(JSON.stringify(result)).not.toContain('secret')
})

it('times a stalled stage without extending the host timeout', async () => {
  const child = childProcess()
  spawn.mockReturnValueOnce(child)
  const run = recalculateWorkbook(input, 'required')
  await vi.advanceTimersByTimeAsync(500)
  child.stdout.emit('data', 'ZEN_OFFICE_STAGE=open\r\n')
  await vi.advanceTimersByTimeAsync(61_000)
  await expect(run).resolves.toMatchObject({ status: 'failed', diagnostics: { stage: 'open', stageMs: 59_500 } })
})

it('does not forward raw COM startup output on unavailable hosts', async () => {
  const child = childProcess()
  spawn.mockReturnValueOnce(child)
  const run = recalculateWorkbook(input, 'required')
  await vi.advanceTimersByTimeAsync(0)
  child.stdout.emit('data', 'secret.xlsx\nZEN_OFFICE_STAGE=com-create\nZEN_OFFICE_HRESULT=0x80040154\n')
  child.emit('close', 44)
  const result = await run
  expect(result.diagnostics?.hresult).toBe('0x80040154')
  expect(result.reason).not.toContain('secret')
})

it.runIf(process.platform === 'win32')('executes the retry helper against simulated COM failures', async () => {
  const { execFileSync } = await vi.importActual<typeof ChildProcess>('node:child_process')
  const child = childProcess()
  spawn.mockReturnValueOnce(child)
  const run = recalculateWorkbook(input, 'required')
  await vi.advanceTimersByTimeAsync(0)
  child.emit('close', 1)
  await run
  const script = writeFile.mock.calls[1][1] as string
  const helpers = script.slice(
    script.indexOf('$stageTimer = $null'),
    script.indexOf("try {\n  Start-OfficeStage 'com-create'")
  )
  const command =
    helpers +
    `
function Start-Sleep($Milliseconds) { [Console]::WriteLine("delay=$Milliseconds") }
foreach ($hr in @(0x80010001,0x800AC472,0x80004005)) {
  $tries = 0
  try {
    Invoke-ExcelStep 'open' {
      $script:tries++
      if ($hr -ne 0x80010001 -or $tries -lt 3) {
        throw [Runtime.InteropServices.COMException]::new("secret.xlsx", $hr)
      }
    }
  } catch { [Console]::WriteLine("failure=$(Get-OfficeHResult $_)") }
  [Console]::WriteLine("tries=$tries")
}
Write-OfficeElapsed
`
  const output = execFileSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')],
    { encoding: 'utf8', windowsHide: true, timeout: 4000 }
  )
  expect(output.match(/(?:delay|tries|failure)=\w+/g)).toEqual([
    'delay=300',
    'delay=600',
    'tries=3',
    'delay=300',
    'delay=600',
    'failure=0x800AC472',
    'tries=3',
    'failure=0x80004005',
    'tries=1'
  ])
  expect(output.match(/ZEN_OFFICE_STAGE_MS=\d+/g)).toHaveLength(3)
  expect(output).not.toContain('secret')
})
