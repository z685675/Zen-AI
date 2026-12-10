import { type ChildProcess, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { accessSync, constants, statSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createConnection } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { getResourcePath, toAsarUnpackedPath } from '@main/utils'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { app } from 'electron'

export type CuaDriverRuntime = { client: Pick<Client, 'listTools' | 'callTool'>; stop: () => Promise<void> }

export function findCuaDriverBinary(): string | undefined {
  if (process.platform !== 'darwin' && process.platform !== 'win32') return undefined
  const windows = process.platform === 'win32'
  const exeName = windows ? 'cua-driver.exe' : 'cua-driver'
  const candidates = [
    ...(!app.isPackaged ? [process.env.CUA_DRIVER_PATH] : []),
    toAsarUnpackedPath(path.join(getResourcePath(), 'cua-driver', exeName)),
    ...(process.resourcesPath ? [path.join(process.resourcesPath, 'cua-driver', exeName)] : [])
  ]
  if (!app.isPackaged) {
    if (windows && process.env.LOCALAPPDATA) {
      const programs = path.join(process.env.LOCALAPPDATA, 'Programs')
      for (const vendor of ['Cua', 'trycua']) {
        candidates.push(path.join(programs, vendor, 'cua-driver', 'bin', exeName))
      }
    }
    if (!windows) candidates.push('/Applications/CuaDriver.app/Contents/MacOS/cua-driver')
    for (const directory of (process.env.PATH ?? '').split(path.delimiter)) {
      if (path.isAbsolute(directory)) candidates.push(path.join(directory, exeName))
    }
  }
  return candidates.find((candidate): candidate is string => {
    if (!candidate || !path.isAbsolute(candidate)) return false
    try {
      if (!statSync(candidate).isFile()) return false
      accessSync(candidate, windows ? constants.F_OK : constants.X_OK)
      return true
    } catch {
      return false
    }
  })
}

function embeddedEnvironment(): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (
      value !== undefined &&
      /^(PATH|SYSTEMROOT|WINDIR|TEMP|TMP|TMPDIR|HOME|USERPROFILE|LOCALAPPDATA|APPDATA|LANG|LC_.*)$/i.test(key)
    ) {
      env[key] = value
    }
  }
  return {
    ...env,
    CUA_DRIVER_EMBEDDED: '1',
    CUA_DRIVER_HOST_BUNDLE_ID: 'com.z685675.ZenAI',
    CUA_DRIVER_RS_TELEMETRY_ENABLED: '0',
    DO_NOT_TRACK: '1'
  }
}

function probeEndpoint(endpoint: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection(endpoint)
    const finish = (ready: boolean) => {
      socket.destroy()
      resolve(ready)
    }
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
    socket.setTimeout(250, () => finish(false))
  })
}

async function waitForExit(exited: Promise<void>, timeout: number): Promise<boolean> {
  const timer = new AbortController()
  try {
    return await Promise.race([exited.then(() => true), delay(timeout, false, { signal: timer.signal })])
  } finally {
    timer.abort()
  }
}

async function stopDaemon(child: ChildProcess, exited: Promise<void>) {
  // The embedded daemon watches the inherited stdin even if Electron crashes.
  if (child.stdin && !child.stdin.writableEnded) child.stdin.end()
  if (await waitForExit(exited, 1500)) return
  child.kill('SIGKILL')
  if (!(await waitForExit(exited, 1000))) throw new Error('Cua Driver daemon did not exit after termination')
}

export async function launchCuaDriver(
  binary: string,
  signal: AbortSignal,
  onExit: () => void
): Promise<CuaDriverRuntime> {
  // Use a short base path on macOS because sockaddr_un has a 104 byte limit.
  const directory = await mkdtemp(path.join(process.platform === 'darwin' ? '/tmp' : os.tmpdir(), 'zen-cua-'))
  const endpoint =
    process.platform === 'win32'
      ? `\\\\.\\pipe\\zen-ai-cua-${randomBytes(24).toString('hex')}`
      : path.join(directory, 'driver.sock')
  const lifetime = new AbortController()
  const startup = AbortSignal.any([signal, lifetime.signal, AbortSignal.timeout(12_000)])
  const env = embeddedEnvironment()
  let child: ChildProcess | undefined
  let exited: Promise<void> | undefined
  let stopping: Promise<void> | undefined
  const client = new Client({ name: 'Zen AI', version: '1.0.0' })
  const transport = new StdioClientTransport({
    command: binary,
    args: ['mcp', '--embedded', '--socket', endpoint],
    env,
    cwd: directory,
    stderr: 'ignore',
    // Preserve native screenshot content for OpenCode's image resize stage.
    maxBufferSize: 32 * 1024 * 1024
  })
  const unexpectedExit = () => {
    if (lifetime.signal.aborted) return
    lifetime.abort(new Error('Cua Driver connection closed'))
    onExit()
  }
  const stop = () => {
    if (stopping) return stopping
    lifetime.abort()
    stopping = Promise.resolve()
      .then(async () => {
        const results = await Promise.allSettled([client.close(), child && exited && stopDaemon(child, exited)])
        const failure = results.find((result) => result.status === 'rejected')
        if (failure?.status === 'rejected') throw failure.reason
        await rm(directory, { recursive: true, force: true })
      })
      .catch((error: unknown) => {
        stopping = undefined
        throw error
      })
    return stopping
  }
  try {
    startup.throwIfAborted()
    child = spawn(
      binary,
      [
        'serve',
        '--embedded',
        '--permission-mode',
        'standard',
        '--socket',
        endpoint,
        '--pid-file',
        path.join(directory, 'driver.pid')
      ],
      {
        env: { ...env, CUA_DRIVER_PARENT_LIVENESS_STDIN: '1' },
        cwd: directory,
        windowsHide: true,
        stdio: ['pipe', 'ignore', 'ignore']
      }
    )
    child.stdin?.on('error', () => {})
    exited = new Promise<void>((resolve) => child!.once('close', () => resolve()))
    child.on('error', unexpectedExit)
    child.once('exit', unexpectedExit)
    client.onclose = unexpectedExit
    while (!(await probeEndpoint(endpoint))) await delay(75, undefined, { signal: startup })
    startup.throwIfAborted()
    await client.connect(transport, { signal: startup, timeout: 6000 })
    startup.throwIfAborted()
    return { client, stop }
  } catch (error) {
    const failure = lifetime.signal.reason ?? error
    await stop()
    throw failure
  }
}
