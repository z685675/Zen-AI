import path from 'node:path'

import { t } from '@main/utils/locales'
import { dialog } from 'electron'

import { windowService } from '../../../WindowService'

/** MCP requests do not carry the native tool-call ID. Never create an invisible tool-card approval. */
export async function confirmAssistantFileOverwrite(file: string, taskSignal: AbortSignal) {
  if (taskSignal.aborted) return false
  const window = windowService.getMainWindow()
  if (!window || window.isDestroyed()) return false
  // Keep this bounded below the product MCP timeout; cancellation also closes the macOS parented sheet.
  const signal = AbortSignal.any([taskSignal, AbortSignal.timeout(90_000)])
  const fileName = path.basename(file) || file
  const message = t('assistantFileSafety.message').replace('{{fileName}}', fileName)
  const detail = `${t('assistantFileSafety.detail')}\n\n${t('assistantFileSafety.pathLabel')}${file}`
  try {
    const { response } = await dialog.showMessageBox(window, {
      type: 'question',
      title: t('assistantFileSafety.title'),
      message,
      detail,
      buttons: [t('assistantFileSafety.cancelButton'), t('assistantFileSafety.confirmButton')],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
      signal
    })
    return !signal.aborted && response === 1
  } catch {
    return false
  }
}

async function confirmInstallation(message: string, detail: string, allow: string, taskSignal: AbortSignal) {
  const parent = windowService.getMainWindow()
  if (taskSignal.aborted || !parent || parent.isDestroyed()) return false
  const timeout = new AbortController()
  const timer = setTimeout(() => timeout.abort(), 90_000)
  timer.unref()
  const signal = AbortSignal.any([taskSignal, timeout.signal])
  let cancel = () => {}
  try {
    const denied = new Promise<boolean>((resolve) => {
      cancel = () => resolve(false)
      signal.addEventListener('abort', cancel, { once: true })
    })
    const approval = dialog
      .showMessageBox(parent, {
        type: 'question',
        message,
        detail,
        buttons: [t('assistantFileSafety.installCancel'), allow],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
        signal
      })
      .then(({ response }) => response === 1 && !signal.aborted && !parent.isDestroyed())
    return await Promise.race([approval, denied])
  } catch {
    return false
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', cancel)
  }
}

export function confirmPythonPackages(
  curated: string[],
  community: string[],
  offline: boolean,
  taskSignal: AbortSignal
) {
  return confirmInstallation(
    t('assistantFileSafety.installQuestion'),
    [
      offline ? t('assistantFileSafety.installOffline') : t('assistantFileSafety.installOnline'),
      curated.length && t('assistantFileSafety.curatedPackages') + '\n' + curated.join(', '),
      community.length && t('assistantFileSafety.communityPackages') + '\n' + community.join(', ')
    ]
      .filter(Boolean)
      .join('\n\n'),
    t('assistantFileSafety.installAllow'),
    taskSignal
  )
}

export function confirmSkillInstall(
  source: { tier: 'official' | 'curated' | 'community'; id: string; url: string },
  reason: string | undefined,
  taskSignal: AbortSignal
) {
  const label =
    source.tier === 'official'
      ? t('assistantFileSafety.skillOfficial')
      : source.tier === 'curated'
        ? t('assistantFileSafety.skillCurated')
        : t('assistantFileSafety.skillCommunity')
  return confirmInstallation(
    reason ? t('assistantFileSafety.skillQuestion') : t('assistantFileSafety.marketplaceQuestion'),
    [
      label,
      source.id,
      source.url,
      ...(reason ? [t('assistantFileSafety.skillReason') + '\n' + reason] : []),
      t('assistantFileSafety.skillWarning')
    ].join('\n\n'),
    reason ? t('assistantFileSafety.skillAllow') : t('assistantFileSafety.installAllow'),
    taskSignal
  )
}
