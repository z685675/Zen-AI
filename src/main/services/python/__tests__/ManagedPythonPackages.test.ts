import fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { preparePythonPackages } from '../ManagedPythonPackages'
vi.unmock('node:fs/promises')
vi.unmock('node:os')
vi.unmock('node:path')
let root: string
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(tmpdir(), 'zen-pkg-'))
})
afterEach(async () => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  await fs.rm(root, { recursive: true, force: true })
})
function host() {
  return {
    root,
    env: {},
    python: 'private-python',
    profile: '3',
    offline: true,
    run: vi.fn(async () => ({ exitCode: 0 })),
    resolveProxy: vi.fn(async () => 'PROXY proxy.invalid:9876'),
    resolveUv: vi.fn(async (): Promise<string | null> => 'uv')
  }
}
it('requires approval for a fresh isolated install and reuses a canonical cache offline', async () => {
  const h = host()
  const opts = { packages: ['shapely', 'ezdxf'], approvePackages: vi.fn(async () => true) }
  const target = await preparePythonPackages(opts, h)
  expect(h.run).toHaveBeenCalledWith(
    'uv',
    expect.arrayContaining(['--offline', '--target', '--only-binary', 'ezdxf==1.4.2']),
    expect.objectContaining({ timeoutMs: expect.any(Number) })
  )
  expect(h.resolveProxy).not.toHaveBeenCalled()
  h.resolveUv.mockResolvedValue(null)
  expect(await preparePythonPackages({ packages: ['ezdxf', 'shapely'] }, h)).toBe(target)
  expect(h.run).toHaveBeenCalledTimes(1)
  await expect(preparePythonPackages({ packages: ['trimesh'] }, h)).rejects.toThrow('uv unavailable')
})
it('rejects malformed packages and does not publish failed or declined installs', async () => {
  const h = host()
  for (const p of [
    '--index-url',
    'trimesh; echo',
    'http://example.invalid',
    '--extra-index-url',
    'foo/xx',
    'foo\\x',
    'git+ssh://x',
    'foo@x',
    'foo[x]',
    'foo bar',
    'foo\n',
    '.foo',
    'numpy==1',
    'foo>=1',
    'foo==1.0rc1'
  ]) {
    await expect(preparePythonPackages({ packages: [p] }, h)).rejects.toThrow('supported')
  }
  await expect(preparePythonPackages({ packages: ['trimesh'] }, h)).rejects.toThrow('approval')
  expect(h.run).not.toHaveBeenCalled()
  const opts = { packages: ['trimesh'], approvePackages: async () => true }
  h.run.mockResolvedValueOnce({ exitCode: 1 }).mockRejectedValueOnce(new Error('timed out'))
  await expect(preparePythonPackages(opts, h)).rejects.toThrow('Offline')
  await expect(preparePythonPackages(opts, h)).rejects.toThrow('timed out')
  expect(await fs.readdir(path.join(root, 'packages'))).toEqual([])
})

it('passes proxy settings to uv alone and retries within one deadline', async () => {
  vi.stubEnv('HTTPS_PROXY', 'http://localhost:8877')
  for (const key of ['UV_OFFLINE', 'UV_NO_INDEX', 'PIP_NO_INDEX', 'UV_DEFAULT_INDEX', 'UV_INDEX_URL'])
    vi.stubEnv(key, undefined)
  const now = vi.spyOn(Date, 'now').mockReturnValue(1000)
  const h = host()
  h.offline = false
  h.run.mockImplementationOnce(async () => {
    now.mockReturnValue(61000)
    return { exitCode: 1 }
  })
  await preparePythonPackages({ packages: ['shapely'], approvePackages: async () => true }, h)
  expect(h.resolveProxy).not.toHaveBeenCalled()
  expect(h.env).toEqual({})
  expect(h.run).toHaveBeenNthCalledWith(
    1,
    'uv',
    expect.not.arrayContaining(['--index-url']),
    expect.objectContaining({
      env: expect.objectContaining({ HTTPS_PROXY: 'http://localhost:8877' }),
      timeoutMs: 60000
    })
  )
  expect(h.run).toHaveBeenNthCalledWith(
    2,
    'uv',
    expect.arrayContaining(['--index-url', 'https://mirrors.ustc.edu.cn/pypi/simple']),
    expect.objectContaining({ timeoutMs: 30000 })
  )
})
it.each(['UV_INDEX_URL', 'UV_DEFAULT_INDEX', 'UV_OFFLINE'])('never replaces configured %s', async (key) => {
  vi.stubEnv(key, key === 'UV_OFFLINE' ? '1' : 'https://index.invalid')
  const h = host()
  h.offline = false
  h.run.mockResolvedValue({ exitCode: 1 })
  await expect(preparePythonPackages({ packages: ['trimesh'], approvePackages: async () => true }, h)).rejects.toThrow()
  expect(h.run).toHaveBeenCalledTimes(1)
  if (key !== 'UV_OFFLINE')
    expect(h.run).toHaveBeenCalledWith(
      'uv',
      expect.any(Array),
      expect.objectContaining({ env: expect.objectContaining({ [key]: 'https://index.invalid' }) })
    )
})

it('resolves only the approved index without credentials, never exposing resolver errors to the script', async () => {
  for (const key of [
    'UV_OFFLINE',
    'PIP_NO_INDEX',
    'UV_NO_INDEX',
    'UV_DEFAULT_INDEX',
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'ALL_PROXY',
    'SOCKS_PROXY'
  ]) {
    vi.stubEnv(key, undefined)
    vi.stubEnv(key.toLowerCase(), undefined)
  }
  vi.stubEnv('UV_INDEX_URL', 'https://example:private@index.invalid/simple/?private=yes')
  const h = host()
  h.offline = false
  h.resolveProxy.mockRejectedValue(new Error('unavailable'))
  const opts = { packages: ['ezdxf'], approvePackages: async () => true }
  await expect(preparePythonPackages({ ...opts, approvePackages: async () => false }, h)).rejects.toThrow('approval')
  expect(h.resolveProxy).not.toHaveBeenCalled()
  await preparePythonPackages(opts, h)
  expect(h.resolveProxy).toHaveBeenCalledExactlyOnceWith('https://index.invalid/simple/')
  expect(h.env).toEqual({})
})

it('separates normalized pinned requirements from community wheels and rejects conflicting pins', async () => {
  const h = host()
  const approvePackages = vi.fn(async () => true)
  await preparePythonPackages(
    { packages: ['IfCOpenShell', 'qrcode==8.2', 'pydub', 'ezdxf', 'python_pptx', 'PYTHON.PPTX'], approvePackages },
    h
  )
  expect(approvePackages).toHaveBeenCalledWith(
    ['ezdxf==1.4.2', 'python-pptx==1.0.2'],
    ['ifcopenshell', 'pydub', 'qrcode==8.2'],
    true
  )
  expect(h.run).toHaveBeenCalledWith(
    expect.anything(),
    expect.arrayContaining(['--only-binary', ':all:', '--offline', 'qrcode==8.2']),
    expect.anything()
  )
  for (const packages of [['python_pptx==9'], ['qrcode', 'QRCODE==2'], Array(9).fill('ok')])
    await expect(preparePythonPackages({ packages, approvePackages }, h)).rejects.toThrow('Unsupported')
  await expect(preparePythonPackages({ packages: ['custom'], approvePackages: async () => false }, h)).rejects.toThrow(
    'approval'
  )
  expect(h.run).toHaveBeenCalledOnce()
})
