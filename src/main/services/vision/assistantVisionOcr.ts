import fs from 'node:fs/promises'
import path from 'node:path'

import { app } from 'electron'

import { VisionOcrCache, visionHash } from './visionOcrCache'
import { classifyVisionOcrError, VisionOcrError } from './visionOcrError'
import { readAuthorizedVisionFile, takeVisionAttachments } from './visionOcrFiles'
import {
  computeVisionProviderAuthFingerprint,
  getVisionOcrAccountGeneration,
  registerVisionOcrScope
} from './visionOcrLifecycle'
import {
  normalizeVisionOcrImage,
  type VisionOcrCallback,
  VisionOcrCredentials,
  visionOcrService,
  visionPageHash,
  type VisionTurnRunner
} from './visionOcrService'
import type { Model, Provider } from '@types'

const cache = new VisionOcrCache()

export type AuthorizedVisionModel = {
  provider: Provider
  model: Model
  workspaceRoots: readonly string[]
  offlineOnly?: boolean
  uploadAllowed?: boolean
  authorizationGeneration?: number
}

export function createAssistantVisionScope(
  sessionId: string,
  directory: string,
  endpoint: string,
  original: AuthorizedVisionModel
) {
  const { provider, model, offlineOnly, uploadAllowed } = structuredClone(original)
  const workspaceRoots = original.workspaceRoots.map((root) => path.resolve(root))
  const rootIdentities = Promise.all(
    workspaceRoots.map(async (root) => [root, await fs.realpath(root).catch(() => '')] as const)
  ).then((roots) => new Map(roots))
  const attachmentRoot = path.resolve(directory, '.zen-ai', 'ui-attachments', sessionId)
  const broadRoots = (['home', 'desktop', 'documents', 'downloads', 'temp'] as const).flatMap((name) => {
    try {
      return [app.getPath(name)]
    } catch {
      return []
    }
  })
  let revoked = false
  const generation = getVisionOcrAccountGeneration()
  const cacheScope = fs
    .realpath(directory)
    .then((real) =>
      cache.open({
        accountGen: generation,
        providerEndpointHash: visionHash(JSON.stringify([provider.id, endpoint])),
        normalizedWorkspaceHash: visionHash(process.platform === 'win32' ? real.toLowerCase() : real),
        sessionId
      })
    )
    .catch(() => undefined)

  let current:
    | {
        signal: AbortSignal
        controller: AbortController
        credentials: VisionOcrCredentials
        runTurn: VisionTurnRunner
        attachments: ReadonlyMap<string, string>
      }
    | undefined

  const endTurn = () => {
    current?.controller.abort()
    current = undefined
  }
  const revoke = () => {
    revoked = true
    endTurn()
    void cacheScope.then((scope) => scope?.close())
    unregister()
  }
  const unregister = registerVisionOcrScope(sessionId, revoke, {
    providerId: provider.id,
    authFingerprint: computeVisionProviderAuthFingerprint(provider as unknown as Record<string, unknown>),
    modelId: model.id
  })
  const extract: VisionOcrCallback = Object.assign(
    async (input: Parameters<VisionOcrCallback>[0]) => {
      const turn = current
      if (revoked || !turn || turn.signal.aborted) throw new VisionOcrError('turn_invalid')
      const signal = AbortSignal.any([turn.signal, ...(input.signal ? [input.signal] : [])])
      try {
        const languages = input.languages ?? []
        if (
          !Array.isArray(languages) ||
          languages.length > 8 ||
          languages.some((language) => typeof language !== 'string' || !/^[\w-]{1,32}$/.test(language)) ||
          (input.mode !== undefined && input.mode !== 'auto' && input.mode !== 'accurate') ||
          (input.imageBytes !== undefined && !Buffer.isBuffer(input.imageBytes))
        )
          throw new VisionOcrError('format_incompatible')
        const policy = {
          offlineOnly,
          uploadAllowed: uploadAllowed !== false,
          workspaceRoots,
          rootIdentities: await rootIdentities,
          attachmentRoot,
          turnAttachments: turn.attachments,
          ...(broadRoots.length ? { broadRoots } : {})
        }
        const hasRenderedPage = input.imageBytes !== undefined
        const { bytes, format } = await readAuthorizedVisionFile(input.file, policy, signal, {
          readContent: !hasRenderedPage
        })
        if (hasRenderedPage && format !== 'pdf') throw new VisionOcrError('format_incompatible')
        const image = await normalizeVisionOcrImage(hasRenderedPage ? input.imageBytes! : bytes, signal)
        const scope = await cacheScope
        if (!scope) throw new VisionOcrError('upload_denied')
        signal.throwIfAborted()
        const text = await scope.run(visionPageHash(image, model.id, languages, input.mode ?? 'auto'), signal, (shared) =>
          visionOcrService.extract({
            provider,
            model,
            endpoint,
            credentials: turn.credentials,
            image,
            languages,
            signal: AbortSignal.any([shared, turn.signal]),
            runTurn: turn.runTurn
          })
        )
        signal.throwIfAborted()
        return text
      } catch (error) {
        throw classifyVisionOcrError(error, signal)
      }
    },
    { modelId: model.id }
  )
  return {
    extract,
    revoked: () => revoked,
    beginTurn: (prompt: string, signal: AbortSignal, runTurn: VisionTurnRunner) => {
      endTurn()
      if (revoked || signal.aborted) return
      const controller = new AbortController()
      current = {
        controller,
        signal: AbortSignal.any([controller.signal, signal]),
        credentials: new VisionOcrCredentials(provider.apiKey),
        runTurn,
        attachments: takeVisionAttachments(sessionId, prompt)
      }
    },
    credentials: () => current?.credentials,
    endTurn,
    revoke
  }
}
