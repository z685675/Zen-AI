import { spawn } from 'node:child_process'
import fsp from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import AdmZip from 'adm-zip'

type ConversionFormat = OfficeRenderFormat | 'xlsx'
export type OfficeRenderFormat = 'docx' | 'pptx'
export type RenderValidationMode = 'auto' | 'required' | 'skip'

export interface OfficeRenderResult {
  status: 'rendered' | 'unavailable' | 'failed'
  renderer?: 'libreoffice' | 'microsoft-office'
  pdf?: Buffer
  workbook?: Buffer
  reason?: string
}

const RENDER_TIMEOUT_MS = 60_000

export async function renderOfficeBufferToPdf(
  format: OfficeRenderFormat,
  buffer: Buffer,
  mode: RenderValidationMode
): Promise<OfficeRenderResult> {
  return convert(format, buffer, mode)
}

export function recalculateWorkbook(buffer: Buffer, mode: RenderValidationMode) {
  return convert('xlsx', buffer, mode)
}

// Never enable macros, refresh links, or open an embedded executable in an unattended host.
export function passivePackage(buffer: Buffer) {
  const entries = new AdmZip(buffer).getEntries()
  if (entries.length > 5000 || entries.reduce((n, e) => n + e.header.size, 0) > 64 * 1024 * 1024) return false
  return entries.every((entry) => {
    // pptxgenjs emits empty container directories even when the deck has no objects.
    if (entry.header.size === 0 && (entry.isDirectory || entry.entryName.endsWith('/'))) return true
    if (
      !/\/printerSettings\/printerSettings\d+\.bin$/i.test(entry.entryName) &&
      /(?:\.bin$|macrosheets\/|externalLinks\/|connections\.xml|queryTables\/|activeX\/|embeddings\/)/i.test(
        entry.entryName
      )
    )
      return false
    if (!/\.(xml|rels)$/i.test(entry.entryName)) return true
    const xml = entry
      .getData()
      .toString('utf8')
      .replace(/&#(x[0-9a-f]+|\d+);/gi, (_, value: string) => {
        const code = value.toLowerCase().startsWith('x') ? Number.parseInt(value.slice(1), 16) : Number(value)
        return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ''
      })
    if (
      /<!DOCTYPE|macroEnabled|\bDDE(?:AUTO)?\b|INCLUDETEXT|INCLUDEPICTURE|<ddeLink|<oleLink|(?:WEBSERVICE|IMAGE|STOCKHISTORY)\s*\(|\bRTD\s*\(|\bCALL\s*\(|\bREGISTER\.ID\s*\(|\|[^<>]*!/i.test(
        xml
      ) ||
      xml.includes(String.fromCharCode(0))
    )
      return false
    return (
      !/\.rels$/i.test(entry.entryName) ||
      !(xml.match(/<[^>]+>/g) ?? []).some(
        (tag) => /TargetMode\s*=\s*["']External/i.test(tag) && !/\/hyperlink["']/i.test(tag)
      )
    )
  })
}

async function convert(
  format: ConversionFormat,
  buffer: Buffer,
  mode: RenderValidationMode
): Promise<OfficeRenderResult> {
  if (mode === 'skip' || process.env.VITEST)
    return { status: 'unavailable', reason: 'Office execution skipped or disabled in tests' }
  if (!passivePackage(buffer))
    return {
      status: 'unavailable',
      reason: 'Package safety limits, active content or external resources prevent unattended conversion'
    }
  const tempDir = await fsp.mkdtemp(path.join(tmpdir(), 'zen-office-render-'))
  const inputPath = path.join(tempDir, 'input.' + format)
  const outputPath = path.join(tempDir, 'out', format === 'xlsx' ? 'input.xlsx' : 'input.pdf')
  try {
    await fsp.mkdir(path.dirname(outputPath))
    await fsp.writeFile(inputPath, buffer)
    const libreOffice = await findLibreOfficeExecutable()
    const microsoft = () => renderWithMicrosoftOffice(format, inputPath, outputPath, tempDir)
    if (process.platform === 'win32' && format === 'xlsx') {
      const result = await microsoft()
      if (result.status === 'rendered' || !libreOffice) return result
      await fsp.rm(outputPath, { force: true })
    }
    if (libreOffice) return await renderWithLibreOffice(libreOffice, inputPath, outputPath, tempDir)
    if (process.platform === 'win32') return await microsoft()
    return {
      status: 'unavailable',
      reason: 'LibreOffice is not installed and Microsoft Office automation requires Windows'
    }
  } finally {
    await fsp.rm(tempDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 }).catch(() => undefined)
  }
}

async function renderWithLibreOffice(
  executable: string,
  inputPath: string,
  outputPath: string,
  tempDir: string
): Promise<OfficeRenderResult> {
  const profileUri = pathToFileURL(path.join(tempDir, 'profile')).href
  const result = await runProcess(
    executable,
    [
      `-env:UserInstallation=${profileUri}`,
      '--headless',
      '--nologo',
      '--nodefault',
      '--nolockcheck',
      '--convert-to',
      path.extname(outputPath).slice(1),
      '--outdir',
      path.dirname(outputPath),
      inputPath
    ],
    RENDER_TIMEOUT_MS
  )
  if (result.exitCode !== 0) {
    return {
      status: 'failed',
      renderer: 'libreoffice',
      reason: result.stderr || result.stdout || `LibreOffice exited with code ${result.exitCode}`
    }
  }
  try {
    return {
      status: 'rendered',
      renderer: 'libreoffice',
      [outputPath.endsWith('.xlsx') ? 'workbook' : 'pdf']: await fsp.readFile(outputPath)
    }
  } catch (error) {
    return {
      status: 'failed',
      renderer: 'libreoffice',
      reason: `LibreOffice did not create the output: ${errorMessage(error)}`
    }
  }
}

// Avoid two checks racing to attach to the same single-instance Office application.
const pendingHosts = new Map<ConversionFormat, Promise<void>>()
async function renderWithMicrosoftOffice(
  format: ConversionFormat,
  inputPath: string,
  outputPath: string,
  tempDir: string
) {
  const previous = pendingHosts.get(format)
  let release!: () => void
  const current = new Promise<void>((resolve) => {
    release = resolve
  })
  pendingHosts.set(format, current)
  try {
    await previous
    return await convertPrivateCopy(format, inputPath, outputPath, tempDir)
  } finally {
    release()
    if (pendingHosts.get(format) === current) pendingHosts.delete(format)
  }
}

async function convertPrivateCopy(
  format: ConversionFormat,
  inputPath: string,
  outputPath: string,
  tempDir: string
): Promise<OfficeRenderResult> {
  const scriptPath = path.join(tempDir, 'render-office.ps1')
  await fsp.writeFile(scriptPath, MICROSOFT_OFFICE_RENDER_SCRIPT, 'utf8')
  const result = await runProcess(
    path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, inputPath, outputPath, format],
    RENDER_TIMEOUT_MS,
    format
  )
  if (result.exitCode !== 0) {
    const stageMatches = [...result.stdout.matchAll(/^ZEN_OFFICE_STAGE=([a-z0-9_-]+)$/gm)]
    const lastStage = stageMatches[stageMatches.length - 1]?.[1]
    const stageSuffix = lastStage ? ` (stage: ${lastStage})` : ''
    return {
      status: result.exitCode === 44 ? 'unavailable' : 'failed',
      renderer: 'microsoft-office',
      reason:
        result.exitCode === 44
          ? result.stdout.split(/\r?\n/)[0] || 'Microsoft Office unavailable'
          : result.exitCode === 124
            ? `Microsoft Office timed out${stageSuffix}`
            : `Microsoft Office could not convert the private copy${stageSuffix}`
    }
  }
  try {
    return {
      status: 'rendered',
      renderer: 'microsoft-office',
      [outputPath.endsWith('.xlsx') ? 'workbook' : 'pdf']: await fsp.readFile(outputPath)
    }
  } catch (error) {
    return {
      status: 'failed',
      renderer: 'microsoft-office',
      reason: `Microsoft Office did not create the output: ${errorMessage(error)}`
    }
  }
}

async function findLibreOfficeExecutable() {
  const pathEntries = (process.env.PATH || '').split(path.delimiter).filter((directory) => path.isAbsolute(directory))
  const candidates = [
    ...pathEntries.flatMap((directory) => [path.join(directory, 'soffice.exe'), path.join(directory, 'soffice')]),
    ...(process.platform === 'win32'
      ? [
          path.join(process.env.ProgramFiles || 'C:\\Program Files', 'LibreOffice', 'program', 'soffice.exe'),
          path.join(
            process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)',
            'LibreOffice',
            'program',
            'soffice.exe'
          )
        ]
      : ['/usr/bin/soffice', '/usr/local/bin/soffice', '/Applications/LibreOffice.app/Contents/MacOS/soffice'])
  ]
  for (const candidate of new Set(candidates)) {
    try {
      await fsp.access(candidate)
      return candidate
    } catch {
      // Continue through known executable locations.
    }
  }
  return undefined
}

// DCOM hosts can outlive PowerShell. Never search for a replacement PID or kill by image name.
async function cleanupOfficeHost(executable: string, format: ConversionFormat, stdout: string) {
  const owned = stdout.match(/^ZEN_OFFICE_PID=(\d+),(\d+)$/m)
  if (!owned || /^ZEN_OFFICE_EXITED=1$/m.test(stdout)) return
  const name = { xlsx: 'EXCEL', pptx: 'POWERPNT', docx: 'WINWORD' }[format]
  const command = String.raw`
$ErrorActionPreference = 'Stop'
$p = Get-Process -Id ${owned[1]}
if ($p.ProcessName -ne '${name}' -or $p.StartTime.ToUniversalTime().Ticks -ne ${owned[2]}) { exit }
$hostInfo = Get-CimInstance Win32_Process -Filter "ProcessId=${owned[1]}"
if ($hostInfo.CommandLine -notmatch '(?:^|\s)[-/](automation|embedding)\b') { exit }
$p.Refresh()
if (!$p.HasExited -and $p.MainWindowHandle -eq 0 -and $p.StartTime.ToUniversalTime().Ticks -eq ${owned[2]}) {
  $p.Kill()
  [void]$p.WaitForExit(1200)
}
`
  await new Promise<void>((resolve) => {
    const cleanup = spawn(executable, ['-NoProfile', '-NonInteractive', '-Command', command], {
      windowsHide: true,
      stdio: 'ignore',
      timeout: 4000
    })
    cleanup.once('error', () => resolve())
    cleanup.once('close', () => resolve())
  })
}

function runProcess(executable: string, args: string[], timeoutMs: number, office?: ConversionFormat) {
  return new Promise<{ exitCode: number; stdout: string; stderr: string }>((resolve) => {
    const child = spawn(executable, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    let settled = false
    let timedOut = false
    let grace: NodeJS.Timeout | undefined
    const finish = (code: number) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearTimeout(grace)
      const done = () => resolve({ exitCode: timedOut ? 124 : code, stdout: stdout.trim(), stderr: stderr.trim() })
      if (office) {
        // Keep the queue locked until the private host check finishes.
        void cleanupOfficeHost(executable, office, stdout).then(done, done)
      } else done()
    }
    const timer = setTimeout(() => {
      timedOut = true
      stderr = 'Renderer timed out'
      if (office) {
        // Give finally a chance to release COM. Only terminate the script itself
        // here, as an Office process may have acquired a user window.
        grace = setTimeout(() => {
          if (child.exitCode === null) child.kill()
          finish(124)
        }, 1500)
        return
      }
      if (process.platform === 'win32' && child.pid && child.exitCode === null) {
        const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe')
        const cleanup = spawn(taskkill, ['/T', '/F', '/PID', String(child.pid)], {
          windowsHide: true,
          stdio: 'ignore',
          timeout: 4000
        })
        cleanup.on('error', () => child.kill())
        cleanup.on('close', () => {
          if (child.exitCode === null) child.kill()
        })
      } else child.kill()
      finish(124)
    }, timeoutMs)
    timer.unref()
    child.stdout.on('data', (chunk) => {
      if (stdout.length < 4096) stdout += String(chunk)
    })
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 4096) stderr += String(chunk)
    })
    child.on('error', (error) => {
      stderr = `${stderr}\n${error.message}`
      finish(error.message.includes('ENOENT') ? 44 : 1)
    })
    child.on('close', (code) => finish(code ?? 1))
  })
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

