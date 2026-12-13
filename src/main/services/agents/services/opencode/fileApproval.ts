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

export async function confirmPythonPackages(packages: string[], offline: boolean, taskSignal: AbortSignal) {
  const parent = windowService.getMainWindow()
  if (taskSignal.aborted || !parent || parent.isDestroyed()) return false
  const signal = AbortSignal.any([taskSignal, AbortSignal.timeout(90000)])
  try {
    const { response } = await dialog.showMessageBox(parent, {
      type: 'question',
      message: t('assistantFileSafety.installQuestion'),
      detail:
        (offline ? t('assistantFileSafety.installOffline') : t('assistantFileSafety.installOnline')) +
        '\n\n' +
        packages.join(', '),
      buttons: [t('assistantFileSafety.installCancel'), t('assistantFileSafety.installAllow')],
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
