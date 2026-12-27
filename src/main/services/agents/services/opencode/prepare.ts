import fs from 'node:fs/promises'
import path from 'node:path'

import { config as apiConfigService } from '@main/apiServer/config'
import { validateModelId } from '@main/apiServer/utils'
import { configManager } from '@main/services/ConfigManager'
import { readProfile } from '@main/services/memory/UserProfileMemory'
import { modelCapacityService } from '@main/services/ModelCapacityService'
import { getVisionOcrAuthorizationGeneration } from '@main/services/vision/visionOcrLifecycle'
import { getDataPath, getResourcePath, toAsarUnpackedPath } from '@main/utils'
import { getOpenCodeAgentMode } from '@shared/agents/opencodeMode'
import packs from '@shared/config/skill-packs.lock.json'
import type { GetAgentSessionResponse, Provider } from '@types'

import { assertCurrent, onScopeInvalidated, scopeStamp } from '../../../accountScope'
import { onProfileChanged } from '../../../memory/profileRevision'
import { rememberRuntimeProvider } from '../../../vision/visionOcrLifecycle'
import { SkillRepository } from '../../skills/SkillRepository'
import { prepareAutomationSession } from '../automation/bridge'
import { getAutomationProfile } from '../automation/profile'
import { buildOpenCodeConfig, OPENCODE_DATA_DIRECTORY } from './config'
import { getOpenCodeProcess } from './process'
import { getOpenCodeInputDirectory } from './workspace'

