import { useAppSelector } from '@renderer/store'
import { type ActiveTodoInfo, selectActiveTodoInfo } from '@renderer/store/messageBlock'

export type { ActiveTodoInfo }

/**
 * Hook to get active todo info for a specific topic.
 * Keeps the latest plan in the current turn, including its final snapshot.
 */
export const useActiveTodos = (topicId: string): ActiveTodoInfo | undefined =>
  useAppSelector((state) => selectActiveTodoInfo(state, topicId))
