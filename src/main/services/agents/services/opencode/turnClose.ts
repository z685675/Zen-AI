import type { PermitReceipt } from '@shared/utils/modelDailyQuotaTurn'
export type CloseReport = { turnId: string; items: readonly PermitReceipt[]; outstanding: number }
type Reason = 'success' | 'cancel' | 'error' | 'stop'
type Closer = () => Promise<PermitReceipt>
type Slot = {
  active: number
  detach: () => Closer | undefined
  close?: Closer
  started?: boolean
  receipt?: PermitReceipt
}

export class TurnClose {
  private slots = new Map<string, Slot>()
  private sealed = false
  private grace?: ReturnType<typeof setTimeout>
  private expiry?: ReturnType<typeof setTimeout>
  private completed = Promise.withResolvers<CloseReport>()
  readonly done = this.completed.promise
  private finished = false
  constructor(
    readonly id: string,
    private abortRequests: (reason: string) => void = () => {},
    private deadlineAt = Infinity
  ) {}
  get open() {
    return !this.sealed
  }
  retain(permit: string, detach: Slot['detach']) {
    if (this.sealed) throw Error('Turn closing')
    const slot: Slot = this.slots.get(permit) ?? { active: 0, detach }
    this.slots.set(permit, slot)
    slot.active++
    let released = false
    return () => {
      if (released) return
      released = true
      slot.active--
      if (this.sealed && !slot.active) this.start(slot)
    }
  }
  private report(): CloseReport {
    const slots = [...this.slots.values()]
    return {
      turnId: this.id,
      items: slots.map((s) => s.receipt ?? { state: 'pending' }),
      outstanding: slots.filter((s) => !s.receipt).length
    }
  }
  private complete() {
    if (this.finished || this.report().outstanding) return
    this.finished = true
    clearTimeout(this.grace)
    clearTimeout(this.expiry)
    this.completed.resolve(this.report())
    this.slots.clear()
  }
  private start(slot: Slot) {
    if (slot.started || this.finished) return
    slot.started = true
    const close = slot.close
    if (!close) {
      slot.receipt = { state: 'unknown', reason: 'invalid' }
      this.complete()
      return
    }
    void Promise.resolve()
      .then(close)
      .catch((): PermitReceipt => ({ state: 'unknown', reason: 'transport' }))
      .then((receipt) => {
        if (this.finished) return
        slot.receipt = receipt
        this.complete()
      })
  }
  abort(reason: string) {
    if (!this.sealed) void this.finish('cancel', 0)
    else this.abortRequests(reason)
  }
  finish(reason: Reason, waitMs = 3000) {
    if (!this.sealed) {
      this.sealed = true
      // Publish all closers before abort can synchronously release an in-flight request.
      for (const slot of this.slots.values()) slot.close = slot.detach()
      this.expiry = setTimeout(() => {
        for (const slot of this.slots.values()) slot.receipt ??= { state: 'unknown', reason: 'deadline' }
        this.complete()
      }, 8000)
      this.grace = setTimeout(
        () => {
          this.abortRequests('Drain deadline')
          for (const slot of this.slots.values()) this.start(slot)
        },
        reason === 'success' ? Math.max(0, Math.min(3000, this.deadlineAt - Date.now())) : 500
      )
      if (reason !== 'success') this.abortRequests(reason)
      for (const slot of this.slots.values()) if (slot.active === 0) this.start(slot)
      this.complete()
    } else if (reason !== 'success') this.abortRequests(reason)
    return this.wait(waitMs)
  }
  wait(ms: number): Promise<CloseReport> {
    if (this.finished) return this.done
    if (ms <= 0) return Promise.resolve(this.report())
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(this.report()), ms)
      void this.done.then((report) => {
        clearTimeout(timer)
        resolve(report)
      })
    })
  }
}