// Keep a session prefix stable even across idle process recycling and model switches.
const profiles = new Map<string, string>()
onScopeInvalidated(() => profiles.clear())
onProfileChanged(() => profiles.clear())
export async function prepareOpenCodeRuntime(
  session: GetAgentSessionResponse,
  signal: AbortSignal,
  options?: {
    provider?: Provider
    modelId?: string
    effort?: string
    imageAutoResize?: boolean
    onStarting?: () => void
    diagnosticId?: string
    onInputBudget?: (tokens: number) => void
    visionAuthorizationGeneration?: number
    visionOcrPolicy?: { offlineOnly?: boolean; uploadAllowed?: boolean }
  }
) {
  const lease = scopeStamp(session.id)
  const authorizationGeneration = options?.visionAuthorizationGeneration ?? getVisionOcrAuthorizationGeneration()
  session = await prepareAutomationSession(session)
  const model = options?.provider ? options : await validateModelId(session.model)
  if (!model.provider || !model.modelId || !session.accessible_paths[0])
    throw new Error('New assistant model/workspace unavailable')
  assertCurrent(lease)
  rememberRuntimeProvider({ ...model.provider })
  await modelCapacityService.getSnapshot()
  const automation = getAutomationProfile(session)
  const build = !automation && getOpenCodeAgentMode(session.configuration?.permission_mode) !== 'plan'
  const desktopControlEnabled = build && configManager.getDesktopControlEnabled()
  const skillPaths: string[] = []
  if (!automation) {
    const skills = await SkillRepository.getInstance().list()
    const canonical = (id: string) => id.toLowerCase().replace(/^zen-/, '')
    const installed = new Set(
      skills.flatMap((skill) => [canonical(skill.folderName), canonical(skill.name || skill.folderName)])
    )
    skillPaths.push(
      ...skills
        .filter((skill) => skill.isEnabled && skill.folderName !== 'desktop-control')
        .map((skill) => path.join(getDataPath('Skills'), skill.folderName))
    )
    const builtinRoot = path.join(session.accessible_paths[0], '.agents', 'skills')
    const builtinFolders = await fs.readdir(builtinRoot, { withFileTypes: true }).catch(() => [])
    for (const folder of builtinFolders) {
      if (
        folder.isDirectory() &&
        !folder.isSymbolicLink() &&
        folder.name !== 'desktop-control' &&
        !installed.has(canonical(folder.name))
      )
        skillPaths.unshift(path.join(builtinRoot, folder.name))
    }
    // A legacy/custom workspace may not contain the new builtin skill mirror.
    // Read the packaged definitions in place; do not overwrite the user's files.
    if (session.configuration?.legacy_continuation) {
      const resources = toAsarUnpackedPath(getResourcePath())
      const template = JSON.parse(
        await fs.readFile(path.join(resources, 'builtin-agents', 'cherry-fusion', 'agent.json'), 'utf8')
      )
      const mirrored = new Set(
        builtinFolders.filter((folder) => folder.isDirectory() && !folder.isSymbolicLink()).map((folder) => folder.name)
      )
      for (const name of Array.isArray(template.skills) ? template.skills : []) {
        if (
          typeof name !== 'string' ||
          name === 'desktop-control' ||
          !/^[a-zA-Z0-9_-]+$/.test(name) ||
          installed.has(canonical(name)) ||
          mirrored.has(name)
        )
          continue
        const folder = path.join(resources, 'skills', name)
        if (!(await fs.stat(path.join(folder, 'SKILL.md')).catch(() => undefined))?.isFile())
          throw new Error('Bundled assistant skill is missing; reinstall or repair the app')
        skillPaths.unshift(folder)
      }
    }
    if (build) {
      const resources = toAsarUnpackedPath(getResourcePath())
      for (const folder of skillPaths) installed.add(canonical(path.basename(folder)))
      for (const pack of packs) {
        if (installed.has(pack.name)) continue
        const folder = pack.local
          ? path.join(resources, pack.source.replace(/^resources\//, ''))
          : path.join(resources, 'office-skills', pack.name)
        if (!(await fs.stat(path.join(folder, 'SKILL.md')).catch(() => undefined))?.isFile())
          throw new Error('Bundled assistant skill is missing: ' + pack.name)
        skillPaths.push(folder)
      }
    }
  }
  if (desktopControlEnabled) {
    const folder = path.join(toAsarUnpackedPath(getResourcePath()), 'skills', 'desktop-control')
    if (!(await fs.stat(path.join(folder, 'SKILL.md')).catch(() => undefined))?.isFile())
      throw new Error('Bundled desktop-control skill is missing; reinstall or repair the app')
    skillPaths.unshift(folder)
  }
  const api = await apiConfigService.get()
  const selected = session.configuration?.opencode_mcp_ids
  const integrationIds =
    selected?.length && build ? await (await import('./mcpIntegrations')).resolveAssistantMcpIds(selected) : []
  const config = buildOpenCodeConfig({
    session,
    provider: model.provider,
    modelId: model.modelId,
    skillPaths,
    api,
    desktopControlEnabled,
    integrationIds,
    effort: options?.effort ?? session.configuration?.reasoning_effort,
    imageAutoResize: options?.imageAutoResize,
    inputDirectory: getOpenCodeInputDirectory(getDataPath(OPENCODE_DATA_DIRECTORY), session.id)
  })
  const limits = config.providers['zen-selected'].models[model.modelId].limit
  options?.onInputBudget?.(limits.input - config.compaction.buffer)
  const visionModel = model.provider.models.find((candidate) => candidate.id === model.modelId)
  assertCurrent(lease)
  const runtime = await getOpenCodeProcess(
    session.id,
    session.accessible_paths[0],
    config,
    [...session.accessible_paths, ...skillPaths],
    signal,
    options?.onStarting,
    options?.diagnosticId,
    model.provider.type === 'new-api' ? model.modelId : undefined,
    integrationIds,
    build && visionModel
      ? {
          provider: model.provider,
          model: visionModel,
          workspaceRoots: session.accessible_paths,
          authorizationGeneration,
          ...options?.visionOcrPolicy
        }
      : undefined
  )
  if (!automation && runtime.profileSnapshot === undefined) {
    const profileKey = JSON.stringify([
      session.id,
      runtime.scope?.ownerKey,
      runtime.profileVersion,
      lease.generation,
      lease.revision
    ])
    const snapshot = profiles.get(profileKey) ?? (await readProfile(runtime.scope).catch(() => ''))
    assertCurrent(lease)
    if (runtime.skillsStale) {
      runtime.stop()
      throw Error('Profile changed during startup')
    }
    profiles.delete(profileKey)
    profiles.set(profileKey, snapshot)
    if (profiles.size > 256) profiles.delete(profiles.keys().next().value!)
    runtime.profileSnapshot = snapshot
  }
  return runtime
}
