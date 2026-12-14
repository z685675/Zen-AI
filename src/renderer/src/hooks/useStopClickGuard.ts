import { useCallback, useRef } from 'react'

const STOP_GUARD_MS = 400

export function useStopClickGuard(conversationId: string) {
  const lastSend = useRef<{ conversationId: string; time: number }>(null)
  const markSent = useCallback(() => {
    lastSend.current = { conversationId, time: performance.now() }
  }, [conversationId])
  const canStop = useCallback(() => {
    const send = lastSend.current
    return send?.conversationId !== conversationId || performance.now() - send.time >= STOP_GUARD_MS
  }, [conversationId])
  return { markSent, canStop }
}
