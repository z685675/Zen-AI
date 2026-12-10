import { getDataPath } from '@main/utils'
import type { GetAgentSessionResponse } from '@types'

import { agentMessageRepository } from '../../database/sessionMessageRepository'
import {
  buildContinuationContext,
  queueContinuationMemory,
  readContinuationHistory,
  resolveContinuationAttachmentPaths
} from './continuation'
import type { OpenCodeProcess } from './process'

/** Called before the first v2 binding is published, inside the active run lease. */
export async function continueOpenCodeV1(
  session: GetAgentSessionResponse,
  runtime: Pick<OpenCodeProcess, 'client'>,
  nativeId: string,
  usableInput: number,
  signal: AbortSignal
) {
  const rows = await agentMessageRepository.readOpenCodeUpgradeTranscript(session.id)
  if (!rows.length) return
  signal.throwIfAborted()
  // Large transcripts remain fully available in the Zen display history.
  const selected: ReturnType<typeof readContinuationHistory> = []
  let bytes = 0
  for (let i = rows.length - 1; i >= 0 && selected.length < 20_000; i--) {
    const row = rows[i]
    const size = Buffer.byteLength(row.content)
    if (bytes + size > 64 * 1024 ** 2) break
    bytes += size
    try {
      selected.push(...readContinuationHistory([row]))
    } catch {
      // Leave an unparseable entry in Zen's history while continuing from valid rows.
    }
  }
  if (selected.length) {
    const limit = Math.min(24_000, Math.max(512, Math.floor(usableInput / 2)))
    const history = selected.reverse()
    const attachmentPaths = await resolveContinuationAttachmentPaths(history, session.accessible_paths, {
      sessionId: session.id,
      storage: getDataPath('Files'),
      signal
    })
    signal.throwIfAborted()
    await queueContinuationMemory(
      runtime.client,
      nativeId,
      buildContinuationContext(history, undefined, limit, attachmentPaths),
      signal
    )
  }
  signal.throwIfAborted()
  // Keep original display payloads intact. Read-only labels come from row metadata.
  await agentMessageRepository.markOpenCodeUpgradeHistory(session.id)
}
