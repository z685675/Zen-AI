// don't reorder this file, it's used to initialize the app data dir and
// other which should be run before the main process is ready
// eslint-disable-next-line
import './bootstrap'

import '@main/config'

import { loggerService } from '@logger'
import { electronApp, optimizer } from '@electron-toolkit/utils'
import { replaceDevtoolsFont } from '@main/utils/windowUtil'
import { APP_BUNDLE_ID, APP_EXECUTABLE_NAME } from '@shared/config/constant'
import { app, crashReporter } from 'electron'
import installExtension, { REACT_DEVELOPER_TOOLS, REDUX_DEVTOOLS } from 'electron-devtools-installer'
import { isDev, isLinux, isWin } from './constant'

import process from 'node:process'

import { registerIpc } from './ipc'
import { modelCapacityService } from './services/ModelCapacityService'
import { shutdownBrowserServers } from './mcpServers/browser/server'
import { browserLiveService } from './services/BrowserLiveService'
import { agentService } from './services/agents'
import { DatabaseManager } from './services/agents/database/DatabaseManager'
import { stopOpenCodeProcesses } from './services/agents/services/opencode/process'
import { cuaDriverService } from './services/CuaDriverService'
import { stopAllDshRuntimes } from './services/dshPreview/runtime'
import { allowAssistantExit, hasAssistantTasks } from './services/AssistantExitGuard'
import { createAsyncQuitGuard, runQuitCleanup } from './services/AsyncQuitGuard'
import { schedulerService } from './services/agents/services/SchedulerService'
import { automationService } from './services/agents/services/automation/AutomationService'
import { bootstrapBuiltinAgents } from './services/agents/services/builtin/BuiltinAgentBootstrap'
import { channelManager } from './services/agents/services/channels'
import { registerSessionStreamIpc } from './services/agents/services/channels/sessionStreamIpc'
import { analyticsService } from './services/AnalyticsService'
import { apiServerService } from './services/ApiServerService'
import { appMenuService } from './services/AppMenuService'
import { configManager } from './services/ConfigManager'
import { remoteModelPolicyService } from './services/RemoteModelPolicyService'
import { lanTransferClientService } from './services/lanTransfer'
import mcpService from './services/MCPService'
import { localTransferService } from './services/LocalTransferService'
import { openClawService } from './services/OpenClawService'
import { nodeTraceService } from './services/NodeTraceService'
import powerMonitorService from './services/PowerMonitorService'
import { reduxService } from './services/ReduxService'
import {
  CHERRY_STUDIO_PROTOCOL,
  handleProtocolUrl,
  registerProtocolClient,
  setupAppImageDeepLink
} from './services/ProtocolClient'
import { importProviderFromFile, isProviderImportFilePath } from './services/urlschema/provider-import'
import selectionService, { initSelectionService } from './services/SelectionService'
import { registerShortcuts, unregisterAllShortcuts } from './services/ShortcutService'
import storeSyncService from './services/StoreSyncService'
import { TrayService } from './services/TrayService'
import { versionService } from './services/VersionService'
import { windowService } from './services/WindowService'
import { hotpatchService } from './services/hotpatch/service'
import { initWebviewHotkeys } from './services/WebviewService'
import { runAsyncFunction } from './utils'
import { isOvmsSupported } from './services/OvmsManager'
import { extractRtkBinaries } from './utils/rtk'

const logger = loggerService.withContext('MainEntry')

// enable local crash reports
crashReporter.start({
  companyName: 'Zen AI',
  productName: 'ZenAI',
  submitURL: '',
  uploadToServer: false
})

/**
 * Disable hardware acceleration if setting is enabled
 */
const disableHardwareAcceleration = configManager.getDisableHardwareAcceleration()
if (disableHardwareAcceleration) {
  app.disableHardwareAcceleration()
}

/**
 * Disable chromium's window animations
 * main purpose for this is to avoid the transparent window flashing when it is shown
 * (especially on Windows for SelectionAssistant Toolbar)
 * Know Issue: https://github.com/electron/electron/issues/12130#issuecomment-627198990
 */
