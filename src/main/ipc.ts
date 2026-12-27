import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { arch } from 'node:os'
import path from 'node:path'

import type { TokenUsageData } from '@cherrystudio/analytics-client'
import { loggerService } from '@logger'
import { isLinux, isMac, isPortable, isWin } from '@main/constant'
import { generateSignature } from '@main/integration/cherryai'
import anthropicService from '@main/services/AnthropicService'
import { getIpCountry } from '@main/utils/ipService'
import {
  autoDiscoverGitBash,
  getBinaryPath,
  getGitBashPathInfo,
  isBinaryExists,
  runInstallScript,
  validateGitBashPath
} from '@main/utils/process'
import { handleZoomFactor } from '@main/utils/zoom'
import type { SpanEntity, TokenUsage } from '@mcp-trace/trace-core'
import { DEFAULT_OPENCODE_AGENT_ID } from '@shared/config/agents'
import type { UpgradeChannel } from '@shared/config/constant'
import { MIN_WINDOW_HEIGHT, MIN_WINDOW_WIDTH } from '@shared/config/constant'
import { imageCanvasChannels } from '@shared/config/imageCanvas'
import type { LocalTransferConnectPayload } from '@shared/config/types'
import { IpcChannel } from '@shared/IpcChannel'
import { MODEL_CAPACITY_IPC } from '@shared/modelCapacity'
import { extractPdfText } from '@shared/utils/pdf'
import type {
  AgentPersistedMessage,
  FileMetadata,
  Notification,
  OcrProvider,
  OcrTask,
  Provider,
  Shortcut,
  SupportedOcrFile,
  ThemeMode
} from '@types'
import checkDiskSpace from 'check-disk-space'
import type { ProxyConfig } from 'electron'
import { BrowserWindow, dialog, ipcMain, session, shell, systemPreferences, webContents } from 'electron'
import fontList from 'font-list'

import {
  assertCurrent as checkReferenceOwner,
  captureAccount,
  scopeStamp as referenceStamp
} from './services/accountScope'
import { agentMessageRepository } from './services/agents/database'
import { captureReferenceInput, sealReferenceInput } from './services/agents/referenceGrants'
import { bootstrapBuiltinAgents } from './services/agents/services/builtin/BuiltinAgentBootstrap'
import { getSessionModelRecoveryIntent } from './services/agents/services/managedModelRecovery'
import { AssistantFileChangeStore } from './services/agents/services/opencode/fileChanges'
import { acquireSessionActivity, hasSessionActivity } from './services/agents/services/sessionActivity'
import { sessionService } from './services/agents/services/SessionService'
import { skillService } from './services/agents/skills/SkillService'
import { analyticsService } from './services/AnalyticsService'
import { apiServerService } from './services/ApiServerService'
import appService from './services/AppService'
import { AppUpdateService } from './services/AppUpdateService'
import {
  beginRendererDataOperation,
  endRendererDataOperation,
  markRendererDataCommitted
} from './services/AssistantDataOperationService'
import {
  checkAssistantEnvironment,
  importManagedPython,
  installManagedPython
} from './services/AssistantEnvironmentService'
import { allowAssistantExit } from './services/AssistantExitGuard'
import BackupManager from './services/BackupManager'
import { registerBrowserLiveIpc } from './services/browserLiveIpc'
import { browserLiveService } from './services/BrowserLiveService'
import CherryINOAuthService from './services/CherryINOAuthService'
import { getClientConnectionRouter } from './services/ClientConnectionService'
import { codeToolsService } from './services/CodeToolsService'
import { ConfigKeys, configManager } from './services/ConfigManager'
import CopilotService from './services/CopilotService'
import { cuaDriverService } from './services/CuaDriverService'
import { collectMainDiagnostic } from './services/DiagnosticEvidenceService'
import DxtService from './services/DxtService'
import { ExportService } from './services/ExportService'
import { externalAppsService } from './services/ExternalAppsService'
import { fileStorage as fileManager } from './services/FileStorage'
import FileService from './services/FileSystemService'
import { ImageCanvasService } from './services/ImageCanvasService'
import KnowledgeService from './services/KnowledgeService'
import { lanTransferClientService } from './services/lanTransfer'
import { localTransferService } from './services/LocalTransferService'
import { polishManagedAudio } from './services/managedAudioPolish'
import { managedAudioStreamManager, type StreamOwner } from './services/managedAudioStream'
import { cancelManagedAudioTranscription, transcribeManagedAudio } from './services/managedAudioTranscription'
import mcpService from './services/MCPService'
import { registerLegacyMemoryIpc } from './services/memory/legacyMemoryIpc'
import { refreshModelAvailability } from './services/ModelAvailabilityService'
import { modelCapacityService } from './services/ModelCapacityService'
import { registerModelTransportIpc } from './services/modelTransport/ipc'
import { openTraceWindow, setTraceWindowTitle } from './services/NodeTraceService'
import NotificationService from './services/NotificationService'
import * as NutstoreService from './services/NutstoreService'
import ObsidianVaultService from './services/ObsidianVaultService'
import { ocrService } from './services/ocr/OcrService'
import { openClawService } from './services/OpenClawService'
import { isOvmsSupported } from './services/OvmsManager'
import powerMonitorService from './services/PowerMonitorService'
import { redeemPairing } from './services/ProviderPairingService'
import { proxyManager } from './services/ProxyManager'
import { pythonService } from './services/PythonService'
import { releaseHistoryService } from './services/ReleaseHistoryService'
import { FileServiceManager } from './services/remotefile/FileServiceManager'
import { remoteModelPolicyService } from './services/RemoteModelPolicyService'
import { searchService } from './services/SearchService'
import { isSafeExternalUrl } from './services/security'
import { SelectionService } from './services/SelectionService'
import { registerShortcuts, unregisterAllShortcuts } from './services/ShortcutService'
import {
  addEndMessage,
  addStreamMessage,
  bindTopic,
  cleanHistoryTrace,
  cleanLocalData,
  cleanTopic,
  getEntity,
  getSpans,
  saveEntity,
  saveSpans,
  tokenUsage
} from './services/SpanCacheService'
import storeSyncService from './services/StoreSyncService'
import { themeService } from './services/ThemeService'
import { trustedRendererFrame } from './services/trustedRendererFrame'
import VertexAIService from './services/VertexAIService'
import { webPageReaderService } from './services/WebPageReaderService'
import { setOpenLinkExternal } from './services/WebviewService'
import { windowService } from './services/WindowService'
import { calculateDirectorySize, getDataPath, getResourcePath } from './utils'
import { decrypt, encrypt } from './utils/aes'
import {
  getCacheDir,
  getConfigDir,
  getFilesDir,
  getNotesDir,
  hasWritePermission,
  isPathInside,
  untildify
} from './utils/file'
import { updateAppDataConfig } from './utils/init'
import { getCpuName, getDeviceType, getHostname } from './utils/system'
import { compress, decompress } from './utils/zip'

const logger = loggerService.withContext('IPC')

const backupManager = new BackupManager()
const exportService = new ExportService()
const obsidianVaultService = new ObsidianVaultService()
const vertexAIService = VertexAIService.getInstance()
const dxtService = new DxtService()

function getHardwareArch() {
  if (process.platform !== 'darwin') {
    return arch()
  }

  try {
    const isAppleSilicon = execFileSync('/usr/sbin/sysctl', ['-n', 'hw.optional.arm64'], {
      encoding: 'utf8',
      timeout: 1000
    }).trim()

    return isAppleSilicon === '1' ? 'arm64' : 'x64'
  } catch {
    return arch()
  }
}

