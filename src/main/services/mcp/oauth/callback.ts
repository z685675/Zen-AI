import { randomBytes, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'

import { assertCurrent, onScopeInvalidated, type ScopeLease } from '../../accountScope'

export class CallBackServer {
  readonly flowId = randomUUID()
  readonly state = this.flowId + '.' + randomBytes(32).toString('hex')
  private result = Promise.withResolvers<string>()
  private verifier?: string
  private stage: 'created' | 'waiting' | 'received' | 'exchanging' | 'closed' = 'created'
  private readonly server = createServer((req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    if (!req.url?.startsWith(this.path + '?')) {
      res.writeHead(404).end()
      return
    }
    const url = new URL(req.url, 'http://127.0.0.1')
    const values = url.searchParams
    if (req.method !== 'GET' || req.socket.remoteAddress !== '127.0.0.1' || req.url?.split('?')[0] !== this.path) {
      res.writeHead(404).end()
      return
    }
    if (
      this.stage !== 'waiting' ||
      values.has('error') ||
      values.getAll('state').length !== 1 ||
      values.get('state') !== this.state ||
      values.getAll('code').length !== 1 ||
      !values.get('code')
    ) {
      res.writeHead(400).end()
      return
    }
    try {
      this.check()
    } catch {
      res.writeHead(401).end()
      return
    }
    this.stage = 'received'
    this.result.resolve(values.get('code')!)
    res.writeHead(200, { 'Content-Type': 'text/plain;charset=utf-8' }).end('Authorization received. Return to Zen AI.')
  })
  private unwatch: () => void
  private timer: ReturnType<typeof setTimeout>
  private deadline: number
  constructor(
    private lease: ScopeLease,
    readonly path = '/oauth/callback',
    timeout = 300000
  ) {
    assertCurrent(lease)
    this.deadline = Date.now() + Math.min(timeout, 300000)
    void this.result.promise.catch(() => {})
    this.unwatch = onScopeInvalidated(() => {
      try {
        assertCurrent(lease)
      } catch {
        this.close()
      }
    })
    this.timer = setTimeout(() => this.close(), Math.min(timeout, 300000))
    this.timer.unref?.()
  }
  private check() {
    assertCurrent(this.lease)
    if (Date.now() >= this.deadline || this.stage === 'closed') throw Error('OAuth flow expired')
  }
  saveVerifier(value: string) {
    this.check()
    if (!value || this.stage !== 'created' || this.verifier) throw Error('Invalid PKCE sequence')
    this.verifier = value
  }
  takeVerifier() {
    this.check()
    if (this.stage !== 'exchanging' || !this.verifier) throw Error('Invalid OAuth exchange')
    const value = this.verifier
    this.verifier = undefined
    return value
  }
  async listen(port: number) {
    this.check()
    if (!this.verifier || this.stage !== 'created') throw Error('Missing PKCE')
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', () => {
        this.close()
        reject(Error('OAuth callback unavailable'))
      })
      this.server.listen(port, '127.0.0.1', () => resolve())
    })
    try {
      this.check()
    } catch (e) {
      this.server.close()
      throw e
    }
    this.stage = 'waiting'
    return (this.server.address() as { port: number }).port
  }
  async exchange(id: string, finish: (code: string) => Promise<void>) {
    if (id !== this.flowId) throw Error('Wrong OAuth flow')
    const code = await this.result.promise
    this.check()
    if (this.stage !== 'received') throw Error('OAuth callback already consumed')
    this.stage = 'exchanging'
    try {
      await finish(code)
      this.check()
    } finally {
      this.close()
    }
  }
  close() {
    this.stage = 'closed'
    this.verifier = undefined
    clearTimeout(this.timer)
    this.unwatch()
    this.result.reject(Error('OAuth authorization cancelled or expired'))
    this.server.close()
    this.server.closeAllConnections()
  }
}
