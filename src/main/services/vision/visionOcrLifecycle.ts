let accountGeneration = 0
let authorizationGeneration = 0
const scopes = new Map<() => void, string>()

export const getVisionOcrAccountGeneration = () => accountGeneration
export const getVisionOcrAuthorizationGeneration = () => authorizationGeneration

export function registerVisionOcrScope(sessionId: string, revoke: () => void) {
  scopes.set(revoke, sessionId)
  return () => scopes.delete(revoke)
}

export function invalidateVisionOcrSession(sessionId: string) {
  authorizationGeneration++
  for (const [revoke, owner] of scopes) if (owner === sessionId) revoke()
}

export function invalidateVisionOcrAccount() {
  accountGeneration++
  authorizationGeneration++
  for (const revoke of scopes.keys()) revoke()
}

export function isVisionOcrProviderChange(action: string) {
  return /^llm\/(?:addProvider|updateProviders?|removeProvider|addModel|removeModel|updateModel)$/.test(action)
}
