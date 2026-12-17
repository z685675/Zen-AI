import { isRoutableApiRequest } from '@shared/clientConnections'
import { isZenManagedApiHost } from '@shared/config/zenProvider'

import { type BusinessNode, taskFetch } from '../modelTransport/taskRoute'
import { limitedBytes } from './protocol'

async function missing(response: Response, video: boolean): Promise<boolean> {
  if (response.status !== (video ? 400 : 404)) return false
  try {
    const text = new TextDecoder().decode(await limitedBytes(response, 4096)).trim()
    const code = video ? 'task_not_exist' : 'job_unavailable'
    if (text === code) return true
    const value = JSON.parse(text)
    return (
      value === code ||
      value?.code === code ||
      value?.error?.code === code ||
      (value?.code == null && value?.message === code)
    )
  } catch {
    return false
  }
}

// Used only after verifying the stored provider binding. Selection is tentative
// until the caller has parsed and validated a successful status response.
export async function locateMediaTask<T>(
  request: typeof fetch,
  url: string,
  readStatus: (get: typeof fetch) => Promise<T>,
  found: (node: BusinessNode) => void
): Promise<T> {
  if (!isZenManagedApiHost(url) || !isRoutableApiRequest(url, 'GET')) throw new Error('invalid_task_route')
  const path = new URL(url).pathname
  const video = /^\/v1\/videos\/[^/]+$/.test(path)
  if (!video && !/^\/api\/image-studio\/jobs\/by-submission\/[^/]+$/.test(path)) throw new Error('invalid_task_route')
  let candidate: BusinessNode | undefined
  const value = await readStatus(async (input, init) => {
    if (input !== url || init?.method !== 'GET' || init.body != null) throw new Error('invalid_task_route')
    const first = await taskFetch(request, {
      selected: (node) => {
        candidate = node
      }
    })(url, init)
    let response = first
    if (candidate && (await missing(first, video))) {
      init.signal?.throwIfAborted()
      const other = candidate === 'nas' ? 'cloud' : 'nas'
      response = await taskFetch(request, { ownerNode: other })(url, init)
      candidate = other
    }
    if (response.ok && response.status !== 200) throw new Error('invalid_task_status')
    return response
  })
  if (!candidate) throw new Error('task_owner_unavailable')
  found(candidate)
  return value
}