if (isWin) {
  app.commandLine.appendSwitch('wm-window-animations-disabled')
  // An occluded Chromium view can lose its compositor surface while the browser is docked.
  const disabledFeatures = app.commandLine.getSwitchValue('disable-features')
  app.commandLine.appendSwitch(
    'disable-features',
    [disabledFeatures, 'CalculateNativeWinOcclusion'].filter(Boolean).join(',')
  )
}

/**
 * Enable GlobalShortcutsPortal for Linux Wayland Protocol
 * see: https://www.electronjs.org/docs/latest/api/global-shortcut
 */
if (isLinux && process.env.XDG_SESSION_TYPE === 'wayland') {
  app.commandLine.appendSwitch('enable-features', 'GlobalShortcutsPortal')
}

/**
 * Set window class and name for Linux
 * This ensures the window manager identifies the app correctly on both X11 and Wayland
 */
if (isLinux) {
  app.commandLine.appendSwitch('class', 'ZenAI')
  app.commandLine.appendSwitch('name', APP_EXECUTABLE_NAME)
}

// DocumentPolicyIncludeJSCallStacksInCrashReports: Enable features for unresponsive renderer js call stacks
// EarlyEstablishGpuChannel,EstablishGpuChannelAsync: Enable features for early establish gpu channel
// speed up the startup time
// https://github.com/microsoft/vscode/pull/241640/files
app.commandLine.appendSwitch(
  'enable-features',
  'DocumentPolicyIncludeJSCallStacksInCrashReports,EarlyEstablishGpuChannel,EstablishGpuChannelAsync'
)
const configuredHeaderSessions = new WeakSet<Electron.Session>()
app.on('web-contents-created', (_, webContents) => {
  const session = webContents.session
  if (!configuredHeaderSessions.has(session)) {
    configuredHeaderSessions.add(session)
    session.webRequest.onHeadersReceived((details, callback) => {
      const headers = { ...details.responseHeaders }
      const guest = details.webContents
      const owner = windowService.getMainWindow()
      if (
        !hotpatchService.secure &&
        guest?.getType() === 'webview' &&
        owner &&
        !owner.isDestroyed() &&
        guest.hostWebContents === owner.webContents
      ) {
        for (const name of Object.keys(headers))
          if (name.toLowerCase() === 'x-frame-options' || name.toLowerCase() === 'content-security-policy') {
            delete headers[name]
          }
      }
      const existing = Object.keys(headers).find((name) => name.toLowerCase() === 'document-policy')
      const policy = 'include-js-call-stacks-in-crash-reports'
      if (existing) {
        if (!headers[existing].some((value) => value.includes(policy))) {
          headers[existing] = [...headers[existing], policy]
        }
      } else {
        headers['Document-Policy'] = [policy]
      }
      callback({ responseHeaders: headers })
    })
  }

  webContents.on('unresponsive', async () => {
    // Interrupt execution and collect call stack from unresponsive renderer
    logger.error('Renderer unresponsive start')
    const callStack = await webContents.mainFrame.collectJavaScriptCallStack()
    logger.error(`Renderer unresponsive js call stack\n ${callStack}`)
  })
})

// in production mode, handle uncaught exception and unhandled rejection globally
if (!isDev) {
  // handle uncaught exception
  process.on('uncaughtException', (error) => {
    logger.error('Uncaught Exception:', error)
  })

  // handle unhandled rejection
  process.on('unhandledRejection', (reason, promise) => {
    logger.error(`Unhandled Rejection at: ${promise} reason: ${reason}`)
  })
}

