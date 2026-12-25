import { createHash } from 'node:crypto'

import { VisionOcrError } from './visionOcrError'

export const visionHash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex')

export type VisionOcrScope = {
  accountGen: number
  providerEndpointHash: string
  normalizedWorkspaceHash: string
  sessionId: string
}

type Entry = { scope: string; sessionId: string; text: string; bytes: number; expires: number }
type Flight = { controller: AbortController; promise: Promise<string>; waiters: number }
const TTL = 30 * 60_000

export class VisionOcrCache {
  private entries = new Map<string, Entry>()
  private bytes = 0

  open(scope: VisionOcrScope) {
    const scopeKey = JSON.stringify([
      scope.accountGen,
      scope.providerEndpointHash,
      scope.normalizedWorkspaceHash,
      scope.sessionId
    ])
    const flights = new Map<string, Flight>()
    let scopeGeneration = 0
    let closed = false

    const clear = () => {
      scopeGeneration++
      for (const [key, entry] of this.entries) if (entry.scope === scopeKey) this.remove(key, entry)
      for (const flight of flights.values()) flight.controller.abort()
      flights.clear()
    }
    return {
      clear,
      close: () => {
        closed = true
        clear()
      },
      run: async (pageContentHash: string, signal: AbortSignal, load: (signal: AbortSignal) => Promise<string>) => {
        signal.throwIfAborted()
        if (closed) throw new VisionOcrError('turn_invalid')
        const generation = scopeGeneration
        const key = JSON.stringify([scopeKey, pageContentHash])
        const now = Date.now()
        for (const [id, entry] of this.entries) if (entry.expires <= now) this.remove(id, entry)
        const cached = this.entries.get(key)
        if (cached) {
          this.entries.delete(key)
          this.entries.set(key, cached)
          return cached.text
        }
        let flight = flights.get(key)
        if (!flight) {
          const controller = new AbortController()
          flight = {
            controller,
            waiters: 0,
            promise: Promise.resolve().then(async () => {
              controller.signal.throwIfAborted()
              const text = await load(controller.signal)
              controller.signal.throwIfAborted()
              if (scopeGeneration !== generation || closed) throw new VisionOcrError('turn_invalid')
              const bytes = Buffer.byteLength(text, 'utf8')
              if (bytes && bytes <= 16 * 1024 * 1024) {
                const previous = this.entries.get(key)
                if (previous) this.remove(key, previous)
                this.entries.set(key, {
                  scope: scopeKey,
                  sessionId: scope.sessionId,
                  text,
                  bytes,
                  expires: Date.now() + TTL
                })
                this.bytes += bytes
                this.trim(scope.sessionId)
              }
              return text
            })
          }
          const stored = flight
          flights.set(key, stored)
          const remove = () => {
            if (flights.get(key) === stored) flights.delete(key)
          }
          void stored.promise.then(remove, remove)
        }
        const current = flight
        current.waiters++
        return new Promise<string>((resolve, reject) => {
          let settled = false
          const stop = () => finish(() => reject(signal.reason))
          const revoke = () => finish(() => reject(new VisionOcrError('turn_invalid')))
          const finish = (deliver: () => void) => {
            if (settled) return
            settled = true
            signal.removeEventListener('abort', stop)
            current.controller.signal.removeEventListener('abort', revoke)
            if (--current.waiters === 0 && flights.get(key) === current) {
              flights.delete(key)
              current.controller.abort()
            }
            deliver()
          }
          signal.addEventListener('abort', stop, { once: true })
          current.controller.signal.addEventListener('abort', revoke, { once: true })
          current.promise.then(
            (text) => {
              if (!signal.aborted) finish(() => resolve(text))
            },
            (error) => {
              if (!signal.aborted) finish(() => reject(error))
            }
          )
        })
      }
    }
  }

  private remove(key: string, entry: Entry) {
    this.entries.delete(key)
    this.bytes -= entry.bytes
  }

  private trim(sessionId: string) {
    const session = [...this.entries].filter(([, entry]) => entry.sessionId === sessionId)
    for (const [key, entry] of session.slice(0, Math.max(0, session.length - 50))) this.remove(key, entry)
    for (const [key, entry] of this.entries) {
      if (this.entries.size <= 200 && this.bytes <= 16 * 1024 * 1024) break
      this.remove(key, entry)
    }
  }
}
