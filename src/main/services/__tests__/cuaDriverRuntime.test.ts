import { EventEmitter } from 'node:events'
import { stat } from 'node:fs/promises'
import { PassThrough } from 'node:stream'

import { expect, it, vi } from 'vitest'

import { launchCuaDriver } from '../cuaDriverRuntime'

const mocks = vi.hoisted(() => ({
  spawn: vi.fn(),
  connect: vi.fn(async () => {}),
  close: vi.fn(async () => {}),
  transport: vi.fn()
}))

vi.unmock('node:os')
vi.mock('node:child_process', () => ({ spawn: mocks.spawn }))
vi.mock('node:net', () => ({
  createConnection: () => {
    const socket = Object.assign(new EventEmitter(), { destroy: vi.fn(), setTimeout: vi.fn() })
    queueMicrotask(() => socket.emit('connect'))
    return socket
  }
}))
vi.mock('@main/utils', () => ({ getResourcePath: vi.fn(), toAsarUnpackedPath: vi.fn() }))
vi.mock('@modelcontextprotocol/sdk/client/index.js', () => ({
  Client: class {
    connect = mocks.connect
    close = mocks.close
  }
}))
vi.mock('@modelcontextprotocol/sdk/client/stdio.js', () => ({
  StdioClientTransport: class {
    constructor(options: unknown) {
      mocks.transport(options)
    }
  }
}))

it('retries a timed-out shutdown after the embedded daemon exits late', async () => {
  const stdin = new PassThrough()
  const end = vi.spyOn(stdin, 'end')
  const child = Object.assign(new EventEmitter(), { stdin, kill: vi.fn(() => true) })
  mocks.spawn.mockReturnValue(child)
  const onExit = vi.fn()
  const runtime = await launchCuaDriver('test-driver', new AbortController().signal, onExit)
  const { cwd } = mocks.spawn.mock.calls[0][2] as { cwd: string }
  try {
    const args = mocks.spawn.mock.calls[0][1] as string[]
    const endpoint = args[args.indexOf('--socket') + 1]
    expect(mocks.transport).toHaveBeenCalledWith(
      expect.objectContaining({ command: 'test-driver', args: ['mcp', '--embedded', '--socket', endpoint] })
    )

    const firstStop = runtime.stop()
    expect(runtime.stop()).toBe(firstStop)
    await expect(firstStop).rejects.toThrow('Cua Driver daemon did not exit after termination')
    expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL')
    expect((await stat(cwd)).isDirectory()).toBe(true)

    child.emit('exit', 0)
    child.emit('close', 0)
    const retry = runtime.stop()
    expect(retry).not.toBe(firstStop)
    expect(runtime.stop()).toBe(retry)
    await expect(retry).resolves.toBeUndefined()
    await expect(stat(cwd)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(end).toHaveBeenCalledOnce()
    expect(child.kill).toHaveBeenCalledOnce()
    expect(onExit).not.toHaveBeenCalled()
  } finally {
    child.emit('close', 0)
    await runtime.stop().catch(() => undefined)
  }
}, 10_000)
