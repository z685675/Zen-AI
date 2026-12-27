import type { ModelImage, ModelImageProtocol } from '@shared/modelImage'
type ProfileEdit = { ticket: string; content: string; saved: string; hasLegacy: boolean }
import type { TokenUsageData } from '@cherrystudio/analytics-client'
import { electronAPI } from '@electron-toolkit/preload'
import type { SpanEntity, TokenUsage } from '@mcp-trace/trace-core'
import type { SpanContext } from '@opentelemetry/api'
import type {
  AssistantFileChange,
  AssistantFilePreview,
  AssistantFileRestoreResult
} from '@shared/agents/assistantFileChanges'
import type { AutomationRequest, AutomationResponse } from '@shared/agents/automation'
import type { FolderAttachmentChange, FolderAttachmentResult } from '@shared/agents/folderAttachments'
import type { AgentPermissionUpdate } from '@shared/agents/permissions'
import type { AgentInputReceipt, AgentRunInput, AgentRunInputStatus } from '@shared/agents/sessionInput'
import type {
  BrowserLiveFrame,
  BrowserLiveInput,
  BrowserLiveNavigation,
  BrowserLivePageScroll,
  BrowserLiveScrollRequest,
  BrowserLiveState,
  BrowserLiveViewport
} from '@shared/browserLive'
import type { GitBashPathInfo, TerminalConfig } from '@shared/config/constant'
import type {
  ImageCanvasAppearance,
  ImageCanvasOpen,
  ImageCanvasProvider,
  ImageViewBounds,
  LegacyImageRecord
} from '@shared/config/imageCanvas'
import type { LogLevel, LogSourceWithContext } from '@shared/config/logger'
import type { ModelAvailabilitySnapshot } from '@shared/config/modelAvailability'
import type { ModelPolicySnapshot } from '@shared/config/modelPolicy'
import type { ModelRecoveryIntent } from '@shared/config/modelRecovery'
import type {
  CodeToolsRunResult,
  FileChangeEvent,
  LanClientEvent,
  LanFileCompleteMessage,
  LanHandshakeAckMessage,
  LocalTransferConnectPayload,
  LocalTransferState,
  OperationResult,
  WebviewKeyEvent
} from '@shared/config/types'
import type { MCPServerLogEntry } from '@shared/config/types'
import type {
  DesktopControlPermissions,
  DesktopControlStateEvent,
  DesktopControlStatus,
  DesktopPermissionKind
} from '@shared/desktopControl'
import type { ExternalAppInfo } from '@shared/externalApp/types'
import type { FilePathCheck } from '@shared/filePathStatus'
import { IpcChannel } from '@shared/IpcChannel'
import type {
  AudioStreamChunkPayload,
  AudioStreamClientEvent,
  AudioStreamControlRequest,
  AudioStreamStartRequest,
  AudioStreamStartResponse,
  ManagedAudioPolishRequest,
  ManagedAudioPolishResponse,
  ManagedAudioTranscribeRequest,
  ManagedAudioTranscribeResponse,
  MicrophonePermissionStatus
} from '@shared/managedAudio'
import type { ManagedSearchRequest, ManagedSearchResponse } from '@shared/managedSearch'
import { MODEL_CAPACITY_IPC, type ModelCapacityCatalog } from '@shared/modelCapacity'
import { MODEL_TRANSPORT_IPC, type ModelTransportBridge } from '@shared/modelTransport'
import type { PairingReply } from '@shared/providerPairing'
import type { ReleaseHistorySnapshot } from '@shared/releaseHistory'
import type { Notification } from '@types'
import type {
  AddMemoryOptions,
  AssistantMessage,
  EmbeddedFileImage,
  EmbeddedFileImageOptions,
  FileListResponse,
  FileMetadata,
  FileUploadResponse,
  GetApiServerStatusResult,
  KnowledgeBaseParams,
  KnowledgeItem,
  KnowledgeSearchResult,
  MCPServer,
  MemoryConfig,
  MemoryListOptions,
  MemorySearchOptions,
  Model,
  OcrProvider,
  OcrResult,
  OcrTask,
  Provider,
  RestartApiServerStatusResult,
  S3Config,
  Shortcut,
  StartApiServerStatusResult,
  StopApiServerStatusResult,
  StructuredFileContent,
  SupportedOcrFile,
  ThemeMode,
  WebDavConfig
} from '@types'
import type { OpenDialogOptions, SaveDialogOptions } from 'electron'
import { contextBridge, ipcRenderer, shell, webUtils } from 'electron'
import type { CreateDirectoryOptions } from 'webdav'

import type { ActionItem } from '../renderer/src/types/selectionTypes'
import type {
  InstalledSkill,
  LocalSkill,
  SkillCompatibilityReport,
  SkillFileNode,
  SkillInstallFromDirectoryOptions,
  SkillInstallFromZipOptions,
  SkillInstallOptions,
  SkillResult,
  SkillToggleOptions
} from '../renderer/src/types/skill'

// OpenClaw types
type OpenClawGatewayStatus = 'stopped' | 'starting' | 'running' | 'error'

interface OpenClawHealthInfo {
  status: 'healthy' | 'unhealthy'
  gatewayPort: number
}

interface OpenClawChannelInfo {
  id: string
  name: string
  type: string
  status: 'connected' | 'disconnected' | 'error'
}

type DirectoryListOptions = {
  recursive?: boolean
  maxDepth?: number
  includeHidden?: boolean
  includeFiles?: boolean
  includeDirectories?: boolean
  maxEntries?: number
  searchPattern?: string
}

export function tracedInvoke(channel: string, spanContext: SpanContext | undefined, ...args: any[]) {
  if (spanContext) {
    const data = { type: 'trace', context: spanContext }
    return ipcRenderer.invoke(channel, ...args, data)
  }
  return ipcRenderer.invoke(channel, ...args)
}