export async function registerIpc(app: Electron.App): Promise<(window: BrowserWindow) => void> {
  const getMainWindow = () => {
    const window = windowService.getMainWindow()
    return window && !window.isDestroyed() ? window : null
  }
  const requireMainWindow = () => {
    const window = getMainWindow()
    if (!window) throw new Error('Main window does not exist or has been destroyed')
    return window
  }
  const isMainFrame = (event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent, window: BrowserWindow | null) =>
    !!window && event.sender === window.webContents && event.senderFrame === event.sender.mainFrame

  registerModelTransportIpc()
  const pairingSender = (event: Electron.IpcMainInvokeEvent) => {
    if (!isMainFrame(event, getMainWindow())) return false
    const dev = process.env.ELECTRON_RENDERER_URL
    return (
      trustedRendererFrame(event, path.resolve(__dirname, '../renderer')) ||
      Boolean(
        !app.isPackaged && dev && event.senderFrame?.url.split(/[?#]/)[0].replace(/\/$/, '') === dev.replace(/\/$/, '')
      )
    )
  }
  ipcMain.handle(IpcChannel.ProviderPairing_Redeem, (event, code: unknown) =>
    pairingSender(event) ? redeemPairing(code) : { ok: false, error: 'invalid' }
  )
  ipcMain.handle(IpcChannel.ProviderPairing_Refresh, (event) => {
    if (pairingSender(event)) void getClientConnectionRouter().refresh()
  })
  registerBrowserLiveIpc((event) => isMainFrame(event, getMainWindow()))
  const assertDesktopControlSender = (event: Electron.IpcMainInvokeEvent) => {
    if (!isMainFrame(event, getMainWindow())) throw new Error('Invalid desktop control sender')
  }
  ipcMain.handle(IpcChannel.DesktopControl_GetStatus, (event) => {
    assertDesktopControlSender(event)
    return cuaDriverService.getStatus()
  })
  ipcMain.handle(IpcChannel.DesktopControl_SetEnabled, (event, enabled: unknown) => {
    assertDesktopControlSender(event)
    if (typeof enabled !== 'boolean') throw new Error('Invalid desktop control setting')
    return cuaDriverService.setEnabled(enabled)
  })
  ipcMain.handle(IpcChannel.DesktopControl_CheckPermissions, (event) => {
    assertDesktopControlSender(event)
    return cuaDriverService.refreshPermissions()
  })
  ipcMain.handle(IpcChannel.DesktopControl_OpenPermissionSettings, (event, kind: unknown) => {
    assertDesktopControlSender(event)
    if (kind !== 'accessibility' && kind !== 'screenRecording') throw new Error('Invalid desktop permission kind')
    return cuaDriverService.openPermissionSettings(kind)
  })
  ipcMain.handle(IpcChannel.DesktopControl_EmergencyStop, (event) => {
    assertDesktopControlSender(event)
    return cuaDriverService.emergencyStop()
  })
  let canvas: { service: ImageCanvasService; control: Promise<unknown> } | undefined
  ipcMain.handle(imageCanvasChannels.control, (event, action, input) => {
    const owner = getMainWindow()
    const current = canvas
    if (!current || !isMainFrame(event, owner)) throw new Error('invalid_canvas_control_sender')
    const imageCanvas = current.service
    if (action === 'import-legacy')
      return imageCanvas.importLegacy(input, (name, maxBytes) => fileManager.readLegacyPaintingImage(name, maxBytes))
    const operation = current.control
      .catch(() => undefined)
      .then(async () => {
        if (getMainWindow() !== owner) throw new Error('invalid_canvas_control_sender')
        if (action === 'open') {
          return imageCanvas.open(input)
        }
        if (action === 'sync') return imageCanvas.sync(input)
        if (action === 'appearance') return imageCanvas.setAppearance(input)
        if (action === 'resize') return imageCanvas.resize(input)
        if (action === 'visible') return imageCanvas.setVisible(input)
        if (action === 'close') return imageCanvas.close()
        throw new Error('invalid_canvas_action')
      })
    current.control = operation
    return operation
  })
  ipcMain.handle(IpcChannel.AssistantAutomation_Action, async (event, request: unknown) => {
    if (!isMainFrame(event, getMainWindow())) return { ok: false, code: 'automation_invalid_sender' }
    const { automationService } = await import('./services/agents/services/automation/AutomationService')
    return automationService.request(request)
  })
  ipcMain.handle(IpcChannel.Diagnostic_Collect, (_, operationId: unknown) => {
    if (typeof operationId !== 'string') throw new Error('Invalid diagnostic operation ID')
    return collectMainDiagnostic(operationId)
  })
  const notificationService = new NotificationService()
  const appUpdateService = new AppUpdateService(null, app.getVersion(), () => configManager.getAutoUpdate())

  // Register shutdown handlers
  powerMonitorService.registerShutdownHandler(() => {
    const mw = windowService.getMainWindow()
    if (mw && !mw.isDestroyed()) {
      mw.webContents.send(IpcChannel.App_SaveData)
    }
  })

  ipcMain.handle(IpcChannel.App_Info, () => ({
    version: app.getVersion(),
    clientId: configManager.getClientId(),
    isPackaged: app.isPackaged,
    appPath: app.getAppPath(),
    filesPath: getFilesDir(),
    notesPath: getNotesDir(),
    configPath: getConfigDir(),
    appDataPath: app.getPath('userData'),
    resourcesPath: getResourcePath(),
    logsPath: logger.getLogsDir(),
    platform: process.platform,
    arch: arch(),
    hardwareArch: getHardwareArch(),
    isPortable: isWin && 'PORTABLE_EXECUTABLE_DIR' in process.env,
    installPath: path.dirname(app.getPath('exe'))
  }))

  ipcMain.handle(IpcChannel.App_Proxy, async (_, proxy: string, bypassRules?: string) => {
    let proxyConfig: ProxyConfig

    if (proxy === 'system') {
      // system proxy will use the system filter by themselves
      proxyConfig = { mode: 'system' }
    } else if (proxy) {
      proxyConfig = { mode: 'fixed_servers', proxyRules: proxy, proxyBypassRules: bypassRules }
    } else {
      proxyConfig = { mode: 'direct' }
    }

    await proxyManager.configureProxy(proxyConfig)
  })

  ipcMain.handle(IpcChannel.App_Reload, () => requireMainWindow().reload())
  ipcMain.handle(IpcChannel.App_Quit, () => app.quit())
  ipcMain.handle(IpcChannel.Open_Website, (_, url: string) => {
    if (!isSafeExternalUrl(url)) {
      logger.warn(`Blocked shell.openExternal for untrusted URL scheme: ${url}`)
      return
    }
    return shell.openExternal(url)
  })

  // Update
  ipcMain.handle(IpcChannel.App_GetUpdateState, () => appUpdateService.getState())
  ipcMain.handle(IpcChannel.App_GetReleaseHistory, () => releaseHistoryService.getSnapshot())
  ipcMain.handle(IpcChannel.App_RefreshReleaseHistory, (_, force: unknown) =>
    releaseHistoryService.refresh(force === true)
  )
  ipcMain.handle(IpcChannel.App_QuitAndInstall, () => appUpdateService.quitAndInstall())
  ipcMain.handle(IpcChannel.App_DownloadUpdate, () => appUpdateService.downloadUpdate())
  ipcMain.handle(IpcChannel.App_OpenDownloadedInstaller, () => appUpdateService.openDownloadedInstaller())

  // language
  ipcMain.handle(IpcChannel.App_SetLanguage, (_, language) => {
    configManager.setLanguage(language)
  })

  // spell check
  ipcMain.handle(IpcChannel.App_SetEnableSpellCheck, (_, isEnable: boolean) => {
    // disable spell check for all webviews
    const webviews = webContents.getAllWebContents()
    webviews.forEach((webview) => {
      webview.session.setSpellCheckerEnabled(isEnable)
    })
  })

  // spell check languages
  ipcMain.handle(IpcChannel.App_SetSpellCheckLanguages, (_, languages: string[]) => {
    if (languages.length === 0) {
      return
    }
    const windows = BrowserWindow.getAllWindows()
    windows.forEach((window) => {
      window.webContents.session.setSpellCheckerLanguages(languages)
    })
    configManager.set('spellCheckLanguages', languages)
  })

  // launch on boot
  ipcMain.handle(IpcChannel.App_SetLaunchOnBoot, async (_, isLaunchOnBoot: boolean) => {
    await appService.setAppLaunchOnBoot(isLaunchOnBoot)
  })

  // launch to tray
  ipcMain.handle(IpcChannel.App_SetLaunchToTray, (_, isActive: boolean) => {
    configManager.setLaunchToTray(isActive)
  })

  // tray
  ipcMain.handle(IpcChannel.App_SetTray, (_, isActive: boolean) => {
    configManager.setTray(isActive)
  })

  // to tray on close
  ipcMain.handle(IpcChannel.App_SetTrayOnClose, (_, isActive: boolean) => {
    configManager.setTrayOnClose(isActive)
  })

  // auto update
  ipcMain.handle(IpcChannel.App_SetAutoUpdate, (_, isActive: boolean) => {
    configManager.setAutoUpdate(isActive)
  })

  appUpdateService.scheduleStartupCheck()

  ipcMain.handle(IpcChannel.App_SetTestPlan, async (_, isActive: boolean) => {
    logger.info(`set test plan: ${isActive}`)
    if (isActive !== configManager.getTestPlan()) {
      configManager.setTestPlan(isActive)
    }
  })

  ipcMain.handle(IpcChannel.App_SetTestChannel, async (_, channel: UpgradeChannel) => {
    logger.info(`set test channel: ${channel}`)
    if (channel !== configManager.getTestChannel()) {
      configManager.setTestChannel(channel)
    }
  })

  ipcMain.handle(IpcChannel.AgentMessage_PersistExchange, async (_event, payload) => {
    try {
      return await agentMessageRepository.persistExchange(payload, true)
    } catch (error) {
      logger.error('Failed to persist agent session messages', error as Error)
      throw error
    }
  })

  ipcMain.handle(
    IpcChannel.AgentMessage_GetHistory,
    async (event, { sessionId }: { sessionId: string }): Promise<AgentPersistedMessage[]> => {
      try {
        const preview = isMainFrame(event, getMainWindow()) ? 'read-only-preview' : undefined
        return await agentMessageRepository.getSessionHistory(sessionId, preview)
      } catch (error) {
        logger.error('Failed to get agent session history', error as Error)
        throw error
      }
    }
  )

  //only for mac
  if (isMac) {
    ipcMain.handle(IpcChannel.App_MacIsProcessTrusted, (): boolean => {
      return systemPreferences.isTrustedAccessibilityClient(false)
    })

    //return is only the current state, not the new state
    ipcMain.handle(IpcChannel.App_MacRequestProcessTrust, (): boolean => {
      return systemPreferences.isTrustedAccessibilityClient(true)
    })
  }

  ipcMain.handle(IpcChannel.App_SetFullScreen, (_, value: boolean): void => {
    requireMainWindow().setFullScreen(value)
  })

  ipcMain.handle(IpcChannel.App_IsFullScreen, (): boolean => {
    return requireMainWindow().isFullScreen()
  })

  // Get System Fonts
  ipcMain.handle(IpcChannel.App_GetSystemFonts, async () => {
    try {
      const fonts = await fontList.getFonts()
      return fonts.map((font: string) => font.replace(/^"(.*)"$/, '$1')).filter((font: string) => font.length > 0)
    } catch (error) {
      logger.error('Failed to get system fonts:', error as Error)
      return []
    }
  })

  // Get IP Country
  ipcMain.handle(IpcChannel.App_GetIpCountry, async () => {
    return getIpCountry()
  })

  ipcMain.handle(IpcChannel.Config_Set, (_, key: string, value: any, isNotify: boolean = false) => {
    configManager.set(key, value, isNotify)
  })

  ipcMain.handle(IpcChannel.Config_Get, (_, key: string) => {
    return configManager.get(key)
  })

  ipcMain.handle(MODEL_CAPACITY_IPC, () => modelCapacityService.getSnapshot())
  ipcMain.handle(IpcChannel.ModelPolicy_Get, () => remoteModelPolicyService.getSnapshot())
  ipcMain.handle(IpcChannel.ModelPolicy_Refresh, () => remoteModelPolicyService.refresh(true))
  ipcMain.handle(IpcChannel.ModelAvailability_Refresh, (_, provider: Provider) =>
    refreshModelAvailability(provider, true)
  )
  ipcMain.handle(IpcChannel.ModelAvailability_ReconcileSessions, () => sessionService.reconcileManagedModels())
  ipcMain.handle(IpcChannel.ModelAvailability_RecoveryStatus, async (_, agentId: string, sessionId: string) => {
    if (typeof agentId !== 'string' || typeof sessionId !== 'string' || agentId.length > 128 || sessionId.length > 128)
      return undefined
    const session = await sessionService.getSession(agentId, sessionId)
    if (!session) return undefined
    const intent = getSessionModelRecoveryIntent(sessionId)
    return intent && (intent.actual || '') === (session.model || '') ? intent : undefined
  })
  ipcMain.handle(IpcChannel.Agent_BootstrapBuiltins, (_event, requireReady?: boolean) =>
    bootstrapBuiltinAgents(requireReady === true)
  )
  ipcMain.handle(IpcChannel.Agent_ProbeMcp, async (_, id: unknown) => {
    if (typeof id !== 'string' || !id || id.length > 128) throw new Error('Invalid MCP connection')
    return (await import('./services/agents/services/opencode/mcpIntegrations')).probeAssistantMcp(id)
  })
  ipcMain.handle(IpcChannel.Agent_PreviewImage, async (event, sessionId: unknown, file: unknown) => {
    if (
      !isMainFrame(event, getMainWindow()) ||
      typeof sessionId !== 'string' ||
      !sessionId ||
      sessionId.length > 128 ||
      typeof file !== 'string' ||
      file.length > 4096
    )
      return null
    const session = await sessionService.getSession(DEFAULT_OPENCODE_AGENT_ID, sessionId)
    const root = session?.accessible_paths?.[0]
    if (!root) return null
    const { previewWorkspaceImage } = await import('./services/agents/services/opencode/previewWorkspaceImage')
    return previewWorkspaceImage(root, file).catch(() => null)
  })
  ipcMain.handle(IpcChannel.Agent_ChangeAttachedFolders, async (event, sessionId: unknown, input: unknown) => {
    if (!isMainFrame(event, getMainWindow()) || typeof sessionId !== 'string' || !sessionId || sessionId.length > 128)
      return { status: 'unavailable', changed: [], rejected: [] }
    const { validateFolderAttachmentChange } = await import('./services/agents/services/folderAttachments')
    const change = validateFolderAttachmentChange(input)
    return change
      ? sessionService.changeAttachedFolders(sessionId, change)
      : { status: 'unavailable', changed: [], rejected: [] }
  })
  ipcMain.handle(IpcChannel.Agent_CopyHandoffAttachments, async (event, sessionId: unknown, input: unknown) => {
    if (!isMainFrame(event, getMainWindow()) || typeof sessionId !== 'string' || !sessionId || sessionId.length > 128)
      return { copied: [], failed: [] }
    const { validateHandoffAttachmentsInput, copyHandoffAttachmentsToWorkspace } = await import(
      './services/agents/services/handoffAttachments'
    )
    const items = validateHandoffAttachmentsInput(input)
    if (!items) return { copied: [], failed: [] }
    const session = await sessionService.getSession(DEFAULT_OPENCODE_AGENT_ID, sessionId)
    const root = session?.accessible_paths?.[0]
    if (!root)
      return { copied: [], failed: items.map((item) => ({ name: item.name ?? item.path, reason: 'no_workspace' })) }
    return copyHandoffAttachmentsToWorkspace(root, items, getFilesDir())
  })
  ipcMain.handle(IpcChannel.Agent_RecoveredOutputs, async (_, sessionId: unknown) => {
    if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 128) return []
    const current = await sessionService.getSession(DEFAULT_OPENCODE_AGENT_ID, sessionId)
    const root = current?.accessible_paths?.[0]
    if (!root) return []
    const { readRecovered } = await import('./services/agents/services/opencode/recoveredOutputs')
    return readRecovered(getDataPath('AssistantFileChanges'), sessionId, root)
  })
  ipcMain.handle(IpcChannel.Agent_FileChanges, async (_, sessionId: unknown) => {
    if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 128) return []
    if (!(await sessionService.getSession(DEFAULT_OPENCODE_AGENT_ID, sessionId))) return []
    return new AssistantFileChangeStore(getDataPath('AssistantFileChanges'), sessionId).list()
  })
  ipcMain.handle(IpcChannel.Agent_RestoreFileChange, async (_, sessionId: unknown, id: unknown) => {
    if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 128 || typeof id !== 'string')
      return 'unavailable'
    if (hasSessionActivity(sessionId)) return 'busy'
    const release = acquireSessionActivity(sessionId, 'continuation')
    try {
      const current = await sessionService.getSession(DEFAULT_OPENCODE_AGENT_ID, sessionId)
      if (!current) return 'unavailable'
      return await new AssistantFileChangeStore(getDataPath('AssistantFileChanges'), sessionId)
        .restore(id, current.accessible_paths, (file) => shell.trashItem(file))
        .catch(() => 'unavailable')
    } finally {
      release()
    }
  })
  ipcMain.handle(IpcChannel.Agent_PreviewFileChange, async (_, sessionId: unknown, id: unknown) => {
    if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 128 || typeof id !== 'string') return
    const current = await sessionService.getSession(DEFAULT_OPENCODE_AGENT_ID, sessionId)
    if (!current) return
    return new AssistantFileChangeStore(getDataPath('AssistantFileChanges'), sessionId)
      .preview(id, current.accessible_paths)
      .catch(() => undefined)
  })

  // theme
  ipcMain.handle(IpcChannel.App_SetTheme, (_, theme: ThemeMode) => {
    themeService.setTheme(theme)
  })

  ipcMain.handle(IpcChannel.App_HandleZoomFactor, (_, delta: number, reset: boolean = false) => {
    const windows = BrowserWindow.getAllWindows()
    handleZoomFactor(windows, delta, reset)
    return configManager.getZoomFactor()
  })

  // clear cache
  ipcMain.handle(IpcChannel.App_ClearCache, async () => {
    const sessions = [session.defaultSession, session.fromPartition('persist:webview')]

    try {
      await Promise.all(
        sessions.map(async (session) => {
          await session.clearCache()
          await session.clearStorageData({
            storages: ['cookies', 'filesystem', 'shadercache', 'websql', 'serviceworkers', 'cachestorage']
          })
        })
      )
      await fileManager.clearTemp()
      // do not clear logs for now
      // TODO clear logs
      // await fs.writeFileSync(log.transports.file.getFile().path, '')
      return { success: true }
    } catch (error: any) {
      logger.error('Failed to clear cache:', error)
      return { success: false, error: error.message }
    }
  })

  // get cache size
  ipcMain.handle(IpcChannel.App_GetCacheSize, async () => {
    const cachePath = getCacheDir()
    logger.info(`Calculating cache size for path: ${cachePath}`)

    try {
      const sizeInBytes = await calculateDirectorySize(cachePath)
      const sizeInMB = (sizeInBytes / (1024 * 1024)).toFixed(2)
      return `${sizeInMB}`
    } catch (error: any) {
      logger.error(`Failed to calculate cache size for ${cachePath}: ${error.message}`)
      return '0'
    }
  })

  let preventQuitListener: ((event: Electron.Event) => void) | null = null
  ipcMain.handle(IpcChannel.App_SetStopQuitApp, (_, stop: boolean = false, reason: string = '') => {
    if (stop) {
      // Only add listener if not already added
      if (!preventQuitListener) {
        preventQuitListener = (event: Electron.Event) => {
          if (app.isInstallingUpdate) {
            return
          }

          event.preventDefault()
          void notificationService.sendNotification({
            title: reason,
            message: reason
          } as Notification)
        }
        app.on('before-quit', preventQuitListener)
      }
    } else {
      // Remove listener if it exists
      if (preventQuitListener) {
        app.removeListener('before-quit', preventQuitListener)
        preventQuitListener = null
      }
    }
  })

  // Select app data path
  ipcMain.handle(IpcChannel.App_Select, async (_, options: Electron.OpenDialogOptions) => {
    try {
      const { canceled, filePaths } = await dialog.showOpenDialog(options)
      if (canceled || filePaths.length === 0) {
        return null
      }
      return filePaths[0]
    } catch (error: any) {
      logger.error('Failed to select app data path:', error)
      return null
    }
  })

  ipcMain.handle(IpcChannel.App_HasWritePermission, async (_, filePath: string) => {
    const hasPermission = await hasWritePermission(filePath)
    return hasPermission
  })

  ipcMain.handle(IpcChannel.App_ResolvePath, async (_, filePath: string) => {
    return path.resolve(untildify(filePath))
  })

  // Check if a path is inside another path (proper parent-child relationship)
  ipcMain.handle(IpcChannel.App_IsPathInside, async (_, childPath: string, parentPath: string) => {
    return isPathInside(childPath, parentPath)
  })

  // Set app data path
  ipcMain.handle(IpcChannel.App_SetAppDataPath, async (_, filePath: string) => {
    updateAppDataConfig(filePath)
    app.setPath('userData', filePath)
  })

  ipcMain.handle(IpcChannel.App_GetDataPathFromArgs, () => {
    return process.argv
      .slice(1)
      .find((arg) => arg.startsWith('--new-data-path='))
      ?.split('--new-data-path=')[1]
  })

  ipcMain.handle(IpcChannel.App_FlushAppData, async () => {
    for (const w of BrowserWindow.getAllWindows()) {
      w.webContents.session.flushStorageData()
      await w.webContents.session.cookies.flushStore()
      await w.webContents.session.closeAllConnections()
    }

    session.defaultSession.flushStorageData()
    await session.defaultSession.cookies.flushStore()
    await session.defaultSession.closeAllConnections()
  })

  ipcMain.handle(IpcChannel.App_IsNotEmptyDir, async (_, path: string) => {
    return fs.readdirSync(path).length > 0
  })

  // Copy user data to new location
  ipcMain.handle(IpcChannel.App_Copy, async (_, oldPath: string, newPath: string, occupiedDirs: string[] = []) => {
    try {
      await fs.promises.cp(oldPath, newPath, {
        recursive: true,
        filter: (src) => {
          if (occupiedDirs.some((dir) => src.startsWith(path.resolve(dir)))) {
            return false
          }
          return true
        }
      })
      return { success: true }
    } catch (error: any) {
      logger.error('Failed to copy user data:', error)
      return { success: false, error: error.message }
    }
  })

  // Relaunch app
  ipcMain.handle(IpcChannel.App_RelaunchApp, async (event, options?: Electron.RelaunchOptions) => {
    if (!(await allowAssistantExit())) return
    // Fix for .AppImage
    if (isLinux && process.env.APPIMAGE) {
      logger.info(`Relaunching app with options: ${process.env.APPIMAGE}`, options)
      // On Linux, we need to use the APPIMAGE environment variable to relaunch
      // https://github.com/electron-userland/electron-builder/issues/1727#issuecomment-769896927
      options = options || {}
      options.execPath = process.env.APPIMAGE
      options.args = options.args || []
      options.args.unshift('--appimage-extract-and-run')
    }

    if (isWin && isPortable) {
      options = options || {}
      options.execPath = process.env.PORTABLE_EXECUTABLE_FILE
      options.args = options.args || []
    }

    app.relaunch(options)
    markRendererDataCommitted(event.sender.id)
    app.isQuitting = true
    app.quit()
  })

  // Reset all data (factory reset)
  ipcMain.handle(IpcChannel.App_ResetData, (event) => backupManager.resetData(event))
  ipcMain.handle(IpcChannel.Backup_BeginDataOperation, beginRendererDataOperation)
  ipcMain.handle(IpcChannel.Backup_EndDataOperation, endRendererDataOperation)

  // check for update
  ipcMain.handle(IpcChannel.App_CheckForUpdate, async () => {
    return appUpdateService.checkForUpdates('manual')
  })

  // notification
  ipcMain.handle(IpcChannel.Notification_Send, async (_, notification: Notification) => {
    await notificationService.sendNotification(notification)
  })
  ipcMain.handle(IpcChannel.Notification_OnClick, (_, notification: Notification) => {
    getMainWindow()?.webContents.send('notification-click', notification)
  })

  // zip
  ipcMain.handle(IpcChannel.Zip_Compress, (_, text: string) => compress(text))
  ipcMain.handle(IpcChannel.Zip_Decompress, (_, text: Buffer) => decompress(text))

  // system
  ipcMain.handle(IpcChannel.System_GetDeviceType, getDeviceType)
  ipcMain.handle(IpcChannel.System_GetHostname, getHostname)
  ipcMain.handle(IpcChannel.System_GetCpuName, getCpuName)
  ipcMain.handle(IpcChannel.System_CheckGitBash, () => {
    if (!isWin) {
      return true // Non-Windows systems don't need Git Bash
    }

    try {
      // Use autoDiscoverGitBash to handle auto-discovery and persistence
      const bashPath = autoDiscoverGitBash()
      if (bashPath) {
        logger.info('Git Bash is available', { path: bashPath })
        return true
      }

      logger.warn('Git Bash not found. Please install Git for Windows from https://git-scm.com/downloads/win')
      return false
    } catch (error) {
      logger.error('Unexpected error checking Git Bash', error as Error)
      return false
    }
  })

  ipcMain.handle(IpcChannel.System_GetGitBashPath, () => {
    if (!isWin) {
      return null
    }

    const customPath = configManager.get(ConfigKeys.GitBashPath) as string | undefined
    return customPath ?? null
  })

  // Returns { path, source } where source is 'manual' | 'auto' | null
  ipcMain.handle(IpcChannel.System_GetGitBashPathInfo, () => {
    return getGitBashPathInfo()
  })

  ipcMain.handle(IpcChannel.System_SetGitBashPath, (_, newPath: string | null) => {
    if (!isWin) {
      return false
    }

    if (!newPath) {
      // Clear manual setting and re-run auto-discovery
      configManager.set(ConfigKeys.GitBashPath, null)
      configManager.set(ConfigKeys.GitBashPathSource, null)
      // Re-run auto-discovery to restore auto-discovered path if available
      autoDiscoverGitBash()
      return true
    }

    const validated = validateGitBashPath(newPath)
    if (!validated) {
      return false
    }

    // Set path with 'manual' source
    configManager.set(ConfigKeys.GitBashPath, validated)
    configManager.set(ConfigKeys.GitBashPathSource, 'manual')
    return true
  })

  ipcMain.handle(IpcChannel.System_ToggleDevTools, (e) => {
    const win = BrowserWindow.fromWebContents(e.sender)
    win && win.webContents.toggleDevTools()
  })

  // backup
  ipcMain.handle(IpcChannel.Backup_Backup, backupManager.backup.bind(backupManager))
  ipcMain.handle(IpcChannel.Backup_Restore, backupManager.restore.bind(backupManager))
  ipcMain.handle(IpcChannel.Backup_BackupToWebdav, backupManager.backupToWebdav.bind(backupManager))
  ipcMain.handle(IpcChannel.Backup_RestoreFromWebdav, backupManager.restoreFromWebdav.bind(backupManager))
  ipcMain.handle(IpcChannel.Backup_ListWebdavFiles, backupManager.listWebdavFiles.bind(backupManager))
  ipcMain.handle(IpcChannel.Backup_CheckConnection, backupManager.checkConnection.bind(backupManager))
  ipcMain.handle(IpcChannel.Backup_CreateDirectory, backupManager.createDirectory.bind(backupManager))
  ipcMain.handle(IpcChannel.Backup_DeleteWebdavFile, backupManager.deleteWebdavFile.bind(backupManager))
  ipcMain.handle(IpcChannel.Backup_BackupToLocalDir, backupManager.backupToLocalDir.bind(backupManager))
  ipcMain.handle(IpcChannel.Backup_RestoreFromLocalBackup, backupManager.restoreFromLocalBackup.bind(backupManager))
  ipcMain.handle(IpcChannel.Backup_ListLocalBackupFiles, backupManager.listLocalBackupFiles.bind(backupManager))
  ipcMain.handle(IpcChannel.Backup_DeleteLocalBackupFile, backupManager.deleteLocalBackupFile.bind(backupManager))
  ipcMain.handle(IpcChannel.Backup_BackupToS3, backupManager.backupToS3.bind(backupManager))
  ipcMain.handle(IpcChannel.Backup_RestoreFromS3, backupManager.restoreFromS3.bind(backupManager))
  ipcMain.handle(IpcChannel.Backup_ListS3Files, backupManager.listS3Files.bind(backupManager))
  ipcMain.handle(IpcChannel.Backup_DeleteS3File, backupManager.deleteS3File.bind(backupManager))
  ipcMain.handle(IpcChannel.Backup_CheckS3Connection, backupManager.checkS3Connection.bind(backupManager))
  ipcMain.handle(IpcChannel.Backup_CreateLanTransferBackup, backupManager.createLanTransferBackup.bind(backupManager))
  ipcMain.handle(IpcChannel.Backup_DeleteLanTransferBackup, backupManager.deleteLanTransferBackup.bind(backupManager))

  // file
  ipcMain.handle(IpcChannel.File_Open, fileManager.open.bind(fileManager))
  ipcMain.handle(IpcChannel.File_OpenPath, fileManager.openPath.bind(fileManager))
  ipcMain.handle(IpcChannel.File_CheckPaths, fileManager.checkPaths.bind(fileManager))
  ipcMain.handle(IpcChannel.File_Save, fileManager.save.bind(fileManager))
  ipcMain.handle(IpcChannel.File_SaveDiagnosticPackage, fileManager.saveDiagnosticPackage.bind(fileManager))
  ipcMain.handle(IpcChannel.File_Select, fileManager.selectFile.bind(fileManager))
  ipcMain.handle(IpcChannel.File_Upload, fileManager.uploadFile.bind(fileManager))
  ipcMain.handle(IpcChannel.File_Clear, fileManager.clear.bind(fileManager))
  ipcMain.handle(IpcChannel.File_Read, fileManager.readFile.bind(fileManager))
  ipcMain.handle(IpcChannel.File_ReadStructured, fileManager.readStructuredFile.bind(fileManager))
  ipcMain.handle(IpcChannel.File_ReadEmbeddedImages, fileManager.readEmbeddedImages.bind(fileManager))
  ipcMain.handle(IpcChannel.File_ReadExternal, fileManager.readExternalFile.bind(fileManager))
  ipcMain.handle(IpcChannel.File_Delete, fileManager.deleteFile.bind(fileManager))
  ipcMain.handle(IpcChannel.File_DeleteDir, fileManager.deleteDir.bind(fileManager))
  ipcMain.handle(IpcChannel.File_DeleteExternalFile, fileManager.deleteExternalFile.bind(fileManager))
  ipcMain.handle(IpcChannel.File_DeleteExternalDir, fileManager.deleteExternalDir.bind(fileManager))
  ipcMain.handle(IpcChannel.File_DeleteAgentAttachmentDir, fileManager.deleteAgentAttachmentDir.bind(fileManager))
  ipcMain.handle(IpcChannel.File_Move, fileManager.moveFile.bind(fileManager))
  ipcMain.handle(IpcChannel.File_MoveDir, fileManager.moveDir.bind(fileManager))
  ipcMain.handle(IpcChannel.File_Rename, fileManager.renameFile.bind(fileManager))
  ipcMain.handle(IpcChannel.File_RenameDir, fileManager.renameDir.bind(fileManager))
  ipcMain.handle(IpcChannel.File_Get, fileManager.getFile.bind(fileManager))
  ipcMain.handle(IpcChannel.File_SelectFolder, fileManager.selectFolder.bind(fileManager))
  ipcMain.handle(IpcChannel.File_CreateTempFile, fileManager.createTempFile.bind(fileManager))
  ipcMain.handle(IpcChannel.File_Mkdir, fileManager.mkdir.bind(fileManager))
  ipcMain.handle(IpcChannel.File_Write, fileManager.writeFile.bind(fileManager))
  ipcMain.handle(IpcChannel.File_WriteWithId, fileManager.writeFileWithId.bind(fileManager))
  ipcMain.handle(IpcChannel.File_SaveImage, fileManager.saveImage.bind(fileManager))
  ipcMain.handle(IpcChannel.File_ChatThumbnail, fileManager.chatThumbnail.bind(fileManager))
  ipcMain.handle(IpcChannel.File_ReadModelImage, (event, id, protocol) => {
    if (!isMainFrame(event, getMainWindow())) throw Error('Invalid model image sender')
    return fileManager.readModelImage(event, id, protocol)
  })
  ipcMain.handle(IpcChannel.File_Base64Image, fileManager.base64Image.bind(fileManager))
  ipcMain.handle(IpcChannel.File_SaveBase64Image, fileManager.saveBase64Image.bind(fileManager))
  ipcMain.handle(IpcChannel.File_SavePastedImage, fileManager.savePastedImage.bind(fileManager))
  ipcMain.handle(IpcChannel.File_Base64File, fileManager.base64File.bind(fileManager))
  ipcMain.handle(IpcChannel.File_GetPdfInfo, fileManager.pdfPageCount.bind(fileManager))
  ipcMain.handle(IpcChannel.File_Download, fileManager.downloadFile.bind(fileManager))
  ipcMain.handle(IpcChannel.File_Copy, fileManager.copyFile.bind(fileManager))
  ipcMain.handle(IpcChannel.Reference_Capture, async (event, entry) => {
    if (!isMainFrame(event, getMainWindow()) || typeof entry?.sessionId !== 'string') return
    const stamp = referenceStamp(entry.sessionId)
    const session = await sessionService.getSession(DEFAULT_OPENCODE_AGENT_ID, entry.sessionId)
    const root = session?.accessible_paths[0]
    if (!root) return
    checkReferenceOwner(stamp)
    return captureReferenceInput(event.sender.id, await captureAccount(entry.sessionId, root), root, entry)
  })
  ipcMain.handle(IpcChannel.Reference_Seal, (event, key, text) =>
    isMainFrame(event, getMainWindow()) ? sealReferenceInput(event.sender.id, key, text) : undefined
  )
  ipcMain.handle(IpcChannel.File_CopyToAgentAttachment, async (event, id, workspace, sessionId, messageId, name) => {
    if (!isMainFrame(event, getMainWindow())) throw Error('Invalid attachment sender')
    const stamp = referenceStamp(sessionId)
    const session = await sessionService.getSession(DEFAULT_OPENCODE_AGENT_ID, sessionId)
    const root = session?.accessible_paths[0]
    if (!root || path.relative(root, workspace) !== '') throw Error('Invalid attachment workspace')
    checkReferenceOwner(stamp)
    return fileManager.copyFileToAgentAttachment(
      event,
      id,
      root,
      sessionId,
      messageId,
      name,
      await captureAccount(sessionId, root)
    )
  })
  ipcMain.handle(IpcChannel.File_BinaryImage, fileManager.binaryImage.bind(fileManager))
  ipcMain.handle(IpcChannel.File_OpenWithRelativePath, fileManager.openFileWithRelativePath.bind(fileManager))
  ipcMain.handle(IpcChannel.File_IsTextFile, fileManager.isTextFile.bind(fileManager))
  ipcMain.handle(IpcChannel.File_IsDirectory, fileManager.isDirectory.bind(fileManager))
  ipcMain.handle(IpcChannel.File_ListDirectory, fileManager.listDirectory.bind(fileManager))
  ipcMain.handle(IpcChannel.File_GetDirectoryStructure, fileManager.getDirectoryStructure.bind(fileManager))
  ipcMain.handle(IpcChannel.File_CheckFileName, fileManager.fileNameGuard.bind(fileManager))
  ipcMain.handle(IpcChannel.File_ValidateNotesDirectory, fileManager.validateNotesDirectory.bind(fileManager))
  ipcMain.handle(IpcChannel.File_StartWatcher, fileManager.startFileWatcher.bind(fileManager))
  ipcMain.handle(IpcChannel.File_StopWatcher, fileManager.stopFileWatcher.bind(fileManager))
  ipcMain.handle(IpcChannel.File_PauseWatcher, fileManager.pauseFileWatcher.bind(fileManager))
  ipcMain.handle(IpcChannel.File_ResumeWatcher, fileManager.resumeFileWatcher.bind(fileManager))
  ipcMain.handle(IpcChannel.File_BatchUploadMarkdown, fileManager.batchUploadMarkdownFiles.bind(fileManager))
  ipcMain.handle(IpcChannel.File_ShowInFolder, fileManager.showInFolder.bind(fileManager))

  // pdf
  ipcMain.handle(IpcChannel.Pdf_ExtractText, (_, data: Uint8Array | ArrayBuffer | string) => extractPdfText(data))

  // file service
  ipcMain.handle(IpcChannel.FileService_Upload, async (_, provider: Provider, file: FileMetadata) => {
    const service = FileServiceManager.getInstance().getService(provider)
    return await service.uploadFile(file)
  })

  ipcMain.handle(IpcChannel.FileService_List, async (_, provider: Provider) => {
    const service = FileServiceManager.getInstance().getService(provider)
    return await service.listFiles()
  })

  ipcMain.handle(IpcChannel.FileService_Delete, async (_, provider: Provider, fileId: string) => {
    const service = FileServiceManager.getInstance().getService(provider)
    return await service.deleteFile(fileId)
  })

  ipcMain.handle(IpcChannel.FileService_Retrieve, async (_, provider: Provider, fileId: string) => {
    const service = FileServiceManager.getInstance().getService(provider)
    return await service.retrieveFile(fileId)
  })

  // fs
  ipcMain.handle(IpcChannel.Fs_Read, FileService.readFile.bind(FileService))
  ipcMain.handle(IpcChannel.Fs_ReadText, FileService.readTextFileWithAutoEncoding.bind(FileService))

  // export
  ipcMain.handle(IpcChannel.Export_Word, exportService.exportToWord.bind(exportService))

  // open path
  ipcMain.handle(IpcChannel.Open_Path, async (_, path: string) => {
    await shell.openPath(path)
  })

  // shortcuts
  ipcMain.handle(IpcChannel.Shortcuts_Update, (_, shortcuts: Shortcut[]) => {
    configManager.setShortcuts(shortcuts)
    // Refresh shortcuts registration
    const mainWindow = getMainWindow()
    if (mainWindow) {
      unregisterAllShortcuts()
      registerShortcuts(mainWindow)
    }
  })

  ipcMain.handle(IpcChannel.KnowledgeBase_Create, KnowledgeService.create.bind(KnowledgeService))
  ipcMain.handle(IpcChannel.KnowledgeBase_Reset, KnowledgeService.reset.bind(KnowledgeService))
  ipcMain.handle(IpcChannel.KnowledgeBase_Delete, KnowledgeService.delete.bind(KnowledgeService))
  ipcMain.handle(IpcChannel.KnowledgeBase_Add, KnowledgeService.add.bind(KnowledgeService))
  ipcMain.handle(IpcChannel.KnowledgeBase_Remove, KnowledgeService.remove.bind(KnowledgeService))
  ipcMain.handle(IpcChannel.KnowledgeBase_Search, KnowledgeService.search.bind(KnowledgeService))
  ipcMain.handle(IpcChannel.KnowledgeBase_Rerank, KnowledgeService.rerank.bind(KnowledgeService))

  // memory
  const userProfile = (event: Electron.IpcMainInvokeEvent) => {
    if (!isMainFrame(event, getMainWindow())) throw new Error('Invalid profile sender')
    return import('./services/memory/UserProfileMemory')
  }
  ipcMain.handle(IpcChannel.Memory_GetUserProfile, async (event, mode?: string) => {
    const module = userProfile(event)
    const lease = await captureAccount()
    return mode === 'edit' || mode === 'import'
      ? (await module).readProfileTicket(lease, mode === 'import')
      : (await module).readProfile(lease)
  })
  const updateProfile = async (event: Electron.IpcMainInvokeEvent, ticket: string, content: string) => {
    const module = userProfile(event)
    if (typeof ticket !== 'string' || !ticket) throw Error('Reload preferences')
    const lease = await captureAccount()
    await (await module).writeProfile(lease, content, ticket)
    return (await module).readProfileTicket(lease)
  }
  ipcMain.handle(IpcChannel.Memory_SetUserProfile, (event, content: string, ticket: string) =>
    updateProfile(event, ticket, content)
  )
  ipcMain.handle(IpcChannel.Memory_ClearUserProfile, (event, ticket: string) => updateProfile(event, ticket, ''))
  await registerLegacyMemoryIpc(ipcMain, app.getPath('userData'))

  // window
  ipcMain.handle(IpcChannel.Windows_SetMinimumSize, (_, width: number, height: number) => {
    requireMainWindow().setMinimumSize(width, height)
  })

  ipcMain.handle(IpcChannel.Windows_ResetMinimumSize, () => {
    const mainWindow = requireMainWindow()
    mainWindow.setMinimumSize(MIN_WINDOW_WIDTH, MIN_WINDOW_HEIGHT)
    const [width, height] = mainWindow.getSize() ?? [MIN_WINDOW_WIDTH, MIN_WINDOW_HEIGHT]
    if (width < MIN_WINDOW_WIDTH) {
      mainWindow.setSize(MIN_WINDOW_WIDTH, height)
    }
  })

  ipcMain.handle(IpcChannel.Windows_GetSize, () => {
    const [width, height] = requireMainWindow().getSize() ?? [MIN_WINDOW_WIDTH, MIN_WINDOW_HEIGHT]
    return [width, height]
  })

  // Window Controls
  ipcMain.handle(IpcChannel.Windows_Minimize, () => {
    requireMainWindow().minimize()
  })

  ipcMain.handle(IpcChannel.Windows_Maximize, () => {
    requireMainWindow().maximize()
  })

  ipcMain.handle(IpcChannel.Windows_Unmaximize, () => {
    requireMainWindow().unmaximize()
  })

  ipcMain.handle(IpcChannel.Windows_Close, () => {
    requireMainWindow().close()
  })

  ipcMain.handle(IpcChannel.Windows_IsMaximized, () => {
    return requireMainWindow().isMaximized()
  })

  // VertexAI
  ipcMain.handle(IpcChannel.VertexAI_GetAuthHeaders, async (_, params) => {
    return vertexAIService.getAuthHeaders(params)
  })

  ipcMain.handle(IpcChannel.VertexAI_GetAccessToken, async (_, params) => {
    return vertexAIService.getAccessToken(params)
  })

  ipcMain.handle(IpcChannel.VertexAI_ClearAuthCache, async (_, projectId: string, clientEmail?: string) => {
    vertexAIService.clearAuthCache(projectId, clientEmail)
  })

  // mini window
  ipcMain.handle(IpcChannel.MiniWindow_Show, () => windowService.showMiniWindow())
  ipcMain.handle(IpcChannel.MiniWindow_Hide, () => windowService.hideMiniWindow())
  ipcMain.handle(IpcChannel.MiniWindow_Close, () => windowService.closeMiniWindow())
  ipcMain.handle(IpcChannel.MiniWindow_Toggle, () => windowService.toggleMiniWindow())
  ipcMain.handle(IpcChannel.MiniWindow_SetPin, (_, isPinned) => windowService.setPinMiniWindow(isPinned))

  // aes
  ipcMain.handle(IpcChannel.Aes_Encrypt, (_, text: string, secretKey: string, iv: string) =>
    encrypt(text, secretKey, iv)
  )
  ipcMain.handle(IpcChannel.Aes_Decrypt, (_, encryptedData: string, iv: string, secretKey: string) =>
    decrypt(encryptedData, iv, secretKey)
  )

  // Register MCP handlers
  ipcMain.handle(IpcChannel.Mcp_RemoveServer, mcpService.removeServer)
  ipcMain.handle(IpcChannel.Mcp_RestartServer, mcpService.restartServer)
  ipcMain.handle(IpcChannel.Mcp_StopServer, mcpService.stopServer)
  ipcMain.handle(IpcChannel.Mcp_ListTools, mcpService.listTools)
  ipcMain.handle(IpcChannel.Mcp_CallTool, mcpService.callTool)
  ipcMain.handle(IpcChannel.Mcp_ListPrompts, mcpService.listPrompts)
  ipcMain.handle(IpcChannel.Mcp_GetPrompt, mcpService.getPrompt)
  ipcMain.handle(IpcChannel.Mcp_ListResources, mcpService.listResources)
  ipcMain.handle(IpcChannel.Mcp_GetResource, mcpService.getResource)
  ipcMain.handle(IpcChannel.Mcp_GetInstallInfo, mcpService.getInstallInfo)
  ipcMain.handle(IpcChannel.Mcp_CheckConnectivity, mcpService.checkMcpConnectivity)
  ipcMain.handle(IpcChannel.Mcp_AbortTool, mcpService.abortTool)
  ipcMain.handle(IpcChannel.Mcp_ResolveHubTool, async (_event, nameOrId: string) => {
    const { resolveHubToolName } = await import('@main/mcpServers/hub/mcp-bridge')
    return resolveHubToolName(nameOrId)
  })
  ipcMain.handle(IpcChannel.Mcp_GetServerVersion, mcpService.getServerVersion)
  ipcMain.handle(IpcChannel.Mcp_GetServerLogs, mcpService.getServerLogs)

  // Channel logs & status
  ipcMain.handle(IpcChannel.Channel_GetLogs, async (_event, channelId: string) => {
    const { channelManager } = await import('@main/services/agents/services/channels/ChannelManager')
    return channelManager.getChannelLogs(channelId)
  })

  ipcMain.handle(IpcChannel.Channel_GetStatuses, async () => {
    const { channelManager } = await import('@main/services/agents/services/channels/ChannelManager')
    return channelManager.getAllStatuses()
  })

  // DXT upload handler
  ipcMain.handle(IpcChannel.Mcp_UploadDxt, async (event, fileBuffer: ArrayBuffer, fileName: string) => {
    try {
      // Create a temporary file with the uploaded content
      const tempPath = await fileManager.createTempFile(event, fileName)
      await fileManager.writeFile(event, tempPath, Buffer.from(fileBuffer))

      // Process DXT file using the temporary path
      return await dxtService.uploadDxt(event, tempPath)
    } catch (error) {
      logger.error('DXT upload error:', error as Error)
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Failed to upload DXT file'
      }
    }
  })

  // Register Python execution handler
  ipcMain.handle(
    IpcChannel.Python_Execute,
    async (_, script: string, context?: Record<string, any>, timeout?: number) => {
      return await pythonService.executeScript(script, context, timeout)
    }
  )

  ipcMain.handle(IpcChannel.App_IsBinaryExist, (_, name: string) => isBinaryExists(name))
  ipcMain.handle(IpcChannel.App_GetBinaryPath, (_, name: string) => getBinaryPath(name))
  ipcMain.handle(IpcChannel.App_CheckAssistantEnvironment, () => checkAssistantEnvironment())
  ipcMain.handle(IpcChannel.App_InstallUvBinary, () => runInstallScript('install-uv.js'))
  ipcMain.handle(IpcChannel.App_InstallManagedPython, () => installManagedPython())
  ipcMain.handle(IpcChannel.App_ImportManagedPython, () => importManagedPython())
  ipcMain.handle(IpcChannel.App_InstallBunBinary, () => runInstallScript('install-bun.js'))
  ipcMain.handle(IpcChannel.App_InstallOvmsBinary, () => runInstallScript('install-ovms.js'))

  //copilot
  ipcMain.handle(IpcChannel.Copilot_GetAuthMessage, CopilotService.getAuthMessage.bind(CopilotService))
  ipcMain.handle(IpcChannel.Copilot_GetCopilotToken, CopilotService.getCopilotToken.bind(CopilotService))
  ipcMain.handle(IpcChannel.Copilot_SaveCopilotToken, CopilotService.saveCopilotToken.bind(CopilotService))
  ipcMain.handle(IpcChannel.Copilot_GetToken, CopilotService.getToken.bind(CopilotService))
  ipcMain.handle(IpcChannel.Copilot_Logout, CopilotService.logout.bind(CopilotService))
  ipcMain.handle(IpcChannel.Copilot_GetUser, CopilotService.getUser.bind(CopilotService))

  // CherryIN OAuth
  ipcMain.handle(IpcChannel.CherryIN_SaveToken, CherryINOAuthService.saveToken.bind(CherryINOAuthService))
  ipcMain.handle(IpcChannel.CherryIN_HasToken, CherryINOAuthService.hasToken.bind(CherryINOAuthService))
  ipcMain.handle(IpcChannel.CherryIN_GetBalance, CherryINOAuthService.getBalance.bind(CherryINOAuthService))
  ipcMain.handle(IpcChannel.CherryIN_Logout, CherryINOAuthService.logout.bind(CherryINOAuthService))
  ipcMain.handle(IpcChannel.CherryIN_StartOAuthFlow, CherryINOAuthService.startOAuthFlow.bind(CherryINOAuthService))
  ipcMain.handle(IpcChannel.CherryIN_ExchangeToken, CherryINOAuthService.exchangeToken.bind(CherryINOAuthService))

  // Obsidian service
  ipcMain.handle(IpcChannel.Obsidian_GetVaults, () => {
    return obsidianVaultService.getVaults()
  })

  ipcMain.handle(IpcChannel.Obsidian_GetFiles, (_event, vaultName) => {
    return obsidianVaultService.getFilesByVaultName(vaultName)
  })

  // nutstore
  ipcMain.handle(IpcChannel.Nutstore_GetSsoUrl, NutstoreService.getNutstoreSSOUrl.bind(NutstoreService))
  ipcMain.handle(IpcChannel.Nutstore_DecryptToken, (_, token: string) => NutstoreService.decryptToken(token))
  ipcMain.handle(IpcChannel.Nutstore_GetDirectoryContents, (_, token: string, path: string) =>
    NutstoreService.getDirectoryContents(token, path)
  )

  // search window
  ipcMain.handle(IpcChannel.SearchWindow_Open, async (_, uid: string, show?: boolean) => {
    await searchService.openSearchWindow(uid, show)
  })
  ipcMain.handle(IpcChannel.SearchWindow_Close, async (_, uid: string) => {
    await searchService.closeSearchWindow(uid)
  })
  ipcMain.handle(IpcChannel.SearchWindow_OpenUrl, async (_, uid: string, url: string) => {
    return await searchService.openUrlInSearchWindow(uid, url)
  })
  ipcMain.handle(IpcChannel.SearchWindow_ManagedSearch, (event, input: unknown) => {
    if (!isMainFrame(event, getMainWindow())) return { status: 'invalid' }
    return searchService.searchManagedGateway(input)
  })
  ipcMain.handle(IpcChannel.Audio_Transcribe, (event, input: unknown) => {
    if (!isMainFrame(event, getMainWindow())) return { status: 'invalid' }
    return transcribeManagedAudio(input, { ownerKey: `wc:${event.sender.id}` })
  })
  ipcMain.handle(IpcChannel.Audio_Transcribe_Cancel, (event, requestId: unknown) => {
    if (!isMainFrame(event, getMainWindow()) || typeof requestId !== 'string' || !requestId) return false
    return cancelManagedAudioTranscription(requestId, `wc:${event.sender.id}`)
  })
  ipcMain.handle(IpcChannel.Audio_Polish, (event, input: unknown) => {
    if (!isMainFrame(event, getMainWindow())) return { status: 'invalid' }
    return polishManagedAudio(input)
  })
  ipcMain.handle(IpcChannel.Audio_Stream_Start, (event, input: unknown) => {
    if (!isMainFrame(event, getMainWindow())) {
      return { ok: false, code: 'invalid_request', message: 'Invalid audio stream sender' }
    }
    managedAudioStreamManager.attachWebContentsLifecycle(event.sender)
    const frameGeneration = managedAudioStreamManager.getFrameGeneration(event.sender.id)
    return managedAudioStreamManager.start(
      input,
      { webContentsId: event.sender.id, frameGeneration },
      (streamEvent) => {
        if (!event.sender.isDestroyed()) {
          event.sender.send(IpcChannel.Audio_Stream_Event, streamEvent)
        }
      }
    )
  })
  ipcMain.on(IpcChannel.Audio_Stream_Chunk, (event, payload: unknown) => {
    if (!isMainFrame(event, getMainWindow())) return
    if (!payload || typeof payload !== 'object') return
    const raw = payload as { sessionId?: unknown; accountRevision?: unknown }
    if (typeof raw.sessionId !== 'string') return
    const owner: StreamOwner = {
      sessionId: raw.sessionId,
      webContentsId: event.sender.id,
      frameGeneration: managedAudioStreamManager.getFrameGeneration(event.sender.id),
      accountRevision: typeof raw.accountRevision === 'number' ? raw.accountRevision : 0
    }
    managedAudioStreamManager.sendChunk(payload, owner)
  })
  ipcMain.handle(IpcChannel.Audio_Stream_Stop, (event, payload: unknown) => {
    if (!isMainFrame(event, getMainWindow()) || !payload || typeof payload !== 'object') return false
    const raw = payload as { sessionId?: unknown; accountRevision?: unknown }
    if (typeof raw.sessionId !== 'string') return false
    return managedAudioStreamManager.stop({
      sessionId: raw.sessionId,
      webContentsId: event.sender.id,
      frameGeneration: managedAudioStreamManager.getFrameGeneration(event.sender.id),
      accountRevision: typeof raw.accountRevision === 'number' ? raw.accountRevision : 0
    })
  })
  ipcMain.handle(IpcChannel.Audio_Stream_Cancel, (event, payload: unknown) => {
    if (!isMainFrame(event, getMainWindow()) || !payload || typeof payload !== 'object') return false
    const raw = payload as { sessionId?: unknown; accountRevision?: unknown }
    if (typeof raw.sessionId !== 'string') return false
    return managedAudioStreamManager.cancel({
      sessionId: raw.sessionId,
      webContentsId: event.sender.id,
      frameGeneration: managedAudioStreamManager.getFrameGeneration(event.sender.id),
      accountRevision: typeof raw.accountRevision === 'number' ? raw.accountRevision : 0
    })
  })
  ipcMain.handle(IpcChannel.Audio_RequestMicrophonePermission, async (event) => {
    if (!isMainFrame(event, getMainWindow())) return 'denied'
    if (process.platform !== 'darwin') return 'granted'
    const current = systemPreferences.getMediaAccessStatus('microphone')
    if (current === 'granted') return 'granted'
    if (current === 'not-determined') {
      const granted = await systemPreferences.askForMediaAccess('microphone')
      return granted ? 'granted' : 'denied'
    }
    return current === 'restricted' ? 'restricted' : 'denied'
  })
  ipcMain.handle(IpcChannel.SearchWindow_FetchResource, async (_, url: string) => {
    return await searchService.fetchSearchResource(url)
  })
  ipcMain.handle(IpcChannel.WebPage_Read, async (_, url: string) => {
    return await webPageReaderService.read(url)
  })

  // webview
  ipcMain.handle(IpcChannel.Webview_SetOpenLinkExternal, (_, webviewId: number, isExternal: boolean) =>
    setOpenLinkExternal(webviewId, isExternal)
  )
  ipcMain.handle(IpcChannel.Webview_SetSpellCheckEnabled, (_, webviewId: number, isEnable: boolean) => {
    const webview = webContents.fromId(webviewId)
    if (!webview) return
    webview.session.setSpellCheckerEnabled(isEnable)
  })

  // Webview print and save handlers
  ipcMain.handle(IpcChannel.Webview_PrintToPDF, async (_, webviewId: number) => {
    const { printWebviewToPDF } = await import('./services/WebviewService')
    return await printWebviewToPDF(webviewId)
  })

  ipcMain.handle(IpcChannel.Webview_SaveAsHTML, async (_, webviewId: number) => {
    const { saveWebviewAsHTML } = await import('./services/WebviewService')
    return await saveWebviewAsHTML(webviewId)
  })

  // store sync
  storeSyncService.registerIpcHandler()

  // selection assistant
  SelectionService.registerIpcHandler()

  ipcMain.handle(IpcChannel.App_QuoteToMain, (_, text: string) => windowService.quoteToMainWindow(text))

  ipcMain.handle(IpcChannel.App_SetDisableHardwareAcceleration, (_, isDisable: boolean) => {
    configManager.setDisableHardwareAcceleration(isDisable)
  })
  ipcMain.handle(IpcChannel.App_SetUseSystemTitleBar, (_, isActive: boolean) => {
    configManager.setUseSystemTitleBar(isActive)
  })
  ipcMain.handle(IpcChannel.TRACE_SAVE_DATA, (_, topicId: string) => saveSpans(topicId))
  ipcMain.handle(IpcChannel.TRACE_GET_DATA, (_, topicId: string, traceId: string, modelName?: string) =>
    getSpans(topicId, traceId, modelName)
  )
  ipcMain.handle(IpcChannel.TRACE_SAVE_ENTITY, (_, entity: SpanEntity) => saveEntity(entity))
  ipcMain.handle(IpcChannel.TRACE_GET_ENTITY, (_, spanId: string) => getEntity(spanId))
  ipcMain.handle(IpcChannel.TRACE_BIND_TOPIC, (_, topicId: string, traceId: string) => bindTopic(traceId, topicId))
  ipcMain.handle(IpcChannel.TRACE_CLEAN_TOPIC, (_, topicId: string, traceId?: string) => cleanTopic(topicId, traceId))
  ipcMain.handle(IpcChannel.TRACE_TOKEN_USAGE, (_, spanId: string, usage: TokenUsage) => tokenUsage(spanId, usage))
  ipcMain.handle(IpcChannel.TRACE_CLEAN_HISTORY, (_, topicId: string, traceId: string, modelName?: string) =>
    cleanHistoryTrace(topicId, traceId, modelName)
  )
  ipcMain.handle(
    IpcChannel.TRACE_OPEN_WINDOW,
    (_, topicId: string, traceId: string, autoOpen?: boolean, modelName?: string) =>
      openTraceWindow(topicId, traceId, autoOpen, modelName)
  )
  ipcMain.handle(IpcChannel.TRACE_SET_TITLE, (_, title: string) => setTraceWindowTitle(title))
  ipcMain.handle(IpcChannel.TRACE_ADD_END_MESSAGE, (_, spanId: string, modelName: string, message: string) =>
    addEndMessage(spanId, modelName, message)
  )
  ipcMain.handle(IpcChannel.TRACE_CLEAN_LOCAL_DATA, () => cleanLocalData())
  ipcMain.handle(
    IpcChannel.TRACE_ADD_STREAM_MESSAGE,
    (_, spanId: string, modelName: string, context: string, msg: any) =>
      addStreamMessage(spanId, modelName, context, msg)
  )

  ipcMain.handle(IpcChannel.App_GetDiskInfo, async (_, directoryPath: string) => {
    try {
      const diskSpace = await checkDiskSpace(directoryPath) // { free, size } in bytes
      logger.debug('disk space', diskSpace)
      const { free, size } = diskSpace
      return {
        free,
        size
      }
    } catch (error) {
      logger.error('check disk space error', error as Error)
      return null
    }
  })
  // API Server
  apiServerService.registerIpcHandlers()

  // Anthropic OAuth
  ipcMain.handle(IpcChannel.Anthropic_StartOAuthFlow, () => anthropicService.startOAuthFlow())
  ipcMain.handle(IpcChannel.Anthropic_CompleteOAuthWithCode, (_, code: string) =>
    anthropicService.completeOAuthWithCode(code)
  )
  ipcMain.handle(IpcChannel.Anthropic_CancelOAuthFlow, () => anthropicService.cancelOAuthFlow())
  ipcMain.handle(IpcChannel.Anthropic_GetAccessToken, () => anthropicService.getValidAccessToken())
  ipcMain.handle(IpcChannel.Anthropic_HasCredentials, () => anthropicService.hasCredentials())
  ipcMain.handle(IpcChannel.Anthropic_ClearCredentials, () => anthropicService.clearCredentials())

  // ExternalApps
  ipcMain.handle(IpcChannel.ExternalApps_DetectInstalled, () => externalAppsService.detectInstalledApps())

  // CodeTools
  ipcMain.handle(IpcChannel.CodeTools_Run, codeToolsService.run)
  ipcMain.handle(IpcChannel.CodeTools_GetAvailableTerminals, () => codeToolsService.getAvailableTerminalsForPlatform())
  ipcMain.handle(IpcChannel.CodeTools_SetCustomTerminalPath, (_, terminalId: string, path: string) =>
    codeToolsService.setCustomTerminalPath(terminalId, path)
  )
  ipcMain.handle(IpcChannel.CodeTools_GetCustomTerminalPath, (_, terminalId: string) =>
    codeToolsService.getCustomTerminalPath(terminalId)
  )
  ipcMain.handle(IpcChannel.CodeTools_RemoveCustomTerminalPath, (_, terminalId: string) =>
    codeToolsService.removeCustomTerminalPath(terminalId)
  )

  // OCR
  ipcMain.handle(IpcChannel.OCR_ocr, (event, file: SupportedOcrFile, provider: OcrProvider, task?: OcrTask) =>
    ocrService.ocr(
      file,
      provider,
      task ? { ...task, operationId: event.sender.id + ':' + task.operationId } : undefined
    )
  )
  ipcMain.handle(IpcChannel.OCR_Cancel, (event, operationId: string, taskId?: string) =>
    ocrService.tasks.cancel(event.sender.id + ':' + operationId, taskId)
  )
  ipcMain.handle(IpcChannel.OCR_Capabilities, (_, langs?: string[]) => ocrService.capabilities(langs))
  ipcMain.handle(IpcChannel.OCR_ListProviders, () => ocrService.listProviderIds())

  // OVMS
  ipcMain.handle(IpcChannel.Ovms_IsSupported, () => isOvmsSupported)
  if (isOvmsSupported) {
    const { ovmsManager } = await import('./services/OvmsManager')
    if (ovmsManager) {
      ipcMain.handle(
        IpcChannel.Ovms_AddModel,
        (_, modelName: string, modelId: string, modelSource: string, task: string) =>
          ovmsManager.addModel(modelName, modelId, modelSource, task)
      )
      ipcMain.handle(IpcChannel.Ovms_StopAddModel, () => ovmsManager.stopAddModel())
      ipcMain.handle(IpcChannel.Ovms_GetModels, () => ovmsManager.getModels())
      ipcMain.handle(IpcChannel.Ovms_IsRunning, () => ovmsManager.initializeOvms())
      ipcMain.handle(IpcChannel.Ovms_GetStatus, () => ovmsManager.getOvmsStatus())
      ipcMain.handle(IpcChannel.Ovms_RunOVMS, () => ovmsManager.runOvms())
      ipcMain.handle(IpcChannel.Ovms_StopOVMS, () => ovmsManager.stopOvms())
    } else {
      logger.error('Unexpected behavior: undefined ovmsManager, but OVMS should be supported.')
    }
  } else {
    const fallback = () => {
      throw new Error('OVMS is only supported on Windows with intel CPU.')
    }
    ipcMain.handle(IpcChannel.Ovms_AddModel, fallback)
    ipcMain.handle(IpcChannel.Ovms_StopAddModel, fallback)
    ipcMain.handle(IpcChannel.Ovms_GetModels, fallback)
    ipcMain.handle(IpcChannel.Ovms_IsRunning, fallback)
    ipcMain.handle(IpcChannel.Ovms_GetStatus, fallback)
    ipcMain.handle(IpcChannel.Ovms_RunOVMS, fallback)
    ipcMain.handle(IpcChannel.Ovms_StopOVMS, fallback)
  }

  // CherryAI
  ipcMain.handle(IpcChannel.Cherryai_GetSignature, (_, params) => generateSignature(params))

  // Global Skills
  ipcMain.handle(IpcChannel.Skill_Inspect, async (_, skillId: string) => {
    try {
      return { success: true, data: await skillService.inspect(skillId) }
    } catch {
      return { success: false, error: 'Unable to inspect Skill compatibility' }
    }
  })
  ipcMain.handle(IpcChannel.Skill_List, async () => {
    try {
      const data = await skillService.list()
      return { success: true, data }
    } catch (error) {
      logger.error('Failed to list skills', { error })
      return { success: false, error }
    }
  })

  ipcMain.handle(IpcChannel.Skill_Install, async (_, options) => {
    try {
      const data = await skillService.install({ installSource: options.installSource })
      return { success: true, data }
    } catch (error) {
      logger.error('Failed to install skill', { options, error })
      return { success: false, error }
    }
  })

  ipcMain.handle(IpcChannel.Skill_Uninstall, async (_, skillId: string) => {
    try {
      await skillService.uninstall(skillId)
      return { success: true, data: undefined }
    } catch (error) {
      logger.error('Failed to uninstall skill', { skillId, error })
      return { success: false, error }
    }
  })

  ipcMain.handle(IpcChannel.Skill_Toggle, async (_, options) => {
    try {
      const data = await skillService.toggle(options)
      return { success: true, data }
    } catch (error) {
      logger.error('Failed to toggle skill', { options, error })
      return { success: false, error }
    }
  })

  ipcMain.handle(IpcChannel.Skill_InstallFromZip, async (_, options) => {
    try {
      const data = await skillService.installFromZip(options)
      return { success: true, data }
    } catch (error) {
      logger.error('Failed to install skill from ZIP', { options, error })
      return { success: false, error }
    }
  })

  ipcMain.handle(IpcChannel.Skill_InstallFromDirectory, async (_, options) => {
    try {
      const data = await skillService.installFromDirectory(options)
      return { success: true, data }
    } catch (error) {
      logger.error('Failed to install skill from directory', { options, error })
      return { success: false, error }
    }
  })

  ipcMain.handle(IpcChannel.Skill_ReadFile, async (_, skillId: string, filename: string) => {
    try {
      const data = await skillService.readFile(skillId, filename)
      return { success: true, data }
    } catch (error) {
      logger.error('Failed to read skill file', { skillId, filename, error })
      return { success: false, error }
    }
  })

  ipcMain.handle(IpcChannel.Skill_ListFiles, async (_, skillId: string) => {
    try {
      const data = await skillService.listFiles(skillId)
      return { success: true, data }
    } catch (error) {
      logger.error('Failed to list skill files', { skillId, error })
      return { success: false, error }
    }
  })

  ipcMain.handle(IpcChannel.Skill_ListLocal, async (_, workdir: string) => {
    try {
      const data = await skillService.listLocal(workdir)
      return { success: true, data }
    } catch (error) {
      logger.error('Failed to list local plugins', { workdir, error })
      return { success: false, error }
    }
  })

  ipcMain.handle(IpcChannel.LocalTransfer_ListServices, () => localTransferService.getState())
  ipcMain.handle(IpcChannel.LocalTransfer_StartScan, () => localTransferService.startDiscovery({ resetList: true }))
  ipcMain.handle(IpcChannel.LocalTransfer_StopScan, () => localTransferService.stopDiscovery())
  ipcMain.handle(IpcChannel.LocalTransfer_Connect, (_, payload: LocalTransferConnectPayload) =>
    lanTransferClientService.connectAndHandshake(payload)
  )
  ipcMain.handle(IpcChannel.LocalTransfer_Disconnect, () => lanTransferClientService.disconnect())
  ipcMain.handle(IpcChannel.LocalTransfer_SendFile, async (event, payload: { filePath: string }) => {
    const filePath = await backupManager.getLanTransferSendPath(event.sender.id, payload.filePath)
    return lanTransferClientService.sendFile(filePath)
  })
  ipcMain.handle(IpcChannel.LocalTransfer_CancelTransfer, () => lanTransferClientService.cancelTransfer())

  ipcMain.handle(IpcChannel.APP_CrashRenderProcess, () => {
    requireMainWindow().webContents.forcefullyCrashRenderer()
  })

  // OpenClaw
  ipcMain.handle(IpcChannel.OpenClaw_CheckInstalled, openClawService.checkInstalled)
  ipcMain.handle(IpcChannel.OpenClaw_Install, openClawService.install)
  ipcMain.handle(IpcChannel.OpenClaw_Uninstall, openClawService.uninstall)
  ipcMain.handle(IpcChannel.OpenClaw_StartGateway, openClawService.startGateway)
  ipcMain.handle(IpcChannel.OpenClaw_StopGateway, openClawService.stopGateway)
  ipcMain.handle(IpcChannel.OpenClaw_GetStatus, openClawService.getStatus)
  ipcMain.handle(IpcChannel.OpenClaw_CheckHealth, openClawService.checkHealth)
  ipcMain.handle(IpcChannel.OpenClaw_GetDashboardUrl, openClawService.getDashboardUrl)
  ipcMain.handle(IpcChannel.OpenClaw_SyncConfig, openClawService.syncProviderConfig)
  ipcMain.handle(IpcChannel.OpenClaw_GetChannels, openClawService.getChannelStatus)
  ipcMain.handle(IpcChannel.OpenClaw_CheckUpdate, openClawService.checkUpdate)
  ipcMain.handle(IpcChannel.OpenClaw_PerformUpdate, openClawService.performUpdate)

  // WeChat
  ipcMain.handle(IpcChannel.WeChat_HasCredentials, async (_, channelId: string) => {
    const tokenPath = path.join(getDataPath('Channels'), `weixin_bot_${channelId}.json`)
    try {
      const raw = await fs.promises.readFile(tokenPath, 'utf8')
      const parsed = JSON.parse(raw)
      return { exists: true, userId: parsed.userId as string | undefined }
    } catch {
      return { exists: false }
    }
  })

  ipcMain.handle(IpcChannel.WeChat_Reconnect, async (_, channelId: string) => {
    const { isLegacyAutomationEnabled, LEGACY_AUTOMATION_DISABLED_MESSAGE, LEGACY_AUTOMATION_DISABLED_CODE } =
      await import('@shared/agents/legacyAutomation')
    if (!isLegacyAutomationEnabled()) {
      return { success: false, error: LEGACY_AUTOMATION_DISABLED_MESSAGE, code: LEGACY_AUTOMATION_DISABLED_CODE }
    }
    const tokenPath = path.join(getDataPath('Channels'), `weixin_bot_${channelId}.json`)
    try {
      const { DEFAULT_FUSION_AGENT_ID } = await import('@shared/config/agents')
      const { channelService } = await import('@main/services/agents/services/ChannelService')
      const { channelManager } = await import('@main/services/agents/services/channels/ChannelManager')
      const channel = await channelService.getChannel(channelId)
      if (!channel || channel.type !== 'wechat') {
        return { success: false, error: 'WeChat channel not found' }
      }

      await fs.promises.rm(tokenPath, { force: true }).catch(() => {})
      await fs.promises.rm(tokenPath.replace(/\.json$/, '.context-tokens.json'), { force: true }).catch(() => {})

      if (!channel.isActive || !channel.agentId) {
        await channelService.updateChannel(channelId, {
          isActive: true,
          agentId: channel.agentId ?? DEFAULT_FUSION_AGENT_ID
        })
      }

      await channelManager.syncChannel(channelId)
      return { success: true }
    } catch (error) {
      logger.error('Failed to reconnect WeChat channel', {
        channelId,
        error: error instanceof Error ? error.message : String(error)
      })
      return { success: false, error: error instanceof Error ? error.message : String(error) }
    }
  })

  // Analytics
  ipcMain.handle(IpcChannel.Analytics_TrackTokenUsage, (_, data: TokenUsageData) =>
    analyticsService.trackTokenUsage(data)
  )

  return (window) => {
    browserLiveService.bindRenderer(window.webContents)
    const current = { service: new ImageCanvasService(window), control: Promise.resolve<unknown>(undefined) }
    canvas = current
    appUpdateService.bindWindow(window)
    window.on('maximize', () => window.webContents.send(IpcChannel.Windows_MaximizedChanged, true))
    window.on('unmaximize', () => window.webContents.send(IpcChannel.Windows_MaximizedChanged, false))
    window.once('closed', () => {
      if (canvas === current) canvas = undefined
    })
  }
}
