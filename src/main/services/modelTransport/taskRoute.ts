import { AsyncLocalStorage } from 'node:async_hooks'

export type BusinessNode = 'nas' | 'cloud'
export interface TaskRoute {
  ownerNode?: BusinessNode
  selected?: (node: BusinessNode) => void
}

// Main-process context only. Nothing is added to the URL, HTTP headers or IPC payload.
const tasks = new AsyncLocalStorage<TaskRoute>()
export const currentTaskRoute = () => tasks.getStore()
export function taskFetch(request: typeof fetch, context: TaskRoute): typeof fetch {
  return (input, init) => tasks.run(context, () => request(input, init))
}