// Custom APIs for renderer
const api = {
  browserLive: {
    getState: (sessionId: string): Promise<BrowserLiveState> =>
      ipcRenderer.invoke(IpcChannel.BrowserLive_GetState, sessionId),
    subscribe: (sessionId: string): Promise<BrowserLiveState> =>
      ipcRenderer.invoke(IpcChannel.BrowserLive_Subscribe, sessionId),
    unsubscribe: (sessionId: string): Promise<void> =>
      ipcRenderer.invoke(IpcChannel.BrowserLive_Unsubscribe, sessionId),
    setViewport: (sessionId: string, viewport: BrowserLiveViewport): Promise<boolean> =>
      ipcRenderer.invoke(IpcChannel.BrowserLive_SetViewport, sessionId, viewport),
    pageScroll: (sessionId: string, request: BrowserLiveScrollRequest): Promise<BrowserLivePageScroll | null> =>
      ipcRenderer.invoke(IpcChannel.BrowserLive_PageScroll, sessionId, request),
    sendInput: (sessionId: string, input: BrowserLiveInput): Promise<boolean> =>
      ipcRenderer.invoke(IpcChannel.BrowserLive_SendInput, sessionId, input),
    switchTab: (sessionId: string, tabId: string): Promise<boolean> =>
      ipcRenderer.invoke(IpcChannel.BrowserLive_SwitchTab, sessionId, tabId),
    closeTab: (sessionId: string, tabId: string): Promise<boolean> =>
      ipcRenderer.invoke(IpcChannel.BrowserLive_CloseTab, sessionId, tabId),
    navigate: (sessionId: string, action: BrowserLiveNavigation): Promise<boolean> =>
      ipcRenderer.invoke(IpcChannel.BrowserLive_Navigate, sessionId, action),
    takeControl: (sessionId: string): Promise<boolean> =>
      ipcRenderer.invoke(IpcChannel.BrowserLive_TakeControl, sessionId),
    continueHandoff: (sessionId: string): Promise<boolean> =>
      ipcRenderer.invoke(IpcChannel.BrowserLive_ContinueHandoff, sessionId),
    popOutWindow: (sessionId: string): Promise<boolean> =>
      ipcRenderer.invoke(IpcChannel.BrowserLive_PopOutWindow, sessionId),
    dockWindow: (sessionId: string): Promise<boolean> =>
      ipcRenderer.invoke(IpcChannel.BrowserLive_DockWindow, sessionId),
    onStateChanged: (callback: (state: BrowserLiveState) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, state: BrowserLiveState) => callback(state)
      ipcRenderer.on(IpcChannel.BrowserLive_StateChanged, listener)
      return () => ipcRenderer.removeListener(IpcChannel.BrowserLive_StateChanged, listener)
    },
    onFrame: (callback: (frame: BrowserLiveFrame) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, frame: BrowserLiveFrame) => callback(frame)
      ipcRenderer.on(IpcChannel.BrowserLive_Frame, listener)
      return () => ipcRenderer.removeListener(IpcChannel.BrowserLive_Frame, listener)
    }
  },
  desktopControl: {
    getStatus: (): Promise<DesktopControlStatus> => ipcRenderer.invoke(IpcChannel.DesktopControl_GetStatus),
    setEnabled: (enabled: boolean): Promise<DesktopControlStatus> =>
      ipcRenderer.invoke(IpcChannel.DesktopControl_SetEnabled, enabled),
    checkPermissions: (): Promise<DesktopControlPermissions> =>
      ipcRenderer.invoke(IpcChannel.DesktopControl_CheckPermissions),
    openPermissionSettings: (kind: DesktopPermissionKind): Promise<boolean> =>
      ipcRenderer.invoke(IpcChannel.DesktopControl_OpenPermissionSettings, kind),
    emergencyStop: (): Promise<void> => ipcRenderer.invoke(IpcChannel.DesktopControl_EmergencyStop),
    onStateChanged: (callback: (event: DesktopControlStateEvent) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, state: DesktopControlStateEvent) => callback(state)
      ipcRenderer.on(IpcChannel.DesktopControl_StateChanged, listener)
      return () => ipcRenderer.removeListener(IpcChannel.DesktopControl_StateChanged, listener)
    }
  },
  modelTransport: {
    start: (request) => ipcRenderer.invoke(MODEL_TRANSPORT_IPC.start, request),
    pull: (id) => ipcRenderer.invoke(MODEL_TRANSPORT_IPC.pull, id),
    cancel: (id, reason) => ipcRenderer.invoke(MODEL_TRANSPORT_IPC.cancel, id, reason)
  } satisfies ModelTransportBridge,
  imageCanvas: {
    open: (input: ImageCanvasOpen): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke('image-canvas:control', 'open', input),
    sync: (providers: ImageCanvasProvider[]): Promise<void> =>
      ipcRenderer.invoke('image-canvas:control', 'sync', providers),
    setAppearance: (appearance: ImageCanvasAppearance): Promise<void> =>
      ipcRenderer.invoke('image-canvas:control', 'appearance', appearance),
    importLegacy: (records: LegacyImageRecord[]): Promise<number> =>
      ipcRenderer.invoke('image-canvas:control', 'import-legacy', records),
    resize: (bounds: ImageViewBounds): Promise<void> => ipcRenderer.invoke('image-canvas:control', 'resize', bounds),
    setVisible: (visible: boolean): Promise<void> => ipcRenderer.invoke('image-canvas:control', 'visible', visible),
    close: (): Promise<void> => ipcRenderer.invoke('image-canvas:control', 'close')
  },
  assistantAutomation: (request: AutomationRequest): Promise<AutomationResponse> =>
    ipcRenderer.invoke(IpcChannel.AssistantAutomation_Action, request),
  getAppInfo: () => ipcRenderer.invoke(IpcChannel.App_Info),
  getDiskInfo: (directoryPath: string): Promise<{ free: number; size: number } | null> =>
    ipcRenderer.invoke(IpcChannel.App_GetDiskInfo, directoryPath),
  reload: () => ipcRenderer.invoke(IpcChannel.App_Reload),
  quit: () => ipcRenderer.invoke(IpcChannel.App_Quit),
  setProxy: (proxy: string | undefined, bypassRules?: string) =>
    ipcRenderer.invoke(IpcChannel.App_Proxy, proxy, bypassRules),
  setLanguage: (lang: string) => ipcRenderer.invoke(IpcChannel.App_SetLanguage, lang),
  setEnableSpellCheck: (isEnable: boolean) => ipcRenderer.invoke(IpcChannel.App_SetEnableSpellCheck, isEnable),
  setSpellCheckLanguages: (languages: string[]) => ipcRenderer.invoke(IpcChannel.App_SetSpellCheckLanguages, languages),
  setLaunchOnBoot: (isActive: boolean) => ipcRenderer.invoke(IpcChannel.App_SetLaunchOnBoot, isActive),
  setLaunchToTray: (isActive: boolean) => ipcRenderer.invoke(IpcChannel.App_SetLaunchToTray, isActive),
  setTray: (isActive: boolean) => ipcRenderer.invoke(IpcChannel.App_SetTray, isActive),
  setTrayOnClose: (isActive: boolean) => ipcRenderer.invoke(IpcChannel.App_SetTrayOnClose, isActive),
  setAutoUpdate: (isActive: boolean) => ipcRenderer.invoke(IpcChannel.App_SetAutoUpdate, isActive),
  setTheme: (theme: ThemeMode) => ipcRenderer.invoke(IpcChannel.App_SetTheme, theme),
  handleZoomFactor: (delta: number, reset: boolean = false) =>
    ipcRenderer.invoke(IpcChannel.App_HandleZoomFactor, delta, reset),
  select: (options: Electron.OpenDialogOptions) => ipcRenderer.invoke(IpcChannel.App_Select, options),
  hasWritePermission: (path: string) => ipcRenderer.invoke(IpcChannel.App_HasWritePermission, path),
  resolvePath: (path: string) => ipcRenderer.invoke(IpcChannel.App_ResolvePath, path),
  isPathInside: (childPath: string, parentPath: string) =>
    ipcRenderer.invoke(IpcChannel.App_IsPathInside, childPath, parentPath),
  setAppDataPath: (path: string) => ipcRenderer.invoke(IpcChannel.App_SetAppDataPath, path),
  getDataPathFromArgs: () => ipcRenderer.invoke(IpcChannel.App_GetDataPathFromArgs),
  copy: (oldPath: string, newPath: string, occupiedDirs: string[] = []) =>
    ipcRenderer.invoke(IpcChannel.App_Copy, oldPath, newPath, occupiedDirs),
  setStopQuitApp: (stop: boolean, reason: string) => ipcRenderer.invoke(IpcChannel.App_SetStopQuitApp, stop, reason),
  flushAppData: () => ipcRenderer.invoke(IpcChannel.App_FlushAppData),
  isNotEmptyDir: (path: string) => ipcRenderer.invoke(IpcChannel.App_IsNotEmptyDir, path),
  relaunchApp: (options?: Electron.RelaunchOptions) => ipcRenderer.invoke(IpcChannel.App_RelaunchApp, options),
  resetData: () => ipcRenderer.invoke(IpcChannel.App_ResetData),
  openWebsite: (url: string) => ipcRenderer.invoke(IpcChannel.Open_Website, url),
  checkForUpdate: () => ipcRenderer.invoke(IpcChannel.App_CheckForUpdate),
  getUpdateState: () => ipcRenderer.invoke(IpcChannel.App_GetUpdateState),
  releaseHistory: {
    get: (): Promise<ReleaseHistorySnapshot> => ipcRenderer.invoke(IpcChannel.App_GetReleaseHistory),
    refresh: (force = false): Promise<ReleaseHistorySnapshot> =>
      ipcRenderer.invoke(IpcChannel.App_RefreshReleaseHistory, force)
  },
  downloadUpdate: () => ipcRenderer.invoke(IpcChannel.App_DownloadUpdate),
  quitAndInstallUpdate: () => ipcRenderer.invoke(IpcChannel.App_QuitAndInstall),
  openDownloadedInstaller: () => ipcRenderer.invoke(IpcChannel.App_OpenDownloadedInstaller),
  getCacheSize: () => ipcRenderer.invoke(IpcChannel.App_GetCacheSize),
  clearCache: () => ipcRenderer.invoke(IpcChannel.App_ClearCache),
  logToMain: (source: LogSourceWithContext, level: LogLevel, message: string, data: any[]) =>
    ipcRenderer.invoke(IpcChannel.App_LogToMain, source, level, message, data),
  setFullScreen: (value: boolean): Promise<void> => ipcRenderer.invoke(IpcChannel.App_SetFullScreen, value),
  isFullScreen: (): Promise<boolean> => ipcRenderer.invoke(IpcChannel.App_IsFullScreen),
  getSystemFonts: (): Promise<string[]> => ipcRenderer.invoke(IpcChannel.App_GetSystemFonts),
  getIpCountry: (): Promise<string> => ipcRenderer.invoke(IpcChannel.App_GetIpCountry),
  mockCrashRenderProcess: () => ipcRenderer.invoke(IpcChannel.APP_CrashRenderProcess),
  mac: {
    isProcessTrusted: (): Promise<boolean> => ipcRenderer.invoke(IpcChannel.App_MacIsProcessTrusted),
    requestProcessTrust: (): Promise<boolean> => ipcRenderer.invoke(IpcChannel.App_MacRequestProcessTrust)
  },
  notification: {
    send: (notification: Notification) => ipcRenderer.invoke(IpcChannel.Notification_Send, notification)
  },
  system: {
    getDeviceType: () => ipcRenderer.invoke(IpcChannel.System_GetDeviceType),
    getHostname: () => ipcRenderer.invoke(IpcChannel.System_GetHostname),
    getCpuName: () => ipcRenderer.invoke(IpcChannel.System_GetCpuName),
    checkGitBash: (): Promise<boolean> => ipcRenderer.invoke(IpcChannel.System_CheckGitBash),
    getGitBashPath: (): Promise<string | null> => ipcRenderer.invoke(IpcChannel.System_GetGitBashPath),
    getGitBashPathInfo: (): Promise<GitBashPathInfo> => ipcRenderer.invoke(IpcChannel.System_GetGitBashPathInfo),
    setGitBashPath: (newPath: string | null): Promise<boolean> =>
      ipcRenderer.invoke(IpcChannel.System_SetGitBashPath, newPath)
  },
  devTools: {
    toggle: () => ipcRenderer.invoke(IpcChannel.System_ToggleDevTools)
  },
  zip: {
    compress: (text: string) => ipcRenderer.invoke(IpcChannel.Zip_Compress, text),
    decompress: (text: Buffer) => ipcRenderer.invoke(IpcChannel.Zip_Decompress, text)
  },
  backup: {
    beginDataOperation: (
      kind: 'restore' | 'reset'
    ): Promise<{ success: true; token: string } | { success: false; reason: 'busy' }> =>
      ipcRenderer.invoke(IpcChannel.Backup_BeginDataOperation, kind),
    endDataOperation: (token: string, committed = false): Promise<void> =>
      ipcRenderer.invoke(IpcChannel.Backup_EndDataOperation, token, committed),
    restore: (path: string) => ipcRenderer.invoke(IpcChannel.Backup_Restore, path),
    // Direct backup methods (copy IndexedDB/LocalStorage directories directly)
    backup: (fileName: string, destinationPath: string, skipBackupFile: boolean) =>
      ipcRenderer.invoke(IpcChannel.Backup_Backup, fileName, destinationPath, skipBackupFile),
    backupToWebdav: (webdavConfig: WebDavConfig) => ipcRenderer.invoke(IpcChannel.Backup_BackupToWebdav, webdavConfig),
    restoreFromWebdav: (webdavConfig: WebDavConfig) =>
      ipcRenderer.invoke(IpcChannel.Backup_RestoreFromWebdav, webdavConfig),
    listWebdavFiles: (webdavConfig: WebDavConfig) =>
      ipcRenderer.invoke(IpcChannel.Backup_ListWebdavFiles, webdavConfig),
    checkConnection: (webdavConfig: WebDavConfig) =>
      ipcRenderer.invoke(IpcChannel.Backup_CheckConnection, webdavConfig),
    createDirectory: (webdavConfig: WebDavConfig, path: string, options?: CreateDirectoryOptions) =>
      ipcRenderer.invoke(IpcChannel.Backup_CreateDirectory, webdavConfig, path, options),
    deleteWebdavFile: (fileName: string, webdavConfig: WebDavConfig) =>
      ipcRenderer.invoke(IpcChannel.Backup_DeleteWebdavFile, fileName, webdavConfig),
    backupToLocalDir: (fileName: string, localConfig: { localBackupDir?: string; skipBackupFile?: boolean }) =>
      ipcRenderer.invoke(IpcChannel.Backup_BackupToLocalDir, fileName, localConfig),
    restoreFromLocalBackup: (fileName: string, localBackupDir?: string) =>
      ipcRenderer.invoke(IpcChannel.Backup_RestoreFromLocalBackup, fileName, localBackupDir),
    listLocalBackupFiles: (localBackupDir?: string) =>
      ipcRenderer.invoke(IpcChannel.Backup_ListLocalBackupFiles, localBackupDir),
    deleteLocalBackupFile: (fileName: string, localBackupDir?: string) =>
      ipcRenderer.invoke(IpcChannel.Backup_DeleteLocalBackupFile, fileName, localBackupDir),
    checkWebdavConnection: (webdavConfig: WebDavConfig) =>
      ipcRenderer.invoke(IpcChannel.Backup_CheckConnection, webdavConfig),
    backupToS3: (s3Config: S3Config) => ipcRenderer.invoke(IpcChannel.Backup_BackupToS3, s3Config),
    restoreFromS3: (s3Config: S3Config) => ipcRenderer.invoke(IpcChannel.Backup_RestoreFromS3, s3Config),
    listS3Files: (s3Config: S3Config) => ipcRenderer.invoke(IpcChannel.Backup_ListS3Files, s3Config),
    deleteS3File: (fileName: string, s3Config: S3Config) =>
      ipcRenderer.invoke(IpcChannel.Backup_DeleteS3File, fileName, s3Config),
    checkS3Connection: (s3Config: S3Config) => ipcRenderer.invoke(IpcChannel.Backup_CheckS3Connection, s3Config),
    createLanTransferBackup: (data: string, destinationPath?: string): Promise<string> =>
      ipcRenderer.invoke(IpcChannel.Backup_CreateLanTransferBackup, data, destinationPath),
    deleteLanTransferBackup: (filePath: string): Promise<boolean> =>
      ipcRenderer.invoke(IpcChannel.Backup_DeleteLanTransferBackup, filePath)
  },
  file: {
    select: (options?: OpenDialogOptions): Promise<FileMetadata[] | null> =>
      ipcRenderer.invoke(IpcChannel.File_Select, options),
    upload: (file: FileMetadata) => ipcRenderer.invoke(IpcChannel.File_Upload, file),
    delete: (fileId: string) => ipcRenderer.invoke(IpcChannel.File_Delete, fileId),
    deleteDir: (dirPath: string) => ipcRenderer.invoke(IpcChannel.File_DeleteDir, dirPath),
    deleteExternalFile: (filePath: string) => ipcRenderer.invoke(IpcChannel.File_DeleteExternalFile, filePath),
    deleteExternalDir: (dirPath: string) => ipcRenderer.invoke(IpcChannel.File_DeleteExternalDir, dirPath),
    deleteAgentAttachmentDir: (workspace: string, sessionId: string, messageId?: string) =>
      ipcRenderer.invoke(IpcChannel.File_DeleteAgentAttachmentDir, workspace, sessionId, messageId),
    move: (path: string, newPath: string) => ipcRenderer.invoke(IpcChannel.File_Move, path, newPath),
    moveDir: (dirPath: string, newDirPath: string) => ipcRenderer.invoke(IpcChannel.File_MoveDir, dirPath, newDirPath),
    rename: (path: string, newName: string) => ipcRenderer.invoke(IpcChannel.File_Rename, path, newName),
    renameDir: (dirPath: string, newName: string) => ipcRenderer.invoke(IpcChannel.File_RenameDir, dirPath, newName),
    read: (fileId: string, detectEncoding?: boolean) =>
      ipcRenderer.invoke(IpcChannel.File_Read, fileId, detectEncoding),
    readStructured: (fileId: string): Promise<StructuredFileContent> =>
      ipcRenderer.invoke(IpcChannel.File_ReadStructured, fileId),
    readEmbeddedImages: (fileId: string, options?: EmbeddedFileImageOptions): Promise<EmbeddedFileImage[]> =>
      ipcRenderer.invoke(IpcChannel.File_ReadEmbeddedImages, fileId, options),
    readExternal: (filePath: string, detectEncoding?: boolean) =>
      ipcRenderer.invoke(IpcChannel.File_ReadExternal, filePath, detectEncoding),
    clear: (spanContext?: SpanContext) => ipcRenderer.invoke(IpcChannel.File_Clear, spanContext),
    get: (filePath: string): Promise<FileMetadata | null> => ipcRenderer.invoke(IpcChannel.File_Get, filePath),
    createTempFile: (fileName: string): Promise<string> => ipcRenderer.invoke(IpcChannel.File_CreateTempFile, fileName),
    mkdir: (dirPath: string) => ipcRenderer.invoke(IpcChannel.File_Mkdir, dirPath),
    write: (filePath: string, data: Uint8Array | string) => ipcRenderer.invoke(IpcChannel.File_Write, filePath, data),
    writeWithId: (id: string, content: string) => ipcRenderer.invoke(IpcChannel.File_WriteWithId, id, content),
    open: (options?: OpenDialogOptions) => ipcRenderer.invoke(IpcChannel.File_Open, options),
    openPath: (path: string) => ipcRenderer.invoke(IpcChannel.File_OpenPath, path),
    checkPaths: (paths: string[]): Promise<FilePathCheck[]> => ipcRenderer.invoke(IpcChannel.File_CheckPaths, paths),
    save: (path: string, content: string | NodeJS.ArrayBufferView, options?: any) =>
      ipcRenderer.invoke(IpcChannel.File_Save, path, content, options),
    saveDiagnosticPackage: (
      fileName: string,
      files: Array<{ path: string; content: string }>,
      options?: SaveDialogOptions
    ): Promise<string> => ipcRenderer.invoke(IpcChannel.File_SaveDiagnosticPackage, fileName, files, options),
    collectDiagnosticEvidence: (operationId: string) => ipcRenderer.invoke(IpcChannel.Diagnostic_Collect, operationId),
    selectFolder: (options?: OpenDialogOptions): Promise<string | null> =>
      ipcRenderer.invoke(IpcChannel.File_SelectFolder, options),
    saveImage: (name: string, data: string): Promise<boolean> =>
      ipcRenderer.invoke(IpcChannel.File_SaveImage, name, data),
    binaryImage: (fileId: string) => ipcRenderer.invoke(IpcChannel.File_BinaryImage, fileId),
    chatThumbnail: (id: string): Promise<string> => ipcRenderer.invoke(IpcChannel.File_ChatThumbnail, id),
    readModelImage: (fileId: string, protocol: ModelImageProtocol): Promise<ModelImage> =>
      ipcRenderer.invoke(IpcChannel.File_ReadModelImage, fileId, protocol),
    base64Image: (fileId: string): Promise<{ mime: string; base64: string; data: string }> =>
      ipcRenderer.invoke(IpcChannel.File_Base64Image, fileId),
    saveBase64Image: (data: string) => ipcRenderer.invoke(IpcChannel.File_SaveBase64Image, data),
    savePastedImage: (imageData: Uint8Array, extension?: string) =>
      ipcRenderer.invoke(IpcChannel.File_SavePastedImage, imageData, extension),
    download: (url: string, isUseContentType?: boolean) =>
      ipcRenderer.invoke(IpcChannel.File_Download, url, isUseContentType),
    copy: (fileId: string, destPath: string) => ipcRenderer.invoke(IpcChannel.File_Copy, fileId, destPath),
    captureReferenceInput: (entry: {
      sessionId: string
      messageId: string
      fileIds: string[]
      rawText: string
      turnId?: string
      memory?: { id: string; url: string }[]
    }): Promise<string | undefined> => ipcRenderer.invoke(IpcChannel.Reference_Capture, entry),
    sealReferenceInput: (key: string, content: string): Promise<string | undefined> =>
      ipcRenderer.invoke(IpcChannel.Reference_Seal, key, content),
    copyToAgentAttachment: (
      fileId: string,
      workspace: string,
      sessionId: string,
      messageId: string,
      fileName: string
    ) => ipcRenderer.invoke(IpcChannel.File_CopyToAgentAttachment, fileId, workspace, sessionId, messageId, fileName),
    base64File: (fileId: string) => ipcRenderer.invoke(IpcChannel.File_Base64File, fileId),
    pdfInfo: (fileId: string) => ipcRenderer.invoke(IpcChannel.File_GetPdfInfo, fileId),
    getPathForFile: (file: File) => webUtils.getPathForFile(file),
    openFileWithRelativePath: (file: FileMetadata) => ipcRenderer.invoke(IpcChannel.File_OpenWithRelativePath, file),
    isTextFile: (filePath: string): Promise<boolean> => ipcRenderer.invoke(IpcChannel.File_IsTextFile, filePath),
    isDirectory: (filePath: string): Promise<boolean> => ipcRenderer.invoke(IpcChannel.File_IsDirectory, filePath),
    getDirectoryStructure: (dirPath: string) => ipcRenderer.invoke(IpcChannel.File_GetDirectoryStructure, dirPath),
    listDirectory: (dirPath: string, options?: DirectoryListOptions) =>
      ipcRenderer.invoke(IpcChannel.File_ListDirectory, dirPath, options),
    checkFileName: (dirPath: string, fileName: string, isFile: boolean) =>
      ipcRenderer.invoke(IpcChannel.File_CheckFileName, dirPath, fileName, isFile),
    validateNotesDirectory: (dirPath: string) => ipcRenderer.invoke(IpcChannel.File_ValidateNotesDirectory, dirPath),
    startFileWatcher: (dirPath: string, config?: any) =>
      ipcRenderer.invoke(IpcChannel.File_StartWatcher, dirPath, config),
    stopFileWatcher: () => ipcRenderer.invoke(IpcChannel.File_StopWatcher),
    pauseFileWatcher: () => ipcRenderer.invoke(IpcChannel.File_PauseWatcher),
    resumeFileWatcher: () => ipcRenderer.invoke(IpcChannel.File_ResumeWatcher),
    batchUploadMarkdown: (filePaths: string[], targetPath: string) =>
      ipcRenderer.invoke(IpcChannel.File_BatchUploadMarkdown, filePaths, targetPath),
    onFileChange: (callback: (data: FileChangeEvent) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, data: any) => {
        if (data && typeof data === 'object') {
          callback(data)
        }
      }
      ipcRenderer.on('file-change', listener)
      return () => ipcRenderer.off('file-change', listener)
    },
    showInFolder: (path: string): Promise<void> => ipcRenderer.invoke(IpcChannel.File_ShowInFolder, path)
  },
  fs: {
    read: (pathOrUrl: string, encoding?: BufferEncoding) => ipcRenderer.invoke(IpcChannel.Fs_Read, pathOrUrl, encoding),
    readText: (pathOrUrl: string): Promise<string> => ipcRenderer.invoke(IpcChannel.Fs_ReadText, pathOrUrl)
  },
  pdf: {
    extractText: (data: Uint8Array | ArrayBuffer | string): Promise<string> =>
      ipcRenderer.invoke(IpcChannel.Pdf_ExtractText, data)
  },
  export: {
    toWord: (markdown: string, fileName: string) => ipcRenderer.invoke(IpcChannel.Export_Word, markdown, fileName)
  },
  obsidian: {
    getVaults: () => ipcRenderer.invoke(IpcChannel.Obsidian_GetVaults),
    getFolders: (vaultName: string) => ipcRenderer.invoke(IpcChannel.Obsidian_GetFiles, vaultName),
    getFiles: (vaultName: string) => ipcRenderer.invoke(IpcChannel.Obsidian_GetFiles, vaultName)
  },
  openPath: (path: string) => ipcRenderer.invoke(IpcChannel.Open_Path, path),
  shortcuts: {
    update: (shortcuts: Shortcut[]) => ipcRenderer.invoke(IpcChannel.Shortcuts_Update, shortcuts)
  },
  knowledgeBase: {
    create: (base: KnowledgeBaseParams, context?: SpanContext) =>
      tracedInvoke(IpcChannel.KnowledgeBase_Create, context, base),
    reset: (base: KnowledgeBaseParams) => ipcRenderer.invoke(IpcChannel.KnowledgeBase_Reset, base),
    delete: (id: string) => ipcRenderer.invoke(IpcChannel.KnowledgeBase_Delete, id),
    add: ({
      base,
      item,
      userId,
      forceReload = false
    }: {
      base: KnowledgeBaseParams
      item: KnowledgeItem
      userId?: string
      forceReload?: boolean
    }) => ipcRenderer.invoke(IpcChannel.KnowledgeBase_Add, { base, item, forceReload, userId }),
    remove: ({ uniqueId, uniqueIds, base }: { uniqueId: string; uniqueIds: string[]; base: KnowledgeBaseParams }) =>
      ipcRenderer.invoke(IpcChannel.KnowledgeBase_Remove, { uniqueId, uniqueIds, base }),
    search: ({ search, base }: { search: string; base: KnowledgeBaseParams }, context?: SpanContext) =>
      tracedInvoke(IpcChannel.KnowledgeBase_Search, context, { search, base }),
    rerank: (
      { search, base, results }: { search: string; base: KnowledgeBaseParams; results: KnowledgeSearchResult[] },
      context?: SpanContext
    ) => tracedInvoke(IpcChannel.KnowledgeBase_Rerank, context, { search, base, results })
  },
  memory: {
    getUserProfile: (): Promise<string> => ipcRenderer.invoke(IpcChannel.Memory_GetUserProfile),
    editUserProfile: (legacy = false): Promise<ProfileEdit> =>
      ipcRenderer.invoke(IpcChannel.Memory_GetUserProfile, legacy ? 'import' : 'edit'),
    setUserProfile: (content: string, ticket: string): Promise<ProfileEdit> =>
      ipcRenderer.invoke(IpcChannel.Memory_SetUserProfile, content, ticket),
    clearUserProfile: (ticket: string): Promise<ProfileEdit> =>
      ipcRenderer.invoke(IpcChannel.Memory_ClearUserProfile, ticket),
    add: (messages: string | AssistantMessage[], options?: AddMemoryOptions) =>
      ipcRenderer.invoke(IpcChannel.Memory_Add, messages, options),
    search: (query: string, options: MemorySearchOptions) =>
      ipcRenderer.invoke(IpcChannel.Memory_Search, query, options),
    list: (options?: MemoryListOptions) => ipcRenderer.invoke(IpcChannel.Memory_List, options),
    delete: (id: string) => ipcRenderer.invoke(IpcChannel.Memory_Delete, id),
    update: (id: string, memory: string, metadata?: Record<string, any>) =>
      ipcRenderer.invoke(IpcChannel.Memory_Update, id, memory, metadata),
    get: (id: string) => ipcRenderer.invoke(IpcChannel.Memory_Get, id),
    setConfig: (config: MemoryConfig) => ipcRenderer.invoke(IpcChannel.Memory_SetConfig, config),
    deleteUser: (userId: string) => ipcRenderer.invoke(IpcChannel.Memory_DeleteUser, userId),
    deleteAllMemoriesForUser: (userId: string) =>
      ipcRenderer.invoke(IpcChannel.Memory_DeleteAllMemoriesForUser, userId),
    getUsersList: () => ipcRenderer.invoke(IpcChannel.Memory_GetUsersList),
    migrateMemoryDb: () => ipcRenderer.invoke(IpcChannel.Memory_MigrateMemoryDb)
  },
  window: {
    setMinimumSize: (width: number, height: number) =>
      ipcRenderer.invoke(IpcChannel.Windows_SetMinimumSize, width, height),
    resetMinimumSize: () => ipcRenderer.invoke(IpcChannel.Windows_ResetMinimumSize),
    getSize: (): Promise<[number, number]> => ipcRenderer.invoke(IpcChannel.Windows_GetSize)
  },
  fileService: {
    upload: (provider: Provider, file: FileMetadata): Promise<FileUploadResponse> =>
      ipcRenderer.invoke(IpcChannel.FileService_Upload, provider, file),
    list: (provider: Provider): Promise<FileListResponse> => ipcRenderer.invoke(IpcChannel.FileService_List, provider),
    delete: (provider: Provider, fileId: string) => ipcRenderer.invoke(IpcChannel.FileService_Delete, provider, fileId),
    retrieve: (provider: Provider, fileId: string): Promise<FileUploadResponse> =>
      ipcRenderer.invoke(IpcChannel.FileService_Retrieve, provider, fileId)
  },
  selectionMenu: {
    action: (action: string) => ipcRenderer.invoke('selection-menu:action', action)
  },

  vertexAI: {
    getAuthHeaders: (params: { projectId: string; serviceAccount?: { privateKey: string; clientEmail: string } }) =>
      ipcRenderer.invoke(IpcChannel.VertexAI_GetAuthHeaders, params),
    getAccessToken: (params: { projectId: string; serviceAccount?: { privateKey: string; clientEmail: string } }) =>
      ipcRenderer.invoke(IpcChannel.VertexAI_GetAccessToken, params),
    clearAuthCache: (projectId: string, clientEmail?: string) =>
      ipcRenderer.invoke(IpcChannel.VertexAI_ClearAuthCache, projectId, clientEmail)
  },
  ovms: {
    isSupported: (): Promise<boolean> => ipcRenderer.invoke(IpcChannel.Ovms_IsSupported),
    addModel: (modelName: string, modelId: string, modelSource: string, task: string) =>
      ipcRenderer.invoke(IpcChannel.Ovms_AddModel, modelName, modelId, modelSource, task),
    stopAddModel: () => ipcRenderer.invoke(IpcChannel.Ovms_StopAddModel),
    getModels: () => ipcRenderer.invoke(IpcChannel.Ovms_GetModels),
    isRunning: () => ipcRenderer.invoke(IpcChannel.Ovms_IsRunning),
    getStatus: () => ipcRenderer.invoke(IpcChannel.Ovms_GetStatus),
    runOvms: () => ipcRenderer.invoke(IpcChannel.Ovms_RunOVMS),
    stopOvms: () => ipcRenderer.invoke(IpcChannel.Ovms_StopOVMS)
  },
  config: {
    set: (key: string, value: any, isNotify: boolean = false) =>
      ipcRenderer.invoke(IpcChannel.Config_Set, key, value, isNotify),
    get: (key: string) => ipcRenderer.invoke(IpcChannel.Config_Get, key)
  },
  modelCapacity: {
    get: (): Promise<ModelCapacityCatalog> => ipcRenderer.invoke(MODEL_CAPACITY_IPC)
  },
  modelPolicy: {
    recoveryStatus: (agentId: string, sessionId: string): Promise<ModelRecoveryIntent | undefined> =>
      ipcRenderer.invoke(IpcChannel.ModelAvailability_RecoveryStatus, agentId, sessionId),
    reconcileSessions: (): Promise<void> => ipcRenderer.invoke(IpcChannel.ModelAvailability_ReconcileSessions),
    get: (): Promise<ModelPolicySnapshot> => ipcRenderer.invoke(IpcChannel.ModelPolicy_Get),
    refresh: (): Promise<ModelPolicySnapshot> => ipcRenderer.invoke(IpcChannel.ModelPolicy_Refresh),
    availability: (provider: Provider): Promise<ModelAvailabilitySnapshot | undefined> =>
      ipcRenderer.invoke(IpcChannel.ModelAvailability_Refresh, provider)
  },
  providerPairing: {
    redeem: (code: string): Promise<PairingReply> => ipcRenderer.invoke(IpcChannel.ProviderPairing_Redeem, code),
    refresh: (): Promise<void> => ipcRenderer.invoke(IpcChannel.ProviderPairing_Refresh)
  },
  agentLifecycle: {
    previewImage: (sessionId: string, file: string): Promise<string | null> =>
      ipcRenderer.invoke(IpcChannel.Agent_PreviewImage, sessionId, file),
    changeAttachedFolders: (sessionId: string, change: FolderAttachmentChange): Promise<FolderAttachmentResult> =>
      ipcRenderer.invoke(IpcChannel.Agent_ChangeAttachedFolders, sessionId, change),
    copyHandoffAttachments: (
      sessionId: string,
      items: Array<{ path: string; name?: string }>
    ): Promise<{
      copied: Array<{ name: string; relativePath: string; workspacePath: string }>
      failed: Array<{ name: string; reason: string }>
    }> => ipcRenderer.invoke(IpcChannel.Agent_CopyHandoffAttachments, sessionId, items),
    bootstrapBuiltins: (requireReady = false): Promise<void> =>
      ipcRenderer.invoke(IpcChannel.Agent_BootstrapBuiltins, requireReady),
    probeMcp: (id: string): Promise<string[]> => ipcRenderer.invoke(IpcChannel.Agent_ProbeMcp, id),
    recoveredOutputs: (sessionId: string): Promise<string[]> =>
      ipcRenderer.invoke(IpcChannel.Agent_RecoveredOutputs, sessionId),
    onRecoveredUpdated: (callback: (sessionId: string) => void) => {
      const listener = (_: Electron.IpcRendererEvent, id: string) => callback(id)
      ipcRenderer.on(IpcChannel.Agent_RecoveredUpdated, listener)
      return () => ipcRenderer.removeListener(IpcChannel.Agent_RecoveredUpdated, listener)
    },
    fileChanges: (sessionId: string): Promise<AssistantFileChange[]> =>
      ipcRenderer.invoke(IpcChannel.Agent_FileChanges, sessionId),
    previewFileChange: (sessionId: string, changeId: string): Promise<AssistantFilePreview | undefined> =>
      ipcRenderer.invoke(IpcChannel.Agent_PreviewFileChange, sessionId, changeId),
    restoreFileChange: (sessionId: string, changeId: string): Promise<AssistantFileRestoreResult> =>
      ipcRenderer.invoke(IpcChannel.Agent_RestoreFileChange, sessionId, changeId)
  },
  miniWindow: {
    show: () => ipcRenderer.invoke(IpcChannel.MiniWindow_Show),
    hide: () => ipcRenderer.invoke(IpcChannel.MiniWindow_Hide),
    close: () => ipcRenderer.invoke(IpcChannel.MiniWindow_Close),
    toggle: () => ipcRenderer.invoke(IpcChannel.MiniWindow_Toggle),
    setPin: (isPinned: boolean) => ipcRenderer.invoke(IpcChannel.MiniWindow_SetPin, isPinned)
  },
  aes: {
    encrypt: (text: string, secretKey: string, iv: string) =>
      ipcRenderer.invoke(IpcChannel.Aes_Encrypt, text, secretKey, iv),
    decrypt: (encryptedData: string, iv: string, secretKey: string) =>
      ipcRenderer.invoke(IpcChannel.Aes_Decrypt, encryptedData, iv, secretKey)
  },
  mcp: {
    removeServer: (server: MCPServer) => ipcRenderer.invoke(IpcChannel.Mcp_RemoveServer, server),
    restartServer: (server: MCPServer) => ipcRenderer.invoke(IpcChannel.Mcp_RestartServer, server),
    stopServer: (server: MCPServer) => ipcRenderer.invoke(IpcChannel.Mcp_StopServer, server),
    listTools: (server: MCPServer, context?: SpanContext) => tracedInvoke(IpcChannel.Mcp_ListTools, context, server),
    callTool: (
      { server, name, args, callId }: { server: MCPServer; name: string; args: any; callId?: string },
      context?: SpanContext
    ) => tracedInvoke(IpcChannel.Mcp_CallTool, context, { server, name, args, callId }),
    listPrompts: (server: MCPServer) => ipcRenderer.invoke(IpcChannel.Mcp_ListPrompts, server),
    getPrompt: ({ server, name, args }: { server: MCPServer; name: string; args?: Record<string, any> }) =>
      ipcRenderer.invoke(IpcChannel.Mcp_GetPrompt, { server, name, args }),
    listResources: (server: MCPServer) => ipcRenderer.invoke(IpcChannel.Mcp_ListResources, server),
    getResource: ({ server, uri }: { server: MCPServer; uri: string }) =>
      ipcRenderer.invoke(IpcChannel.Mcp_GetResource, { server, uri }),
    getInstallInfo: () => ipcRenderer.invoke(IpcChannel.Mcp_GetInstallInfo),
    checkMcpConnectivity: (server: any) => ipcRenderer.invoke(IpcChannel.Mcp_CheckConnectivity, server),
    uploadDxt: async (file: File) => {
      const buffer = await file.arrayBuffer()
      return ipcRenderer.invoke(IpcChannel.Mcp_UploadDxt, buffer, file.name)
    },
    abortTool: (callId: string) => ipcRenderer.invoke(IpcChannel.Mcp_AbortTool, callId),
    resolveHubTool: (nameOrId: string): Promise<{ serverId: string; toolName: string } | null> =>
      ipcRenderer.invoke(IpcChannel.Mcp_ResolveHubTool, nameOrId),
    getServerVersion: (server: MCPServer): Promise<string | null> =>
      ipcRenderer.invoke(IpcChannel.Mcp_GetServerVersion, server),
    getServerLogs: (server: MCPServer): Promise<MCPServerLogEntry[]> =>
      ipcRenderer.invoke(IpcChannel.Mcp_GetServerLogs, server),
    onServerLog: (callback: (log: MCPServerLogEntry & { serverId?: string }) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, log: MCPServerLogEntry & { serverId?: string }) => {
        callback(log)
      }
      ipcRenderer.on(IpcChannel.Mcp_ServerLog, listener)
      return () => ipcRenderer.off(IpcChannel.Mcp_ServerLog, listener)
    }
  },
  python: {
    execute: (script: string, context?: Record<string, any>, timeout?: number) =>
      ipcRenderer.invoke(IpcChannel.Python_Execute, script, context, timeout)
  },
  shell: {
    openExternal: (url: string, options?: Electron.OpenExternalOptions) => {
      // Defense-in-depth: validate URL scheme before forwarding to shell.openExternal
      const ALLOWED_PROTOCOLS = ['http:', 'https:', 'mailto:']
      try {
        const parsed = new URL(url)
        if (!ALLOWED_PROTOCOLS.includes(parsed.protocol)) {
          return Promise.reject(new Error(`Blocked openExternal for untrusted URL scheme: ${parsed.protocol}`))
        }
      } catch {
        return Promise.reject(new Error('Blocked openExternal for invalid URL'))
      }
      return shell.openExternal(url, options)
    }
  },
  copilot: {
    getAuthMessage: (headers?: Record<string, string>) =>
      ipcRenderer.invoke(IpcChannel.Copilot_GetAuthMessage, headers),
    getCopilotToken: (device_code: string, headers?: Record<string, string>) =>
      ipcRenderer.invoke(IpcChannel.Copilot_GetCopilotToken, device_code, headers),
    saveCopilotToken: (access_token: string) => ipcRenderer.invoke(IpcChannel.Copilot_SaveCopilotToken, access_token),
    getToken: (headers?: Record<string, string>) => ipcRenderer.invoke(IpcChannel.Copilot_GetToken, headers),
    logout: () => ipcRenderer.invoke(IpcChannel.Copilot_Logout),
    getUser: (token: string) => ipcRenderer.invoke(IpcChannel.Copilot_GetUser, token)
  },
  cherryin: {
    saveToken: (accessToken: string, refreshToken?: string) =>
      ipcRenderer.invoke(IpcChannel.CherryIN_SaveToken, accessToken, refreshToken),
    hasToken: (): Promise<boolean> => ipcRenderer.invoke(IpcChannel.CherryIN_HasToken),
    getBalance: (apiHost: string) => ipcRenderer.invoke(IpcChannel.CherryIN_GetBalance, apiHost),
    logout: (apiHost: string) => ipcRenderer.invoke(IpcChannel.CherryIN_Logout, apiHost),
    startOAuthFlow: (oauthServer: string, apiHost?: string) =>
      ipcRenderer.invoke(IpcChannel.CherryIN_StartOAuthFlow, oauthServer, apiHost),
    exchangeToken: (code: string, state: string) => ipcRenderer.invoke(IpcChannel.CherryIN_ExchangeToken, code, state)
  },
  // Binary related APIs
  isBinaryExist: (name: string) => ipcRenderer.invoke(IpcChannel.App_IsBinaryExist, name),
  getBinaryPath: (name: string) => ipcRenderer.invoke(IpcChannel.App_GetBinaryPath, name),
  checkAssistantEnvironment: () => ipcRenderer.invoke(IpcChannel.App_CheckAssistantEnvironment),
  installUVBinary: () => ipcRenderer.invoke(IpcChannel.App_InstallUvBinary),
  installManagedPython: () => ipcRenderer.invoke(IpcChannel.App_InstallManagedPython),
  importManagedPython: (): Promise<boolean> => ipcRenderer.invoke(IpcChannel.App_ImportManagedPython),
  installBunBinary: () => ipcRenderer.invoke(IpcChannel.App_InstallBunBinary),
  installOvmsBinary: () => ipcRenderer.invoke(IpcChannel.App_InstallOvmsBinary),
  protocol: {
    onReceiveData: (callback: (data: { url: string; params: any }) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, data: { url: string; params: any }) => {
        callback(data)
      }
      ipcRenderer.on('protocol-data', listener)
      return () => {
        ipcRenderer.off('protocol-data', listener)
      }
    }
  },
  externalApps: {
    detectInstalled: (): Promise<ExternalAppInfo[]> => ipcRenderer.invoke(IpcChannel.ExternalApps_DetectInstalled)
  },
  nutstore: {
    getSSOUrl: () => ipcRenderer.invoke(IpcChannel.Nutstore_GetSsoUrl),
    decryptToken: (token: string) => ipcRenderer.invoke(IpcChannel.Nutstore_DecryptToken, token),
    getDirectoryContents: (token: string, path: string) =>
      ipcRenderer.invoke(IpcChannel.Nutstore_GetDirectoryContents, token, path)
  },
  searchService: {
    searchManagedGateway: (input: ManagedSearchRequest): Promise<ManagedSearchResponse> =>
      ipcRenderer.invoke(IpcChannel.SearchWindow_ManagedSearch, input),
    openSearchWindow: (uid: string, show?: boolean) => ipcRenderer.invoke(IpcChannel.SearchWindow_Open, uid, show),
    closeSearchWindow: (uid: string) => ipcRenderer.invoke(IpcChannel.SearchWindow_Close, uid),
    openUrlInSearchWindow: (uid: string, url: string) => ipcRenderer.invoke(IpcChannel.SearchWindow_OpenUrl, uid, url),
    fetchResource: (
      url: string
    ): Promise<{ body: string; contentType: string; finalUrl: string; ok: boolean; status: number }> =>
      ipcRenderer.invoke(IpcChannel.SearchWindow_FetchResource, url)
  },
  audio: {
    transcribe: (input: ManagedAudioTranscribeRequest): Promise<ManagedAudioTranscribeResponse> =>
      ipcRenderer.invoke(IpcChannel.Audio_Transcribe, input),
    cancelTranscribe: (requestId: string): Promise<boolean> =>
      ipcRenderer.invoke(IpcChannel.Audio_Transcribe_Cancel, requestId),
    polish: (input: ManagedAudioPolishRequest): Promise<ManagedAudioPolishResponse> =>
      ipcRenderer.invoke(IpcChannel.Audio_Polish, input),
    requestMicrophonePermission: (): Promise<MicrophonePermissionStatus> =>
      ipcRenderer.invoke(IpcChannel.Audio_RequestMicrophonePermission),
    startStream: (input: AudioStreamStartRequest): Promise<AudioStreamStartResponse> =>
      ipcRenderer.invoke(IpcChannel.Audio_Stream_Start, input),
    sendStreamChunk: (payload: AudioStreamChunkPayload & { accountRevision?: number }): void => {
      ipcRenderer.send(IpcChannel.Audio_Stream_Chunk, payload)
    },
    stopStream: (input: AudioStreamControlRequest & { accountRevision?: number }): Promise<boolean> =>
      ipcRenderer.invoke(IpcChannel.Audio_Stream_Stop, input),
    cancelStream: (input: AudioStreamControlRequest & { accountRevision?: number }): Promise<boolean> =>
      ipcRenderer.invoke(IpcChannel.Audio_Stream_Cancel, input),
    onStreamEvent: (callback: (event: AudioStreamClientEvent) => void): (() => void) => {
      const listener = (_event: Electron.IpcRendererEvent, payload: AudioStreamClientEvent) => {
        callback(payload)
      }
      ipcRenderer.on(IpcChannel.Audio_Stream_Event, listener)
      return () => {
        ipcRenderer.removeListener(IpcChannel.Audio_Stream_Event, listener)
      }
    }
  },
  webPage: {
    read: (url: string) => ipcRenderer.invoke(IpcChannel.WebPage_Read, url)
  },
  webview: {
    setOpenLinkExternal: (webviewId: number, isExternal: boolean) =>
      ipcRenderer.invoke(IpcChannel.Webview_SetOpenLinkExternal, webviewId, isExternal),
    setSpellCheckEnabled: (webviewId: number, isEnable: boolean) =>
      ipcRenderer.invoke(IpcChannel.Webview_SetSpellCheckEnabled, webviewId, isEnable),
    printToPDF: (webviewId: number) => ipcRenderer.invoke(IpcChannel.Webview_PrintToPDF, webviewId),
    saveAsHTML: (webviewId: number) => ipcRenderer.invoke(IpcChannel.Webview_SaveAsHTML, webviewId),
    onFindShortcut: (callback: (payload: WebviewKeyEvent) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, payload: WebviewKeyEvent) => {
        callback(payload)
      }
      ipcRenderer.on(IpcChannel.Webview_SearchHotkey, listener)
      return () => {
        ipcRenderer.off(IpcChannel.Webview_SearchHotkey, listener)
      }
    }
  },
  storeSync: {
    subscribe: () => ipcRenderer.invoke(IpcChannel.StoreSync_Subscribe),
    unsubscribe: () => ipcRenderer.invoke(IpcChannel.StoreSync_Unsubscribe),
    onUpdate: (action: any) => ipcRenderer.invoke(IpcChannel.StoreSync_OnUpdate, action)
  },
  selection: {
    hideToolbar: () => ipcRenderer.invoke(IpcChannel.Selection_ToolbarHide),
    writeToClipboard: (text: string) => ipcRenderer.invoke(IpcChannel.Selection_WriteToClipboard, text),
    determineToolbarSize: (width: number, height: number) =>
      ipcRenderer.invoke(IpcChannel.Selection_ToolbarDetermineSize, width, height),
    setEnabled: (enabled: boolean) => ipcRenderer.invoke(IpcChannel.Selection_SetEnabled, enabled),
    setTriggerMode: (triggerMode: string) => ipcRenderer.invoke(IpcChannel.Selection_SetTriggerMode, triggerMode),
    setFollowToolbar: (isFollowToolbar: boolean) =>
      ipcRenderer.invoke(IpcChannel.Selection_SetFollowToolbar, isFollowToolbar),
    setRemeberWinSize: (isRemeberWinSize: boolean) =>
      ipcRenderer.invoke(IpcChannel.Selection_SetRemeberWinSize, isRemeberWinSize),
    setFilterMode: (filterMode: string) => ipcRenderer.invoke(IpcChannel.Selection_SetFilterMode, filterMode),
    setFilterList: (filterList: string[]) => ipcRenderer.invoke(IpcChannel.Selection_SetFilterList, filterList),
    processAction: (actionItem: ActionItem, isFullScreen: boolean = false) =>
      ipcRenderer.invoke(IpcChannel.Selection_ProcessAction, actionItem, isFullScreen),
    closeActionWindow: () => ipcRenderer.invoke(IpcChannel.Selection_ActionWindowClose),
    minimizeActionWindow: () => ipcRenderer.invoke(IpcChannel.Selection_ActionWindowMinimize),
    pinActionWindow: (isPinned: boolean) => ipcRenderer.invoke(IpcChannel.Selection_ActionWindowPin, isPinned),
    // [Windows only] Electron bug workaround - can be removed once https://github.com/electron/electron/issues/48554 is fixed
    resizeActionWindow: (deltaX: number, deltaY: number, direction: string) =>
      ipcRenderer.invoke(IpcChannel.Selection_ActionWindowResize, deltaX, deltaY, direction),
    getLinuxEnvInfo: () => ipcRenderer.invoke(IpcChannel.Selection_GetLinuxEnvInfo)
  },
  agentTools: {
    respondToPermission: (payload: {
      requestId: string
      behavior: 'allow' | 'deny'
      updatedInput?: Record<string, unknown>
      message?: string
      updatedPermissions?: AgentPermissionUpdate[]
    }) => ipcRenderer.invoke(IpcChannel.AgentToolPermission_Response, payload)
  },
  agentSessionStream: {
    inputStatus: (sessionId: string): Promise<AgentRunInputStatus> =>
      ipcRenderer.invoke(IpcChannel.AgentSessionInput_Status, sessionId),
    submitInput: (input: AgentRunInput, ticket?: string): Promise<AgentInputReceipt> =>
      ipcRenderer.invoke(IpcChannel.AgentSessionInput_Submit, input, ticket),
    checkInput: (sessionId: string, id: string): Promise<AgentInputReceipt> =>
      ipcRenderer.invoke(IpcChannel.AgentSessionInput_Check, { sessionId, id }),
    subscribe: (sessionId: string) => ipcRenderer.invoke(IpcChannel.AgentSessionStream_Subscribe, { sessionId }),
    unsubscribe: (sessionId: string) => ipcRenderer.invoke(IpcChannel.AgentSessionStream_Unsubscribe, { sessionId }),
    abort: (sessionId: string) => ipcRenderer.invoke(IpcChannel.AgentSessionStream_Abort, { sessionId }),
    onChunk: (
      callback: (chunk: {
        sessionId: string
        agentId: string
        type: string
        persistence?: { userMessageId: string; assistantMessageId: string }
        chunk?: any
        error?: any
        userMessage?: {
          chatId: string
          userId: string
          userName: string
          text: string
          images?: Array<{ data: string; media_type: string }>
          imagePaths?: string[]
          filePaths?: string[]
          files?: Array<{ filename: string; media_type: string; size: number }>
        }
      }) => void
    ): (() => void) => {
      const listener = (
        _event: Electron.IpcRendererEvent,
        chunk: {
          sessionId: string
          agentId: string
          type: string
          chunk?: any
          error?: any
          userMessage?: {
            chatId: string
            userId: string
            userName: string
            text: string
            images?: Array<{ data: string; media_type: string }>
            imagePaths?: string[]
            filePaths?: string[]
            files?: Array<{ filename: string; media_type: string; size: number }>
          }
        }
      ) => {
        callback(chunk)
      }
      ipcRenderer.on(IpcChannel.AgentSessionStream_Chunk, listener)
      return () => ipcRenderer.off(IpcChannel.AgentSessionStream_Chunk, listener)
    },
    onSessionChanged: (
      callback: (data: {
        agentId: string
        sessionId: string
        headless?: boolean
        reason?: 'created' | 'completed'
      }) => void
    ): (() => void) => {
      const listener = (
        _event: Electron.IpcRendererEvent,
        data: {
          agentId: string
          sessionId: string
          headless?: boolean
          reason?: 'created' | 'completed'
        }
      ) => {
        callback(data)
      }
      ipcRenderer.on(IpcChannel.AgentSession_Changed, listener)
      return () => ipcRenderer.off(IpcChannel.AgentSession_Changed, listener)
    }
  },
  wechat: {
    onQrLogin: (
      callback: (data: { channelId: string; agentId: string; url: string; status: string; userId?: string }) => void
    ): (() => void) => {
      const listener = (
        _event: Electron.IpcRendererEvent,
        data: { channelId: string; agentId: string; url: string; status: string; userId?: string }
      ) => {
        callback(data)
      }
      ipcRenderer.on(IpcChannel.WeChat_QrLogin, listener)
      return () => ipcRenderer.off(IpcChannel.WeChat_QrLogin, listener)
    },
    hasCredentials: (channelId: string): Promise<{ exists: boolean; userId?: string }> =>
      ipcRenderer.invoke(IpcChannel.WeChat_HasCredentials, channelId),
    reconnect: (channelId: string): Promise<{ success: boolean; error?: string }> =>
      ipcRenderer.invoke(IpcChannel.WeChat_Reconnect, channelId)
  },
  feishu: {
    onQrLogin: (
      callback: (data: {
        channelId: string
        agentId: string
        url: string
        status: string
        appId?: string
        appSecret?: string
      }) => void
    ): (() => void) => {
      const listener = (
        _event: Electron.IpcRendererEvent,
        data: { channelId: string; agentId: string; url: string; status: string; appId?: string; appSecret?: string }
      ) => {
        callback(data)
      }
      ipcRenderer.on(IpcChannel.Feishu_QrLogin, listener)
      return () => ipcRenderer.off(IpcChannel.Feishu_QrLogin, listener)
    }
  },
  channel: {
    onLog: (
      callback: (log: { timestamp: number; level: string; message: string; channelId: string }) => void
    ): (() => void) => {
      const listener = (
        _event: Electron.IpcRendererEvent,
        log: { timestamp: number; level: string; message: string; channelId: string }
      ) => {
        callback(log)
      }
      ipcRenderer.on(IpcChannel.Channel_Log, listener)
      return () => ipcRenderer.off(IpcChannel.Channel_Log, listener)
    },
    onStatusChange: (
      callback: (status: { channelId: string; connected: boolean; error?: string }) => void
    ): (() => void) => {
      const listener = (
        _event: Electron.IpcRendererEvent,
        status: { channelId: string; connected: boolean; error?: string }
      ) => {
        callback(status)
      }
      ipcRenderer.on(IpcChannel.Channel_StatusChange, listener)
      return () => ipcRenderer.off(IpcChannel.Channel_StatusChange, listener)
    },
    getLogs: (
      channelId: string
    ): Promise<Array<{ timestamp: number; level: string; message: string; channelId: string }>> =>
      ipcRenderer.invoke(IpcChannel.Channel_GetLogs, channelId),
    getStatuses: (): Promise<Array<{ channelId: string; connected: boolean; error?: string }>> =>
      ipcRenderer.invoke(IpcChannel.Channel_GetStatuses)
  },
  quoteToMainWindow: (text: string) => ipcRenderer.invoke(IpcChannel.App_QuoteToMain, text),
  setDisableHardwareAcceleration: (isDisable: boolean) =>
    ipcRenderer.invoke(IpcChannel.App_SetDisableHardwareAcceleration, isDisable),
  setUseSystemTitleBar: (isActive: boolean) => ipcRenderer.invoke(IpcChannel.App_SetUseSystemTitleBar, isActive),
  trace: {
    saveData: (topicId: string) => ipcRenderer.invoke(IpcChannel.TRACE_SAVE_DATA, topicId),
    getData: (topicId: string, traceId: string, modelName?: string) =>
      ipcRenderer.invoke(IpcChannel.TRACE_GET_DATA, topicId, traceId, modelName),
    saveEntity: (entity: SpanEntity) => ipcRenderer.invoke(IpcChannel.TRACE_SAVE_ENTITY, entity),
    getEntity: (spanId: string) => ipcRenderer.invoke(IpcChannel.TRACE_GET_ENTITY, spanId),
    bindTopic: (topicId: string, traceId: string) => ipcRenderer.invoke(IpcChannel.TRACE_BIND_TOPIC, topicId, traceId),
    tokenUsage: (spanId: string, usage: TokenUsage) => ipcRenderer.invoke(IpcChannel.TRACE_TOKEN_USAGE, spanId, usage),
    cleanHistory: (topicId: string, traceId: string, modelName?: string) =>
      ipcRenderer.invoke(IpcChannel.TRACE_CLEAN_HISTORY, topicId, traceId, modelName),
    cleanTopic: (topicId: string, traceId?: string) =>
      ipcRenderer.invoke(IpcChannel.TRACE_CLEAN_TOPIC, topicId, traceId),
    openWindow: (topicId: string, traceId: string, autoOpen?: boolean, modelName?: string) =>
      ipcRenderer.invoke(IpcChannel.TRACE_OPEN_WINDOW, topicId, traceId, autoOpen, modelName),
    setTraceWindowTitle: (title: string) => ipcRenderer.invoke(IpcChannel.TRACE_SET_TITLE, title),
    addEndMessage: (spanId: string, modelName: string, context: string) =>
      ipcRenderer.invoke(IpcChannel.TRACE_ADD_END_MESSAGE, spanId, modelName, context),
    cleanLocalData: () => ipcRenderer.invoke(IpcChannel.TRACE_CLEAN_LOCAL_DATA),
    addStreamMessage: (spanId: string, modelName: string, context: string, message: any) =>
      ipcRenderer.invoke(IpcChannel.TRACE_ADD_STREAM_MESSAGE, spanId, modelName, context, message)
  },
  anthropic_oauth: {
    startOAuthFlow: () => ipcRenderer.invoke(IpcChannel.Anthropic_StartOAuthFlow),
    completeOAuthWithCode: (code: string) => ipcRenderer.invoke(IpcChannel.Anthropic_CompleteOAuthWithCode, code),
    cancelOAuthFlow: () => ipcRenderer.invoke(IpcChannel.Anthropic_CancelOAuthFlow),
    getAccessToken: () => ipcRenderer.invoke(IpcChannel.Anthropic_GetAccessToken),
    hasCredentials: () => ipcRenderer.invoke(IpcChannel.Anthropic_HasCredentials),
    clearCredentials: () => ipcRenderer.invoke(IpcChannel.Anthropic_ClearCredentials)
  },
  codeTools: {
    run: (
      cliTool: string,
      model: string,
      directory: string,
      env: Record<string, string>,
      options?: { autoUpdateToLatest?: boolean; terminal?: string }
    ): Promise<CodeToolsRunResult> =>
      ipcRenderer.invoke(IpcChannel.CodeTools_Run, cliTool, model, directory, env, options),
    getAvailableTerminals: (): Promise<TerminalConfig[]> =>
      ipcRenderer.invoke(IpcChannel.CodeTools_GetAvailableTerminals),
    setCustomTerminalPath: (terminalId: string, path: string): Promise<void> =>
      ipcRenderer.invoke(IpcChannel.CodeTools_SetCustomTerminalPath, terminalId, path),
    getCustomTerminalPath: (terminalId: string): Promise<string | undefined> =>
      ipcRenderer.invoke(IpcChannel.CodeTools_GetCustomTerminalPath, terminalId),
    removeCustomTerminalPath: (terminalId: string): Promise<void> =>
      ipcRenderer.invoke(IpcChannel.CodeTools_RemoveCustomTerminalPath, terminalId)
  },
  ocr: {
    cancel: (operationId: string, taskId?: string): Promise<void> =>
      ipcRenderer.invoke(IpcChannel.OCR_Cancel, operationId, taskId),
    capabilities: (langs?: string[]): Promise<{ providers: string[]; languages: string[] }> =>
      ipcRenderer.invoke(IpcChannel.OCR_Capabilities, langs),
    ocr: (file: SupportedOcrFile, provider: OcrProvider, task?: OcrTask): Promise<OcrResult> =>
      ipcRenderer.invoke(IpcChannel.OCR_ocr, file, provider, task),
    listProviders: (): Promise<string[]> => ipcRenderer.invoke(IpcChannel.OCR_ListProviders)
  },
  cherryai: {
    generateSignature: (params: { method: string; path: string; query: string; body: Record<string, any> }) =>
      ipcRenderer.invoke(IpcChannel.Cherryai_GetSignature, params)
  },
  windowControls: {
    minimize: (): Promise<void> => ipcRenderer.invoke(IpcChannel.Windows_Minimize),
    maximize: (): Promise<void> => ipcRenderer.invoke(IpcChannel.Windows_Maximize),
    unmaximize: (): Promise<void> => ipcRenderer.invoke(IpcChannel.Windows_Unmaximize),
    close: (): Promise<void> => ipcRenderer.invoke(IpcChannel.Windows_Close),
    isMaximized: (): Promise<boolean> => ipcRenderer.invoke(IpcChannel.Windows_IsMaximized),
    onMaximizedChange: (callback: (isMaximized: boolean) => void): (() => void) => {
      const channel = IpcChannel.Windows_MaximizedChanged
      const listener = (_: Electron.IpcRendererEvent, isMaximized: boolean) => callback(isMaximized)
      ipcRenderer.on(channel, listener)
      return () => {
        ipcRenderer.removeListener(channel, listener)
      }
    }
  },
  apiServer: {
    getStatus: (): Promise<GetApiServerStatusResult> => ipcRenderer.invoke(IpcChannel.ApiServer_GetStatus),
    start: (): Promise<StartApiServerStatusResult> => ipcRenderer.invoke(IpcChannel.ApiServer_Start),
    restart: (): Promise<RestartApiServerStatusResult> => ipcRenderer.invoke(IpcChannel.ApiServer_Restart),
    stop: (): Promise<StopApiServerStatusResult> => ipcRenderer.invoke(IpcChannel.ApiServer_Stop),
    onReady: (callback: () => void): (() => void) => {
      const listener = () => {
        callback()
      }
      ipcRenderer.on(IpcChannel.ApiServer_Ready, listener)
      return () => {
        ipcRenderer.removeListener(IpcChannel.ApiServer_Ready, listener)
      }
    }
  },
  update: {
    onAvailable: (
      callback: (payload: {
        version: string
        releaseDate?: string
        releaseNotes?: string
        currentVersion: string
        source: 'auto' | 'manual'
        status?: 'idle' | 'checking' | 'available' | 'downloading' | 'downloaded' | 'up-to-date' | 'error'
      }) => void
    ): (() => void) => {
      const channel = IpcChannel.UpdateAvailable
      const listener = (
        _: Electron.IpcRendererEvent,
        payload: {
          version: string
          releaseDate?: string
          releaseNotes?: string
          currentVersion: string
          source: 'auto' | 'manual'
          status?: 'idle' | 'checking' | 'available' | 'downloading' | 'downloaded' | 'up-to-date' | 'error'
        }
      ) => callback(payload)
      ipcRenderer.on(channel, listener)
      return () => ipcRenderer.removeListener(channel, listener)
    },
    onNotAvailable: (
      callback: (payload: { currentVersion: string; source: 'auto' | 'manual'; latestVersion?: string }) => void
    ): (() => void) => {
      const channel = IpcChannel.UpdateNotAvailable
      const listener = (
        _: Electron.IpcRendererEvent,
        payload: { currentVersion: string; source: 'auto' | 'manual'; latestVersion?: string }
      ) => callback(payload)
      ipcRenderer.on(channel, listener)
      return () => ipcRenderer.removeListener(channel, listener)
    },
    onError: (
      callback: (payload: { currentVersion: string; source: 'auto' | 'manual'; message: string }) => void
    ): (() => void) => {
      const channel = IpcChannel.UpdateError
      const listener = (
        _: Electron.IpcRendererEvent,
        payload: { currentVersion: string; source: 'auto' | 'manual'; message: string }
      ) => callback(payload)
      ipcRenderer.on(channel, listener)
      return () => ipcRenderer.removeListener(channel, listener)
    },
    onDownloadProgress: (
      callback: (payload: { percent: number; transferred: number; total: number; bytesPerSecond: number }) => void
    ): (() => void) => {
      const channel = IpcChannel.DownloadProgress
      const listener = (
        _: Electron.IpcRendererEvent,
        payload: { percent: number; transferred: number; total: number; bytesPerSecond: number }
      ) => callback(payload)
      ipcRenderer.on(channel, listener)
      return () => ipcRenderer.removeListener(channel, listener)
    },
    onDownloaded: (
      callback: (payload: {
        version: string
        releaseDate?: string
        releaseNotes?: string
        currentVersion: string
        source: 'auto' | 'manual'
        status?: 'idle' | 'checking' | 'available' | 'downloading' | 'downloaded' | 'up-to-date' | 'error'
      }) => void
    ): (() => void) => {
      const channel = IpcChannel.UpdateDownloaded
      const listener = (
        _: Electron.IpcRendererEvent,
        payload: {
          version: string
          releaseDate?: string
          releaseNotes?: string
          currentVersion: string
          source: 'auto' | 'manual'
          status?: 'idle' | 'checking' | 'available' | 'downloading' | 'downloaded' | 'up-to-date' | 'error'
        }
      ) => callback(payload)
      ipcRenderer.on(channel, listener)
      return () => ipcRenderer.removeListener(channel, listener)
    }
  },
  skill: {
    list: (): Promise<SkillResult<InstalledSkill[]>> => ipcRenderer.invoke(IpcChannel.Skill_List),
    inspect: (skillId: string): Promise<SkillResult<SkillCompatibilityReport>> =>
      ipcRenderer.invoke(IpcChannel.Skill_Inspect, skillId),
    install: (options: SkillInstallOptions): Promise<SkillResult<InstalledSkill>> =>
      ipcRenderer.invoke(IpcChannel.Skill_Install, options),
    uninstall: (skillId: string): Promise<SkillResult<void>> => ipcRenderer.invoke(IpcChannel.Skill_Uninstall, skillId),
    toggle: (options: SkillToggleOptions): Promise<SkillResult<InstalledSkill | null>> =>
      ipcRenderer.invoke(IpcChannel.Skill_Toggle, options),
    installFromZip: (options: SkillInstallFromZipOptions): Promise<SkillResult<InstalledSkill>> =>
      ipcRenderer.invoke(IpcChannel.Skill_InstallFromZip, options),
    installFromDirectory: (options: SkillInstallFromDirectoryOptions): Promise<SkillResult<InstalledSkill>> =>
      ipcRenderer.invoke(IpcChannel.Skill_InstallFromDirectory, options),
    readSkillFile: (skillId: string, filename: string): Promise<SkillResult<string | null>> =>
      ipcRenderer.invoke(IpcChannel.Skill_ReadFile, skillId, filename),
    listFiles: (skillId: string): Promise<SkillResult<SkillFileNode[]>> =>
      ipcRenderer.invoke(IpcChannel.Skill_ListFiles, skillId),
    listLocal: (workdir: string): Promise<SkillResult<LocalSkill[]>> =>
      ipcRenderer.invoke(IpcChannel.Skill_ListLocal, workdir)
  },
  localTransfer: {
    getState: (): Promise<LocalTransferState> => ipcRenderer.invoke(IpcChannel.LocalTransfer_ListServices),
    startScan: (): Promise<LocalTransferState> => ipcRenderer.invoke(IpcChannel.LocalTransfer_StartScan),
    stopScan: (): Promise<LocalTransferState> => ipcRenderer.invoke(IpcChannel.LocalTransfer_StopScan),
    connect: (payload: LocalTransferConnectPayload): Promise<LanHandshakeAckMessage> =>
      ipcRenderer.invoke(IpcChannel.LocalTransfer_Connect, payload),
    disconnect: (): Promise<void> => ipcRenderer.invoke(IpcChannel.LocalTransfer_Disconnect),
    onServicesUpdated: (callback: (state: LocalTransferState) => void): (() => void) => {
      const channel = IpcChannel.LocalTransfer_ServicesUpdated
      const listener = (_: Electron.IpcRendererEvent, state: LocalTransferState) => callback(state)
      ipcRenderer.on(channel, listener)
      return () => {
        ipcRenderer.removeListener(channel, listener)
      }
    },
    onClientEvent: (callback: (event: LanClientEvent) => void): (() => void) => {
      const channel = IpcChannel.LocalTransfer_ClientEvent
      const listener = (_: Electron.IpcRendererEvent, event: LanClientEvent) => callback(event)
      ipcRenderer.on(channel, listener)
      return () => {
        ipcRenderer.removeListener(channel, listener)
      }
    },
    sendFile: (filePath: string): Promise<LanFileCompleteMessage> =>
      ipcRenderer.invoke(IpcChannel.LocalTransfer_SendFile, { filePath }),
    cancelTransfer: (): Promise<void> => ipcRenderer.invoke(IpcChannel.LocalTransfer_CancelTransfer)
  },
  openclaw: {
    checkInstalled: (): Promise<{ installed: boolean; path: string | null; needsMigration: boolean }> =>
      ipcRenderer.invoke(IpcChannel.OpenClaw_CheckInstalled),
    install: (): Promise<OperationResult> => ipcRenderer.invoke(IpcChannel.OpenClaw_Install),
    uninstall: (): Promise<OperationResult> => ipcRenderer.invoke(IpcChannel.OpenClaw_Uninstall),
    startGateway: (port?: number): Promise<OperationResult> =>
      ipcRenderer.invoke(IpcChannel.OpenClaw_StartGateway, port),
    stopGateway: (): Promise<OperationResult> => ipcRenderer.invoke(IpcChannel.OpenClaw_StopGateway),
    getStatus: (): Promise<{ status: OpenClawGatewayStatus; port: number }> =>
      ipcRenderer.invoke(IpcChannel.OpenClaw_GetStatus),
    checkHealth: (): Promise<OpenClawHealthInfo> => ipcRenderer.invoke(IpcChannel.OpenClaw_CheckHealth),
    getDashboardUrl: (): Promise<string> => ipcRenderer.invoke(IpcChannel.OpenClaw_GetDashboardUrl),
    syncConfig: (provider: Provider, primaryModel: Model): Promise<OperationResult> =>
      ipcRenderer.invoke(IpcChannel.OpenClaw_SyncConfig, provider, primaryModel),
    getChannels: (): Promise<OpenClawChannelInfo[]> => ipcRenderer.invoke(IpcChannel.OpenClaw_GetChannels),
    checkUpdate: (): Promise<{
      hasUpdate: boolean
      currentVersion: string | null
      latestVersion: string | null
      message?: string
    }> => ipcRenderer.invoke(IpcChannel.OpenClaw_CheckUpdate),
    performUpdate: (): Promise<OperationResult> => ipcRenderer.invoke(IpcChannel.OpenClaw_PerformUpdate)
  },
  analytics: {
    trackTokenUsage: (data: TokenUsageData) => ipcRenderer.invoke(IpcChannel.Analytics_TrackTokenUsage, data)
  }
}

// Use `contextBridge` APIs to expose Electron APIs to
// renderer only if context isolation is enabled, otherwise
// just add to the DOM global.
if (process.contextIsolated) {
  try {
    contextBridge.exposeInMainWorld('electron', electronAPI)
    contextBridge.exposeInMainWorld('api', api)
  } catch (error) {
    console.error('[Preload]Failed to expose APIs:', error as Error)
  }
} else {
  window.electron = electronAPI
  window.api = api
}

export type WindowApiType = typeof api
