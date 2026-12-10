import { createHmac, randomBytes } from 'node:crypto'

const secret = randomBytes(32)
export const DESKTOP_CONTEXT_HEADER = 'X-Zen-Desktop-Context'

export function desktopContextKey(contextId: string) {
  return createHmac('sha256', secret).update(contextId).digest('hex')
}
