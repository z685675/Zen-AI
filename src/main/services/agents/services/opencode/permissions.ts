import { type OpenCodeClient } from './client'
import { type NativeForm, type NativePermission, toolName } from './protocol'

export function permissionTool(action: string) {
  return action === 'subagent' ? 'subagent' : toolName(action)
}

/** Recover ephemeral prompts while an owned tool may be waiting. */
export function watchOpenCodePermissions(input: {
  client: Pick<OpenCodeClient, 'permissions' | 'forms'>
  sessionId: string
  signal: AbortSignal
  hasUnfinishedTools: () => boolean
  onPermission: (permission: NativePermission) => void
  onError: (error: unknown) => void
  intervalMs?: number
  ownsSession?: (id: string) => boolean | Promise<boolean>
  onQuestion?: (form: NativeForm) => void
}) {
  const controller = new AbortController()
  const signal = AbortSignal.any([input.signal, controller.signal])
  let checking = false
  const owns = (id: string) => id === input.sessionId || input.ownsSession?.(id)
  const timer = setInterval(() => {
    if (checking || signal.aborted || !input.hasUnfinishedTools()) return
    checking = true
    void Promise.all([input.client.permissions(signal), input.onQuestion ? input.client.forms(signal) : []])
      .then(async ([permissions, forms]) => {
        for (const permission of permissions) {
          if (typeof permission.id === 'string' && (await owns(permission.sessionID)) && !signal.aborted)
            input.onPermission(permission)
        }
        for (const form of forms) {
          if (typeof form.id === 'string' && (await owns(form.sessionID)) && !signal.aborted) input.onQuestion?.(form)
        }
      })
      .catch((error) => {
        if (!signal.aborted) input.onError(error)
      })
      .finally(() => {
        checking = false
      })
  }, input.intervalMs ?? 3000)
  timer.unref?.()
  return () => {
    clearInterval(timer)
    controller.abort('Permission watcher disposed')
  }
}
