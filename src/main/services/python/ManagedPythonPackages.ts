import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'

import { getProxyEnvironment } from '@main/services/proxy/nodeProxy'

import { buildSanitizedSubprocessEnv } from '../subprocessEnv'

export const USTC_PYPI_INDEX = 'https://mirrors.ustc.edu.cn/pypi/simple'
const versions = {
  ezdxf: '1.4.2',
  shapely: '2.1.2',
  trimesh: '4.9.0',
  numpy: '2.2.6',
  scipy: '1.15.3',
  pandas: '2.3.3',
  matplotlib: '3.10.7',
  networkx: '3.5',
  openpyxl: '3.1.5',
  pillow: '11.3.0',
  'python-pptx': '1.0.2',
  reportlab: '4.4.4'
}
export const optionalPythonPackages = Object.keys(versions)
export const packagePattern = /^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?(?:==\d+(?:\.\d+){0,3})?$/i
export type PackageApproval = (curated: string[], community: string[], offline: boolean) => Promise<boolean>

function resolvePackages(input: unknown) {
  const invalid = () =>
    new Error('Unsupported package. Use 1-8 PyPI names with optional numeric ==version. Keep curated versions pinned.')
  if (!Array.isArray(input) || !input.length || input.length > 8) throw invalid()
  const specs = new Map<string, string>()
  const curated: string[] = [],
    community: string[] = []
  for (const raw of input) {
    if (typeof raw !== 'string' || raw.length > 128 || !packagePattern.test(raw)) throw invalid()
    const [id, version] = raw.toLowerCase().split('==')
    const name = id.replace(/[-_.]+/g, '-')
    const pin = Object.hasOwn(versions, name) ? versions[name as keyof typeof versions] : undefined
    if (pin && version && version !== pin) throw invalid()
    const spec = pin || version ? name + '==' + (pin || version) : name
    if (specs.has(name)) {
      if (specs.get(name) !== spec) throw invalid()
      continue
    }
    specs.set(name, spec)
    if (pin) curated.push(spec)
    else community.push(spec)
  }
  return { curated: curated.sort(), community: community.sort(), requirements: [...specs.values()].sort() }
}
export type PythonExecutionOptions = {
  cwd?: string
  timeoutMs?: number
  packages?: string[]
  approvePackages?: PackageApproval
  deadline?: number
  signal?: AbortSignal
}
type Installation = {
  root: string
  python: string
  profile: string
  env: NodeJS.ProcessEnv
  offline: boolean
  resolveUv: () => Promise<string | null>
  resolveProxy?: (url: string) => Promise<string>
  run: (
    exe: string,
    args: string[],
    options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number }
  ) => Promise<{ exitCode: number }>
}
// System PAC rules may exist only in Electron. Respect DIRECT and never forward index credentials.
async function installerProxy(host: Installation, index: string) {
  const env = buildSanitizedSubprocessEnv({}, 'python', getProxyEnvironment(process.env))
  if (!host.resolveProxy || Object.keys(env).some((key) => /^(https?|all|socks)_proxy$/i.test(key))) return env
  let timer: NodeJS.Timeout | undefined
  try {
    const url = new URL(index)
    if (!['https:', 'http:'].includes(url.protocol)) return env
    const route = await Promise.race([
      host.resolveProxy(url.origin + url.pathname),
      new Promise<string>((resolve) => {
        timer = setTimeout(() => resolve(''), 3000)
        timer.unref()
      })
    ])
    const match = /^(PROXY|HTTP|HTTPS|SOCKS5?)\s+(\[[\da-f:]+\]|[\w.-]+):(\d{1,5})$/i.exec(route.split(';')[0].trim())
    if (!match || Number(match[3]) < 1 || Number(match[3]) > 65535) return env
    const type = match[1].toLowerCase()
    const scheme = type.startsWith('socks') ? 'socks5' : type === 'https' ? 'https' : 'http'
    const proxy = scheme + '://' + match[2] + ':' + match[3]
    return { ...env, HTTP_PROXY: proxy, HTTPS_PROXY: proxy }
  } catch {
    return env
  } finally {
    clearTimeout(timer)
  }
}