// Check for single instance lock
if (!app.requestSingleInstanceLock()) {
  app.quit()
  process.exit(0)
} else {
  // This method will be called when Electron has finished
  // initialization and is ready to create browser windows.
  // Some APIs can only be used after this event occurs.

  void app.whenReady().then(async () => {
    // Record current version for tracking
    // A preparation for v2 data refactoring
    versionService.recordCurrentVersion()

    initWebviewHotkeys()
    // Set app user model id for windows
    electronApp.setAppUserModelId(import.meta.env.VITE_MAIN_BUNDLE_ID || APP_BUNDLE_ID)

    // Mac: Hide dock icon before window creation when launch to tray is set
    const isLaunchToTray = configManager.getLaunchToTray()
    if (isLaunchToTray) {
      app.dock?.hide()
    }

    // Check for backup restore marker and complete restoration (highest priority, before window creation)
    const { BackupManager } = await import('./services/BackupManager')
    await BackupManager.handleStartupRestore()

    await hotpatchService.prepare()

    nodeTraceService.init()
    powerMonitorService.init()
    analyticsService.init()

    const bindWindowIpc = await registerIpc(app)
    registerSessionStreamIpc()
    windowService.setMainWindowInitializer((window) => {
      hotpatchService.bindWindow(window)
      reduxService.bindWindow(window)
      storeSyncService.bindMainWindow(window)
      bindWindowIpc(window)
      registerShortcuts(window)
      window.once('closed', unregisterAllShortcuts)
      replaceDevtoolsFont(window)
    })
    windowService.createMainWindow()

    new TrayService()

    // Setup macOS application menu
    appMenuService?.setupApplicationMenu()

    // Extract bundled rtk binary to the dedicated app bin directory on first run.
    extractRtkBinaries().catch((error) => {
      logger.warn('Failed to extract rtk binaries (non-fatal)', {
        error: error instanceof Error ? error.message : String(error)
      })
    })

    app.on('activate', () => windowService.showMainWindow())

    void modelCapacityService.getSnapshot()
    void remoteModelPolicyService.refresh()
    localTransferService.startDiscovery({ resetList: true })

    // Setup deep link for AppImage on Linux
    await setupAppImageDeepLink()

    if (isDev) {
      installExtension([REDUX_DEVTOOLS, REACT_DEVELOPER_TOOLS])
        .then((name) => logger.info(`Added Extension:  ${name}`))
        .catch((err) => logger.error('An error occurred: ', err))
    }

    //start selection assistant service
    initSelectionService()

    void runAsyncFunction(async () => {
      // Built-in model selection reads providers from the persisted renderer store.
      // Wait for rehydration so a slow startup cannot silently skip model migration.
      await reduxService.waitUntilReady()
      if (!(await hotpatchService.startupReady)) return

      // Initialize built-in skills and agents (sequential to avoid SQLITE_BUSY)
      // TODO: v2 lifecycle
      await bootstrapBuiltinAgents()

      // Start API server if enabled or if agents exist
      try {
        const config = await apiServerService.getCurrentConfig()
        logger.info('API server config:', config)

        // Check if there are any agents
        let shouldStart = config.enabled
        if (!shouldStart) {
          try {
            const { total } = await agentService.listAgents({ limit: 1 })
            if (total > 0) {
              shouldStart = true
              logger.info(`Detected ${total} agent(s), auto-starting API server`)
            }
          } catch (error: any) {
            logger.warn('Failed to check agent count:', error)
          }
        }

        if (shouldStart) {
          await apiServerService.start({ ensureBuiltinAgents: false })
        }

        // Pause legacy schedules/heartbeats. No automatic runs while integrations are retired.
        await schedulerService.restoreSchedulers()

        // Disconnect/disable legacy adapters, preserving settings, credentials and history.
        await channelManager.start()
        await automationService.start()
      } catch (error: any) {
        logger.error('Failed to check/start API server:', error)
      }
    })
  })

  registerProtocolClient(app)

  // macOS specific: handle protocol when app is already running

  app.on('open-url', (event, url) => {
    event.preventDefault()
    handleProtocolUrl(url)
  })

  app.on('open-file', (event, filePath) => {
    event.preventDefault()
    if (isProviderImportFilePath(filePath)) {
      void importProviderFromFile(filePath)
    }
  })

  const handleOpenUrl = (args: string[]) => {
    const url = args.find((arg) => arg.startsWith(CHERRY_STUDIO_PROTOCOL + '://'))
    if (url) handleProtocolUrl(url)
  }

  const handleOpenProviderImportFile = (args: string[]) => {
    const filePath = args.find((arg) => isProviderImportFilePath(arg))
    if (filePath) {
      void importProviderFromFile(filePath)
    }
  }

  // for windows to start with url
  handleOpenUrl(process.argv)
  handleOpenProviderImportFile(process.argv)

  // Listen for second instance
  app.on('second-instance', (_event, argv) => {
    windowService.showMainWindow()

    // Protocol handler for Windows/Linux
    // The commandLine is an array of strings where the last item might be the URL
    handleOpenUrl(argv)
    handleOpenProviderImportFile(argv)
  })

  app.on('browser-window-created', (_, window) => {
    optimizer.watchWindowShortcuts(window)
  })

  let assistantQuitPending = false
  let quitResourcesStopped = false
  app.on('before-quit', (event) => {
    if (!app.isQuitting && hasAssistantTasks()) {
      event.preventDefault()
      if (!assistantQuitPending) {
        assistantQuitPending = true
        void allowAssistantExit().then((confirmed) => {
          assistantQuitPending = false
          if (confirmed) {
            app.isQuitting = true
            app.quit()
          }
        })
      }
      return
    }
    if (quitResourcesStopped) return
    quitResourcesStopped = true
    void stopOpenCodeProcesses().catch(() => {
      // The same shutdown promise is observed by the asynchronous quit guard.
    })
    app.isQuitting = true
    app.isInstallingUpdate = app.isInstallingUpdate ?? false

    // quit selection service
    if (selectionService) {
      selectionService.quit()
    }

    lanTransferClientService.dispose()
    localTransferService.dispose()
  })

  app.on(
    'will-quit',
    createAsyncQuitGuard({
      quit: (cleanupError) => {
        // A cleanup error/deadline is not a successful graceful exit. In
        // particular, never silently turn an unclosed native DB into exit 0.
        if (cleanupError !== undefined) app.exit(1)
        else app.quit()
      },
      onError: (error) =>
        logger.warn('Application cleanup did not finish normally:', {
          error:
            error instanceof Error ? { name: error.name, message: error.message, stack: error.stack } : String(error)
        }),
      cleanup: async () => {
        await runQuitCleanup(
          [
            {
              name: 'ovms',
              stop: async () => {
                if (!isOvmsSupported) return
                const { ovmsManager } = await import('./services/OvmsManager')
                if (ovmsManager) {
                  const result = await ovmsManager.stopOvms()
                  if (!result.success) throw new Error(result.message ?? 'OVMS shutdown failed')
                }
              }
            },
            { name: 'opencode', stop: stopOpenCodeProcesses },
            { name: 'browser-live', stop: () => browserLiveService.shutdown() },
            { name: 'cua-driver', stop: () => cuaDriverService.stop() },
            { name: 'scheduler', stop: () => schedulerService.stopAll() },
            { name: 'automation', stop: () => automationService.stop() },
            { name: 'dsh-preview', stop: () => stopAllDshRuntimes() },
            { name: 'channels', stop: () => channelManager.stop() },
            { name: 'analytics', stop: () => analyticsService.destroy() },
            { name: 'openclaw', stop: () => openClawService.stopGateway() },
            { name: 'browser-tools', stop: () => shutdownBrowserServers() },
            { name: 'mcp', stop: () => mcpService.cleanup() },
            { name: 'api-server', stop: () => apiServerService.stop({ closeActiveConnections: true }) },
            // Release native libSQL while Node/Electron is still alive, not in a
            // native finalizer after service and process teardown has begun.
            { name: 'assistant-database', stop: () => DatabaseManager.shutdown() }
          ],
          (service, error) => logger.warn('Error cleaning up service:', { service, error }),
          (service, state, durationMs) => logger.info('Application cleanup step', { service, state, durationMs })
        )

        // finish the logger
        await logger.finish()
      }
    })
  )

  // In this file you can include the rest of your app"s specific main process
  // code. You can also put them in separate files and require them here.
}