const MICROSOFT_OFFICE_RENDER_SCRIPT = String.raw`
param([string]$InputPath, [string]$OutputPath, [string]$Format)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$application = $null
$document = $null
$name = @{pptx='POWERPNT';docx='WINWORD';xlsx='EXCEL'}[$Format]
$prog = @{pptx='PowerPoint';docx='Word';xlsx='Excel'}[$Format]
# An automation host from the preceding check may still be releasing COM references.
for ($n=0; $n -lt 8 -and (Get-Process -Name $name -ErrorAction SilentlyContinue); $n++) {
  Start-Sleep -Milliseconds 200
}
if (Get-Process -Name $name -ErrorAction SilentlyContinue) { Write-Output 'Office already in use, refusing to attach'; exit 44 }
$owned = $false
$stage = 'init'
try {
  $stage = 'com-create'
  $started = [DateTime]::UtcNow
  try { $application = New-Object -ComObject "$prog.Application" } catch { Write-Output 'Office COM unavailable'; exit 44 }
  $stage = 'verify-host'
  $hosts = @(Get-CimInstance Win32_Process -Filter "Name='$name.exe'")
  if ($hosts.Count -ne 1 -or $hosts[0].CommandLine -notmatch '(?:^|\s)[-/](automation|embedding)\b') {
    Write-Output 'Cannot confirm a private automation process'; exit 44
  }
  $privateProcess = Get-Process -Id $hosts[0].ProcessId
  if ($privateProcess.StartTime.ToUniversalTime() -lt $started -or $privateProcess.MainWindowHandle -ne 0) {
    Write-Output 'Cannot confirm a private automation process'; exit 44
  }
  $owned = $true
  [Console]::Out.WriteLine("ZEN_OFFICE_PID=$($privateProcess.Id),$($privateProcess.StartTime.ToUniversalTime().Ticks)")
  [Console]::Out.Flush()
  if ($Format -eq 'xlsx') { Start-Sleep -Milliseconds 900 }
  $stage = 'configure'
  $application.AutomationSecurity = 3
  if ($Format -eq 'pptx') {
    $application.DisplayAlerts = 1
    $stage = 'open'; Write-Output "ZEN_OFFICE_STAGE=$stage"
    $document = $application.Presentations.Open($InputPath, $true, $true, $false)
    $stage = 'export'; Write-Output "ZEN_OFFICE_STAGE=$stage"
    $document.SaveAs($OutputPath, 32)
  } elseif ($Format -eq 'docx') {
    $application.Visible = $false
    $application.DisplayAlerts = 0
    $stage = 'open'; Write-Output "ZEN_OFFICE_STAGE=$stage"
    $document = $application.Documents.Open($InputPath, $false, $true, $false)
    $stage = 'export'; Write-Output "ZEN_OFFICE_STAGE=$stage"
    $document.ExportAsFixedFormat($OutputPath, 17)
  } else {
    $application.Visible = $false
    $application.DisplayAlerts = $false
    $application.EnableEvents = $false
    $application.AskToUpdateLinks = $false
    $stage = 'open'; Write-Output "ZEN_OFFICE_STAGE=$stage"
    $document = $application.Workbooks.Open($InputPath, 0, $true)
    $stage = 'recalc'; Write-Output "ZEN_OFFICE_STAGE=$stage"
    $application.CalculateFullRebuild()
    $stage = 'save'; Write-Output "ZEN_OFFICE_STAGE=$stage"
    $document.SaveCopyAs($OutputPath)
  }
} catch {
  Write-Output "ZEN_OFFICE_STAGE=$stage"
  exit 1
} finally {
  try {
    if ($null -ne $document) {
      try {
        if ($Format -eq 'pptx') { $document.Close() } else { $document.Close($false) }
      } finally {
        [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($document)
      }
    }
  } finally {
    if ($null -ne $application) {
      if ($owned) {
        for ($attempt = 0; $attempt -lt 5; $attempt++) {
          $privateProcess.Refresh()
          if ($privateProcess.HasExited -or $privateProcess.MainWindowHandle -ne 0) { break }
          try { $application.Quit(); break } catch { Start-Sleep -Milliseconds 300 }
        }
      }
      [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($application)
      $document = $null
      $application = $null
      [GC]::Collect()
      [GC]::WaitForPendingFinalizers()
      if ($owned -and $privateProcess.WaitForExit(1200)) { Write-Output 'ZEN_OFFICE_EXITED=1' }
    }
  }
}
`