export async function preparePythonPackages(options: PythonExecutionOptions, host: Installation) {
  const { curated, community, requirements } = resolvePackages(options.packages)
  const key = createHash('sha256')
    .update(JSON.stringify([host.python, host.profile, process.platform, process.arch, requirements]))
    .digest('hex')
  const root = path.join(host.root, 'packages')
  const target = path.join(root, key)
  const ready = async () => (await fs.readFile(path.join(target, '.ready'), 'utf8').catch(() => null)) === key
  options.signal?.throwIfAborted()
  if (await ready()) return target
  const uv = await host.resolveUv()
  if (!uv) throw new Error('uv unavailable. Use bundled packages or configure uv in the runtime settings.')
  const offline =
    host.offline ||
    [process.env.UV_OFFLINE, process.env.PIP_NO_INDEX, process.env.UV_NO_INDEX].some(
      (v) => v && !/^(false|0|no)$/i.test(v)
    )
  if (!(await options.approvePackages?.(curated, community, offline)))
    throw new Error('Package installation requires user approval. Use bundled packages instead.')
  options.signal?.throwIfAborted()
  await fs.mkdir(root, { recursive: true })
  // Only the installer receives proxy and index settings.
  const { UV_DEFAULT_INDEX, UV_INDEX_URL } = process.env
  const env = {
    ...host.env,
    ...(UV_DEFAULT_INDEX ? { UV_DEFAULT_INDEX } : {}),
    ...(UV_INDEX_URL ? { UV_INDEX_URL } : {}),
    UV_CACHE_DIR: path.join(root, 'uv-cache'),
    UV_NO_PROGRESS: '1'
  }
  const fallback = !offline && !UV_DEFAULT_INDEX && !UV_INDEX_URL
  const deadline = Math.min(Date.now() + 90000, options.deadline ?? Infinity)
  for (const mirror of fallback ? [false, true] : [false]) {
    options.signal?.throwIfAborted()
    const index = mirror ? USTC_PYPI_INDEX : UV_DEFAULT_INDEX || UV_INDEX_URL || 'https://pypi.org/simple/'
    const proxy = offline ? {} : await installerProxy(host, index)
    options.signal?.throwIfAborted()
    const stage = await fs.mkdtemp(path.join(root, '.install-'))
    try {
      const remaining = deadline - Date.now()
      if (remaining < 1000) throw new Error('Package installation deadline exceeded')
      const timeoutMs = fallback && !mirror ? Math.ceil((remaining * 2) / 3) : remaining
      const args = [
        '--no-config',
        '--no-python-downloads',
        ...(offline ? ['--offline'] : []),
        'pip',
        'install',
        '--only-binary',
        ':all:',
        '--python',
        host.python,
        '--target',
        stage,
        ...(mirror ? ['--index-url', USTC_PYPI_INDEX] : []),
        ...requirements
      ]
      try {
        const result = await host.run(uv, args, { cwd: stage, env: { ...env, ...proxy }, timeoutMs })
        if (result.exitCode !== 0)
          throw new Error(
            offline
              ? 'Offline package cache miss. Use bundled packages or retry online with approval.'
              : 'uv could not install compatible wheels. Use bundled packages or check network access.'
          )
      } catch (error) {
        options.signal?.throwIfAborted()
        if (fallback && !mirror) continue
        throw error
      }
      options.signal?.throwIfAborted()
      await fs.writeFile(path.join(stage, '.ready'), key, { flag: 'wx' })
      try {
        await fs.rename(stage, target)
      } catch (error) {
        if (!(await ready())) throw error
      }
      return target
    } finally {
      await fs.rm(stage, { recursive: true, force: true })
    }
  }
  throw new Error('Python package installation failed')
}

// Explicit sys.path works with the Windows embedded distribution and isolated mode.
export function packageArguments(args: string[], directory: string) {
  const prefix = 'import sys;sys.path.insert(0,sys.argv.pop(1));'
  if (args[3] === '-c')
    return [
      '-I',
      '-B',
      '-X',
      'utf8',
      '-c',
      prefix + "exec(compile(sys.argv.pop(1),'<string>','exec'))",
      directory,
      args[4]
    ]
  return [
    '-I',
    '-B',
    '-X',
    'utf8',
    '-c',
    prefix +
      "import runpy,os;sys.argv.pop(0);sys.path.insert(1,os.path.dirname(sys.argv[0]));runpy.run_path(sys.argv[0],run_name='__main__')",
    directory,
    ...args.slice(4)
  ]
}
