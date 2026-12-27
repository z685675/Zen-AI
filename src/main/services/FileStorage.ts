import { randomUUID as newCopyId } from 'node:crypto'
import { crc32, inflateRawSync } from 'node:zlib'

import * as XLSX from '@e965/xlsx'
import { loggerService } from '@logger'
import { readAssistantOffice } from '@main/mcpServers/assistantDocumentOffice'
import { createStructuredOfficeReaders, type OfficeZip } from '@main/mcpServers/assistantDocumentOfficeParsers'
import { readAssistantPdf } from '@main/mcpServers/assistantDocumentPdf'
import { createOfficePackageXml } from '@main/mcpServers/officePackageXml'
import { readOfficeXml, readOfficeZipDirectory } from '@main/mcpServers/officeZipDirectory'
import { recordVisionAttachment } from '@main/services/vision/visionOcrFiles'
import { buildDiagnosticArchive } from '@main/utils/diagnosticArchive'
import {
  checkName,
  getFilesDir,
  getFileType as getFileTypeByExt,
  getName,
  getNotesDir,
  getTempDir,
  isPathInside,
  readTextFileWithAutoEncoding,
  scanDir
} from '@main/utils/file'
import { t } from '@main/utils/locales'
import { getRipgrepBinaryPath } from '@main/utils/ripgrep'
import { SpreadsheetExtractionLimitError, spreadsheetSections } from '@main/utils/spreadsheetSections'
import { AGENT_MEDIA_MAX_BYTES, isMediaExtension, isSpatialModelExtension } from '@shared/agents/attachmentMedia'
import { documentExts, imageExts, KB, MB } from '@shared/config/constant'
import type { FilePathCheck } from '@shared/filePathStatus'
import type { ModelImageProtocol } from '@shared/modelImage'
import { parseDataUrl } from '@shared/utils'
import type {
  EmbeddedFileImage,
  EmbeddedFileImageOptions,
  FileMetadata,
  FileType,
  NotesTreeNode,
  StructuredFileContent,
  StructuredFileSection
} from '@types'
import { FILE_TYPE } from '@types'
import AdmZip from 'adm-zip'
import chardet from 'chardet'
import type { FSWatcher } from 'chokidar'
import chokidar from 'chokidar'
import * as crypto from 'crypto'
import type { OpenDialogOptions, OpenDialogReturnValue, SaveDialogOptions, SaveDialogReturnValue } from 'electron'
import { dialog, net, shell } from 'electron'
import * as fs from 'fs'
import { writeFileSync } from 'fs'
import { open, readFile, stat as statFile } from 'fs/promises'
import { isBinaryFile } from 'isbinaryfile'
import officeParser from 'officeparser'
import * as path from 'path'
import { PDFDocument } from 'pdf-lib'
import { PDFParse } from 'pdf-parse'
import { v4 as uuidv4 } from 'uuid'
import WordExtractor from 'word-extractor'

import { captureAccount, type ScopeLease } from './accountScope'
import { registerReferenceCopy } from './agents/referenceGrants'
import { modelImagePayload, prepareModelImage } from './vision/modelImage'

const logger = loggerService.withContext('FileStorage')
const { DOMParser } = require(require.resolve('@xmldom/xmldom', { paths: [require.resolve('officeparser')] }))
const structuredOfficeReaders = createStructuredOfficeReaders(path, createOfficePackageXml(path, DOMParser))

type DiagnosticPackageFile = {
  path: string
  content: string
}

const SAVE_DIALOG_CANCELED = 'SAVE_DIALOG_CANCELED'
const STRUCTURED_FILE_PARSER_VERSION = 4
const MAX_STRUCTURED_DOCUMENT_BYTES = 64 * MB
const AGENT_ATTACHMENT_ID_PATTERN = /^[a-zA-Z0-9_-]{1,160}$/

// Inspect every pixel and channel. Any variation or decoder failure preserves
// the scan. Decode sequentially to bound peak memory.
async function allPdfPagesUniform(pages: Uint8Array[]): Promise<boolean> {
  try {
    const { default: sharp } = await import('sharp')
    for (const page of pages) {
      const { channels } = await sharp(page).stats()
      if (channels.some(({ min, max }) => min !== max)) return false
    }
    return true
  } catch {
    return false
  }
}

const resolveAgentAttachmentDirectory = (workspace: string, sessionId: string, messageId?: string): string => {
  if (typeof workspace !== 'string' || !workspace.trim()) {
    throw new Error('智能助手工作区路径无效')
  }
  if (
    !AGENT_ATTACHMENT_ID_PATTERN.test(sessionId) ||
    (messageId !== undefined && !AGENT_ATTACHMENT_ID_PATTERN.test(messageId))
  ) {
    throw new Error('智能助手附件标识无效')
  }

  const workspaceRoot = path.resolve(workspace)
  const attachmentRoot = path.resolve(workspaceRoot, '.zen-ai', 'ui-attachments')
  const target = path.resolve(attachmentRoot, sessionId, ...(messageId ? [messageId] : []))
  if (!isPathInside(attachmentRoot, workspaceRoot) || !isPathInside(target, attachmentRoot)) {
    throw new Error('智能助手附件路径无效')
  }
  return target
}

const validateAgentAttachmentFileName = (fileName: string): string => {
  if (
    typeof fileName !== 'string' ||
    !fileName.trim() ||
    fileName !== path.basename(fileName) ||
    /[\\/]/.test(fileName) ||
    fileName === '.' ||
    fileName === '..' ||
    fileName.length > 240
  ) {
    throw new Error('智能助手附件文件名无效')
  }
  return fileName
}

const ensureAgentAttachmentDirectory = async (
  workspace: string,
  sessionId: string,
  messageId: string
): Promise<string> => {
  const workspaceRoot = path.resolve(workspace)
  const directory = resolveAgentAttachmentDirectory(workspace, sessionId, messageId)
  const relativeParts = path.relative(workspaceRoot, directory).split(path.sep).filter(Boolean)
  let current = workspaceRoot

  for (const part of relativeParts) {
    current = path.join(current, part)
    if (fs.existsSync(current)) {
      const lstatSync = (fs as typeof fs & { lstatSync?: typeof fs.lstatSync }).lstatSync
      const stats = lstatSync ? lstatSync(current) : fs.statSync(current)
      if (stats.isSymbolicLink() || !stats.isDirectory()) {
        throw new Error('智能助手附件目录包含不安全的路径节点')
      }
    } else {
      await fs.promises.mkdir(current)
    }
  }

  return directory
}

const getMimeTypeForExtension = (extension: string): string => {
  const normalized = extension.toLowerCase()
  const mimeTypes: Record<string, string> = {
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png',
    '.gif': 'image/gif',
    '.bmp': 'image/bmp',
    '.webp': 'image/webp',
    '.svg': 'image/svg+xml',
    '.pdf': 'application/pdf',
    '.doc': 'application/msword',
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.docm': 'application/vnd.ms-word.document.macroEnabled.12',
    '.ppt': 'application/vnd.ms-powerpoint',
    '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    '.pptm': 'application/vnd.ms-powerpoint.presentation.macroEnabled.12',
    '.xls': 'application/vnd.ms-excel',
    '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    '.xlsm': 'application/vnd.ms-excel.sheet.macroEnabled.12'
  }
  return mimeTypes[normalized] ?? 'application/octet-stream'
}

const decodeXmlText = (value: string): string =>
  value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(Number.parseInt(code, 16)))

const extractXmlTagText = (xml: string, tag: string): string[] =>
  Array.from(xml.matchAll(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, 'g'))).map((match) =>
    decodeXmlText(match[1].replace(/<[^>]+>/g, '')).trim()
  )

const getZipEntryText = (zip: OfficeZip, entryName: string): string =>
  zip.getEntry(entryName)?.getData().toString('utf8') ?? ''

const MAX_ZIP_ENTRIES = 10_000
const MAX_ZIP_ENTRY_SIZE = 64 * MB
const MAX_ZIP_TOTAL_SIZE = 256 * MB
const MAX_ZIP_COMPRESSION_RATIO = 200

/**
 * Opens an Office ZIP container after checking its central directory. This
 * prevents malformed files and zip bombs from expanding unbounded data while
 * extracting XML or embedded media.
 */
const openSafeZip = (filePath: string): AdmZip => {
  const zip = new AdmZip(filePath)
  const entries = zip.getEntries()
  if (entries.length > MAX_ZIP_ENTRIES) {
    throw new Error(`文件包含过多压缩条目（最多支持 ${MAX_ZIP_ENTRIES} 个）`)
  }

  let totalSize = 0
  for (const entry of entries) {
    const header = (entry as unknown as { header?: { size?: number; compressedSize?: number } }).header
    const size = Math.max(0, Number(header?.size ?? 0))
    const compressedSize = Math.max(0, Number(header?.compressedSize ?? 0))
    if (size > MAX_ZIP_ENTRY_SIZE || totalSize + size > MAX_ZIP_TOTAL_SIZE) {
      throw new Error('文件解压后的内容过大，已停止读取以保护设备安全')
    }
    if (compressedSize > 0 && size / compressedSize > MAX_ZIP_COMPRESSION_RATIO) {
      throw new Error('文件压缩比例异常，已停止读取以保护设备安全')
    }
    totalSize += size
  }

  return zip
}

const zipEntryNamesForFormat = (filePath: string, prefix: string): string[] => {
  try {
    const zip = openSafeZip(filePath)
    return zip
      .getEntries()
      .filter((entry) => entry.entryName.toLowerCase().startsWith(`${prefix.toLowerCase()}/`))
      .map((entry) => path.posix.basename(entry.entryName))
  } catch {
    return []
  }
}

const parseXmlAttributes = (value: string): Record<string, string> =>
  Object.fromEntries(
    Array.from(value.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)).map((match) => [
      match[1],
      decodeXmlText(match[2] ?? match[3] ?? '')
    ])
  )

const resolveZipTarget = (baseDirectory: string, target: string): string => {
  const normalizedTarget = target.replace(/\\/g, '/').replace(/^\/+/, '')
  return path.posix.normalize(path.posix.join(baseDirectory, normalizedTarget)).replace(/^\/+/, '')
}

const getZipRelationshipTargets = (zip: OfficeZip, relationshipPath: string): Map<string, string> => {
  const xml = getZipEntryText(zip, relationshipPath)
  return new Map(
    Array.from(xml.matchAll(/<Relationship\b([^>]*)\/?>(?:<\/Relationship>)?/g))
      .map((match) => parseXmlAttributes(match[1]))
      .filter((attributes) => attributes.Id && attributes.Target)
      .map((attributes) => [attributes.Id, attributes.Target])
  )
}

const getPptImageLocations = (zip: OfficeZip): Map<string, string[]> => {
  const locations = new Map<string, string[]>()
  for (const { slide, media } of structuredOfficeReaders.pptxSlides(zip)) {
    for (const name of media) {
      const previous = locations.get(name) ?? []
      previous.push('幻灯片 ' + slide)
      locations.set(name, previous)
    }
  }
  return locations
}

const getXlsxImageLocations = (zip: OfficeZip): Map<string, string[]> => {
  const locations = new Map<string, string[]>()
  const workbookXml = getZipEntryText(zip, 'xl/workbook.xml')
  const workbookRelationships = getZipRelationshipTargets(zip, 'xl/_rels/workbook.xml.rels')

  const sheets = Array.from(workbookXml.matchAll(/<sheet\b([^>]*)\/?>(?:<\/sheet>)?/g)).map((match, index) => {
    const attributes = parseXmlAttributes(match[1])
    const target = workbookRelationships.get(attributes['r:id'] ?? attributes.id ?? '')
    return {
      name: attributes.name ?? `工作表 ${index + 1}`,
      worksheetPath: target ? resolveZipTarget('xl', target) : `xl/worksheets/sheet${index + 1}.xml`
    }
  })

  for (const sheet of sheets) {
    const worksheetName = path.posix.basename(sheet.worksheetPath)
    const worksheetRelationships = getZipRelationshipTargets(zip, `xl/worksheets/_rels/${worksheetName}.rels`)
    const drawingTarget = [...worksheetRelationships.entries()].find(([, target]) => /drawing/i.test(target))?.[1]
    if (!drawingTarget) continue

    const drawingPath = resolveZipTarget('xl/worksheets', drawingTarget)
    const drawingXml = getZipEntryText(zip, drawingPath)
    const drawingRelationships = getZipRelationshipTargets(
      zip,
      `${path.posix.dirname(drawingPath)}/_rels/${path.posix.basename(drawingPath)}.rels`
    )

    for (const anchorMatch of drawingXml.matchAll(
      /<xdr:(?:twoCellAnchor|oneCellAnchor)\b[^>]*>([\s\S]*?)<\/xdr:(?:twoCellAnchor|oneCellAnchor)>/g
    )) {
      const anchor = anchorMatch[1]
      const blip = anchor.match(/<a:blip\b([^>]*)\/?>(?:<\/a:blip>)?/)
      if (!blip) continue
      const blipAttributes = parseXmlAttributes(blip[1])
      const target = blipAttributes['r:embed'] ? drawingRelationships.get(blipAttributes['r:embed']) : undefined
      if (!target) continue
      const mediaPath = resolveZipTarget(path.posix.dirname(drawingPath), target)
      if (!mediaPath.toLowerCase().startsWith('xl/media/')) continue

      const from = anchor.match(
        /<xdr:from>[\s\S]*?<xdr:col>(\d+)<\/xdr:col>[\s\S]*?<xdr:row>(\d+)<\/xdr:row>[\s\S]*?<\/xdr:from>/
      )
      const location = from
        ? `${sheet.name}!${numberToColumnName(Number(from[1]) + 1)}${Number(from[2]) + 1}`
        : sheet.name
      const previous = locations.get(mediaPath) ?? []
      previous.push(location)
      locations.set(mediaPath, previous)
    }
  }

  return locations
}

const numberToColumnName = (value: number): string => {
  let current = Math.max(1, value)
  let result = ''
  while (current > 0) {
    current -= 1
    result = String.fromCharCode(65 + (current % 26)) + result
    current = Math.floor(current / 26)
  }
  return result
}

/**
 * Execute ripgrep with captured output
 */
function executeRipgrep(args: string[]): Promise<{ exitCode: number; output: string }> {
  return new Promise((resolve, reject) => {
    const ripgrepBinaryPath = getRipgrepBinaryPath()

    if (!ripgrepBinaryPath) {
      reject(new Error('Ripgrep binary not available'))
      return
    }

    const { spawn } = require('child_process')
    const child = spawn(ripgrepBinaryPath, ['--no-config', '--ignore-case', ...args], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe']
    })

    let output = ''
    let errorOutput = ''

    child.stdout.on('data', (data: Buffer) => {
      output += data.toString()
    })

    child.stderr.on('data', (data: Buffer) => {
      errorOutput += data.toString()
    })

    child.on('close', (code: number) => {
      resolve({
        exitCode: code || 0,
        output: output || errorOutput
      })
    })

    child.on('error', (error: Error) => {
      reject(error)
    })
  })
}

interface FileWatcherConfig {
  watchExtensions?: string[]
  ignoredPatterns?: (string | RegExp)[]
  debounceMs?: number
  maxDepth?: number
  usePolling?: boolean
  retryOnError?: boolean
  retryDelayMs?: number
  stabilityThreshold?: number
  eventChannel?: string
}

const DEFAULT_WATCHER_CONFIG: Required<FileWatcherConfig> = {
  watchExtensions: ['.md', '.markdown', '.txt'],
  ignoredPatterns: [/(^|[/\\])\../, '**/node_modules/**', '**/.git/**', '**/*.tmp', '**/*.temp', '**/.DS_Store'],
  debounceMs: 1000,
  maxDepth: 10,
  usePolling: false,
  retryOnError: true,
  retryDelayMs: 5000,
  stabilityThreshold: 500,
  eventChannel: 'file-change'
}

interface DirectoryListOptions {
  recursive?: boolean
  maxDepth?: number
  includeHidden?: boolean
  includeFiles?: boolean
  includeDirectories?: boolean
  maxEntries?: number
  searchPattern?: string
  fuzzy?: boolean
}

const DEFAULT_DIRECTORY_LIST_OPTIONS: Required<DirectoryListOptions> = {
  recursive: true,
  maxDepth: 10,
  includeHidden: false,
  includeFiles: true,
  includeDirectories: true,
  maxEntries: 20,
  searchPattern: '.',
  fuzzy: true
}

class FileStorage {
  private storageDir = getFilesDir()
  private notesDir = getNotesDir()
  private _tempDir = getTempDir()
  private watcher?: FSWatcher
  private watcherSender?: Electron.WebContents
  private currentWatchPath?: string
  private debounceTimer?: NodeJS.Timeout
  private watcherConfig: Required<FileWatcherConfig> = DEFAULT_WATCHER_CONFIG
  private isPaused = false

  private get tempDir(): string {
    if (!fs.existsSync(this._tempDir)) {
      fs.mkdirSync(this._tempDir, { recursive: true })
    }
    return this._tempDir
  }

  /** Resolves a stored-file identifier without allowing path traversal. */
  private getStoredFilePath = (id: string): string => {
    if (!id || typeof id !== 'string') {
      throw new Error('文件标识无效')
    }
    if (id.includes('/') || id.includes('\\')) {
      throw new Error('文件路径无效')
    }
    const storageRoot = path.resolve(this.storageDir)
    const resolved = path.resolve(storageRoot, id)
    const normalizedRoot = storageRoot.replace(/[\\/]+/g, '/').replace(/\/$/, '')
    const normalizedResolved = resolved.replace(/[\\/]+/g, '/')
    if (normalizedResolved !== normalizedRoot && !normalizedResolved.startsWith(`${normalizedRoot}/`)) {
      throw new Error('文件路径无效')
    }
    return resolved
  }

  constructor() {
    this.initStorageDir()
  }

  private initStorageDir = (): void => {
    try {
      if (!fs.existsSync(this.storageDir)) {
        fs.mkdirSync(this.storageDir, { recursive: true })
      }
      if (!fs.existsSync(this.notesDir)) {
        fs.mkdirSync(this.notesDir, { recursive: true })
      }
    } catch (error) {
      logger.error('Failed to initialize storage directories:', error as Error)
      throw error
    }
  }

  // @TraceProperty({ spanName: 'getFileHash', tag: 'FileStorage' })
  private getFileHash = async (filePath: string): Promise<string> => {
    return new Promise((resolve, reject) => {
      const hash = crypto.createHash('md5')
      const stream = fs.createReadStream(filePath)
      stream.on('data', (data) => hash.update(data))
      stream.on('end', () => resolve(hash.digest('hex')))
      stream.on('error', reject)
    })
  }

  private findDuplicateFile = async (filePath: string): Promise<FileMetadata | null> => {
    const stats = fs.statSync(filePath)
    logger.debug(`stats: ${stats}, filePath: ${filePath}`)
    const fileSize = stats.size

    const files = await fs.promises.readdir(this.storageDir)
    for (const file of files) {
      const storedFilePath = path.join(this.storageDir, file)
      const storedStats = fs.statSync(storedFilePath)

      if (storedStats.size === fileSize) {
        const [originalHash, storedHash] = await Promise.all([
          this.getFileHash(filePath),
          this.getFileHash(storedFilePath)
        ])

        if (originalHash === storedHash) {
          const ext = path.extname(file)
          const id = path.basename(file, ext)
          const type = await this.getFileType(filePath)

          return {
            id,
            origin_name: file,
            name: file + ext,
            path: storedFilePath,
            created_at: storedStats.birthtime.toISOString(),
            size: storedStats.size,
            ext,
            type,
            count: 2
          }
        }
      }
    }

    return null
  }

  public getFileType = async (filePath: string): Promise<FileType> => {
    const ext = path.extname(filePath)
    if (isSpatialModelExtension(ext)) return FILE_TYPE.OTHER
    const fileType = getFileTypeByExt(ext)

    return fileType === FILE_TYPE.OTHER && (await this._isTextFile(filePath)) ? FILE_TYPE.TEXT : fileType
  }

  public selectFile = async (
    _: Electron.IpcMainInvokeEvent,
    options?: OpenDialogOptions
  ): Promise<FileMetadata[] | null> => {
    const defaultOptions: OpenDialogOptions = {
      properties: ['openFile']
    }

    const dialogOptions = { ...defaultOptions, ...options }

    const result = await dialog.showOpenDialog(dialogOptions)

    if (result.canceled || result.filePaths.length === 0) {
      return null
    }

    const fileMetadataPromises = result.filePaths.map(async (filePath) => {
      const stats = fs.statSync(filePath)
      const ext = path.extname(filePath)
      const fileType = await this.getFileType(filePath)

      return {
        id: uuidv4(),
        origin_name: path.basename(filePath),
        name: path.basename(filePath),
        path: filePath,
        created_at: stats.birthtime.toISOString(),
        size: stats.size,
        ext: ext,
        type: fileType,
        count: 1
      }
    })

    return Promise.all(fileMetadataPromises)
  }

  private async compressImage(sourcePath: string, destPath: string): Promise<void> {
    try {
      const stats = fs.statSync(sourcePath)
      const fileSizeInMB = stats.size / MB

      // 如果图片大于1MB才进行压缩
      if (fileSizeInMB > 1) {
        try {
          await fs.promises.copyFile(sourcePath, destPath)
          logger.debug(`Image compressed successfully: ${sourcePath}`)
        } catch (jimpError) {
          logger.error('Image compression failed:', jimpError as Error)
          await fs.promises.copyFile(sourcePath, destPath)
        }
      } else {
        // 小图片直接复制
        await fs.promises.copyFile(sourcePath, destPath)
      }
    } catch (error) {
      logger.error('Image handling failed:', error as Error)
      // 错误情况下直接复制原文件
      await fs.promises.copyFile(sourcePath, destPath)
    }
  }

  public uploadFile = async (_: Electron.IpcMainInvokeEvent, file: FileMetadata): Promise<FileMetadata> => {
    const filePath = file.path
    const isImage = imageExts.includes(path.extname(filePath).toLowerCase())
    if (isImage && (await fs.promises.stat(filePath)).size === 0) throw new Error('Image file is empty')
    const duplicateFile = await this.findDuplicateFile(filePath)

    if (duplicateFile) {
      return duplicateFile
    }

    const uuid = uuidv4()
    const origin_name = path.basename(file.path)
    const ext = path.extname(origin_name).toLowerCase()
    const destPath = path.join(this.storageDir, uuid + ext)

    logger.info(`[FileStorage] Uploading file: ${filePath}`)

    // 根据文件类型选择处理方式
    if (isImage) {
      await this.compressImage(filePath, destPath)
    } else {
      await fs.promises.copyFile(filePath, destPath)
    }

    const stats = await fs.promises.stat(destPath)
    if (isImage && !stats.size) {
      await fs.promises.unlink(destPath)
      throw new Error('Stored image is empty')
    }
    const fileType = await this.getFileType(destPath)

    const fileMetadata: FileMetadata = {
      id: uuid,
      origin_name,
      name: uuid + ext,
      path: destPath,
      created_at: stats.birthtime.toISOString(),
      size: stats.size,
      ext: ext,
      type: fileType,
      count: 1
    }

    logger.debug(`File uploaded: ${fileMetadata}`)

    return fileMetadata
  }

  public getFile = async (_: Electron.IpcMainInvokeEvent, filePath: string): Promise<FileMetadata | null> => {
    if (!fs.existsSync(filePath)) {
      return null
    }

    const stats = fs.statSync(filePath)
    const fileType = await this.getFileType(filePath)

    return {
      id: uuidv4(),
      origin_name: path.basename(filePath),
      name: path.basename(filePath),
      path: filePath,
      created_at: stats.birthtime.toISOString(),
      size: stats.size,
      ext: path.extname(filePath),
      type: fileType,
      count: 1
    }
  }

  // @TraceProperty({ spanName: 'deleteFile', tag: 'FileStorage' })
  public deleteFile = async (_: Electron.IpcMainInvokeEvent, id: string): Promise<void> => {
    const filePath = this.getStoredFilePath(id)
    if (!fs.existsSync(filePath)) {
      return
    }
    await fs.promises.unlink(filePath)
  }

  public deleteDir = async (_: Electron.IpcMainInvokeEvent, id: string): Promise<void> => {
    const dirPath = this.getStoredFilePath(id)
    if (!fs.existsSync(dirPath)) {
      return
    }
    await fs.promises.rm(dirPath, { recursive: true })
  }

  public deleteExternalFile = async (_: Electron.IpcMainInvokeEvent, filePath: string): Promise<void> => {
    try {
      if (!fs.existsSync(filePath)) {
        return
      }

      await fs.promises.rm(filePath, { force: true })
      logger.debug(`External file deleted successfully: ${filePath}`)
    } catch (error) {
      logger.error('Failed to delete external file:', error as Error)
      throw error
    }
  }

  public deleteExternalDir = async (_: Electron.IpcMainInvokeEvent, dirPath: string): Promise<void> => {
    try {
      if (!fs.existsSync(dirPath)) {
        return
      }

      await fs.promises.rm(dirPath, { recursive: true, force: true })
      logger.debug(`External directory deleted successfully: ${dirPath}`)
    } catch (error) {
      logger.error('Failed to delete external directory:', error as Error)
      throw error
    }
  }

  /**
   * Deletes only the attachment directory owned by one Agent session/message.
   * This deliberately does not reuse deleteExternalDir because the Agent
   * workspace path can come from a remote session response.
   */
  public deleteAgentAttachmentDir = async (
    _: Electron.IpcMainInvokeEvent,
    workspace: string,
    sessionId: string,
    messageId?: string
  ): Promise<void> => {
    const dirPath = resolveAgentAttachmentDirectory(workspace, sessionId, messageId)
    try {
      if (!fs.existsSync(dirPath)) return
      const lstatSync = (fs as typeof fs & { lstatSync?: typeof fs.lstatSync }).lstatSync
      const stats = lstatSync ? lstatSync(dirPath) : fs.statSync(dirPath)
      if (stats.isSymbolicLink()) {
        await fs.promises.unlink(dirPath)
        return
      }
      if (!stats.isDirectory()) {
        throw new Error('智能助手附件目标不是目录')
      }
      await fs.promises.rm(dirPath, { recursive: true, force: true })
      logger.debug(`Agent attachment directory deleted successfully: ${dirPath}`)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      logger.error('Failed to delete Agent attachment directory:', error as Error)
      throw error
    }
  }

  public moveFile = async (_: Electron.IpcMainInvokeEvent, filePath: string, newPath: string): Promise<void> => {
    try {
      if (!fs.existsSync(filePath)) {
        throw new Error(`Source file does not exist: ${filePath}`)
      }

      // 确保目标目录存在
      const destDir = path.dirname(newPath)
      if (!fs.existsSync(destDir)) {
        await fs.promises.mkdir(destDir, { recursive: true })
      }

      // 移动文件
      await fs.promises.rename(filePath, newPath)
      logger.debug(`File moved successfully: ${filePath} to ${newPath}`)
    } catch (error) {
      logger.error('Move file failed:', error as Error)
      throw error
    }
  }

  public moveDir = async (_: Electron.IpcMainInvokeEvent, dirPath: string, newDirPath: string): Promise<void> => {
    try {
      if (!fs.existsSync(dirPath)) {
        throw new Error(`Source directory does not exist: ${dirPath}`)
      }

      // 确保目标父目录存在
      const parentDir = path.dirname(newDirPath)
      if (!fs.existsSync(parentDir)) {
        await fs.promises.mkdir(parentDir, { recursive: true })
      }

      // 移动目录
      await fs.promises.rename(dirPath, newDirPath)
      logger.debug(`Directory moved successfully: ${dirPath} to ${newDirPath}`)
    } catch (error) {
      logger.error('Move directory failed:', error as Error)
      throw error
    }
  }

  public renameFile = async (_: Electron.IpcMainInvokeEvent, filePath: string, newName: string): Promise<void> => {
    try {
      if (!fs.existsSync(filePath)) {
        throw new Error(`Source file does not exist: ${filePath}`)
      }

      const dirPath = path.dirname(filePath)
      const newFilePath = path.join(dirPath, newName + '.md')

      // 如果目标文件已存在，抛出错误
      if (fs.existsSync(newFilePath)) {
        throw new Error(`Target file already exists: ${newFilePath}`)
      }

      // 重命名文件
      await fs.promises.rename(filePath, newFilePath)
      logger.debug(`File renamed successfully: ${filePath} to ${newFilePath}`)
    } catch (error) {
      logger.error('Rename file failed:', error as Error)
      throw error
    }
  }

  public renameDir = async (_: Electron.IpcMainInvokeEvent, dirPath: string, newName: string): Promise<void> => {
    try {
      if (!fs.existsSync(dirPath)) {
        throw new Error(`Source directory does not exist: ${dirPath}`)
      }

      const parentDir = path.dirname(dirPath)
      const newDirPath = path.join(parentDir, newName)

      // 如果目标目录已存在，抛出错误
      if (fs.existsSync(newDirPath)) {
        throw new Error(`Target directory already exists: ${newDirPath}`)
      }

      // 重命名目录
      await fs.promises.rename(dirPath, newDirPath)
      logger.debug(`Directory renamed successfully: ${dirPath} to ${newDirPath}`)
    } catch (error) {
      logger.error('Rename directory failed:', error as Error)
      throw error
    }
  }

  /**
   * Core file reading logic that handles both documents and text files.
   *
   * @private
   * @param filePath - Full path to the file
   * @param detectEncoding - Whether to auto-detect text file encoding
   * @returns Promise resolving to the extracted text content
   * @throws Error if file reading fails
   */
  private async readFileCore(filePath: string, detectEncoding: boolean = false): Promise<string> {
    const fileExtension = path.extname(filePath).toLowerCase()

    if (documentExts.includes(fileExtension)) {
      try {
        if (fileExtension === '.doc') {
          const extractor = new WordExtractor()
          const extracted = await extractor.extract(filePath)
          return extracted.getBody()
        }

        const data = await officeParser.parseOfficeAsync(filePath, {
          tempFilesLocation: this.tempDir
        })
        return data
      } catch (error) {
        logger.error('Failed to read document file:', error as Error)
        throw error
      }
    }

    try {
      if (detectEncoding) {
        return readTextFileWithAutoEncoding(filePath)
      } else {
        return fs.readFileSync(filePath, 'utf-8')
      }
    } catch (error) {
      logger.error('Failed to read text file:', error as Error)
      throw new Error(`Failed to read file: ${filePath}.`)
    }
  }

  private readStructuredDocx(filePath: string, zip = openSafeZip(filePath)): StructuredFileSection[] {
    return structuredOfficeReaders.docx(zip)
  }

  private readStructuredPptx(filePath: string, zip = openSafeZip(filePath)): StructuredFileSection[] {
    return structuredOfficeReaders.pptx(zip)
  }

  private async readStructuredXlsxWithLibrary(filePath: string): Promise<StructuredFileSection[]> {
    // Validate the ZIP central directory before the XLSX library expands it.
    const zip = openSafeZip(filePath)
    const workbook = XLSX.read(await readFile(filePath), {
      type: 'array',
      cellDates: true,
      cellFormula: true,
      cellNF: true,
      cellStyles: true
    })
    const sections = spreadsheetSections(workbook, zipEntryNamesForFormat(filePath, 'xl/media'))

    // Keep chart series and cached values as text evidence as well. The
    // workbook parser exposes cell data, but chart-only information otherwise
    // disappears before the model sees the spreadsheet.
    try {
      for (const entry of zip.getEntries().filter((item) => /^xl\/charts\/chart\d+\.xml$/i.test(item.entryName))) {
        const xml = entry.getData().toString('utf8')
        const titles = extractXmlTagText(xml, 'c:t').filter(Boolean)
        const formulas = extractXmlTagText(xml, 'c:f').filter(Boolean)
        const values = extractXmlTagText(xml, 'c:v').filter(Boolean)
        if (titles.length === 0 && formulas.length === 0 && values.length === 0) continue
        sections.push({
          text: [
            `图表：${path.posix.basename(entry.entryName)}`,
            ...(titles.length > 0 ? [`标题：${titles.join(' / ')}`] : []),
            ...(formulas.length > 0 ? [`数据范围：${formulas.join('；')}`] : []),
            ...(values.length > 0 ? [`缓存数据：${values.join('、')}`] : [])
          ].join('\n'),
          metadata: { section: 'chart' }
        })
      }
    } catch (error) {
      logger.debug(`Spreadsheet chart extraction skipped for ${path.basename(filePath)}`, error as Error)
    }

    return sections
  }

  private readStructuredXlsxXml(filePath: string, zip = openSafeZip(filePath)): StructuredFileSection[] {
    return structuredOfficeReaders.xlsx(zip)
  }

  private async readStructuredXlsx(filePath: string): Promise<StructuredFileSection[]> {
    try {
      const sections = await this.readStructuredXlsxWithLibrary(filePath)
      if (sections.length > 0) {
        return sections
      }
    } catch (error) {
      // Keep the lightweight XML parser as a compatibility fallback for
      // partially-written workbooks and the minimal files produced by older
      // versions of the application.
      if (error instanceof SpreadsheetExtractionLimitError) throw error
      logger.warn(`XLSX library parsing failed for ${path.basename(filePath)}; using XML fallback`, error as Error)
    }

    return this.readStructuredXlsxXml(filePath)
  }

  /**
   * Internal MCP entry point, NOT an IPC handler. The caller must authorize the
   * canonical path using assistant allowedRoots before opening it. Parse only a
   * bounded snapshot; never fall back to a binary/base64 or whole-file reader.
   */
  public readStructuredExternalDocument = async (
    filePath: string,
    data: Buffer,
    options: { startPage: number; maxPages: number; signal?: AbortSignal }
  ): Promise<StructuredFileContent & { totalPages?: number }> => {
    if (data.length > MAX_STRUCTURED_DOCUMENT_BYTES)
      throw new Error('Document exceeds the 64 MiB file limit; split it first')
    if (options.signal?.aborted) throw new Error('Document read cancelled')
    const format = path.extname(filePath).slice(1).toLowerCase()
    if (format === 'pdf') {
      const result = await readAssistantPdf(data, options.startPage, options.maxPages, options.signal)
      return {
        parserVersion: STRUCTURED_FILE_PARSER_VERSION,
        format,
        sections: result.sections,
        totalPages: result.total
      }
    }
    if (!['docx', 'xls', 'xlsx', 'pptx'].includes(format)) throw new Error('Unsupported structured document format')

    const result = await readAssistantOffice(data, format, options.signal)
    return { parserVersion: STRUCTURED_FILE_PARSER_VERSION, format, sections: result.sections }
  }

  private async readStoredXls(filePath: string): Promise<StructuredFileSection[]> {
    const handle = await open(filePath, 'r')
    try {
      const stat = await handle.stat()
      if (!stat.isFile()) throw new Error('Document input must be a regular file')
      const { size } = stat
      if (size > MAX_STRUCTURED_DOCUMENT_BYTES)
        throw new Error('Document exceeds the 64 MiB file limit; split it first')
      const data = Buffer.alloc(size)
      let read = 0
      while (read < size) {
        const { bytesRead } = await handle.read(data, read, size - read, read)
        if (!bytesRead) throw new Error('File changed during document read; retry')
        read += bytesRead
      }
      return (await readAssistantOffice(data, 'xls')).sections
    } finally {
      await handle.close()
    }
  }

  private async readStructuredPdf(filePath: string): Promise<StructuredFileSection[]> {
    const parser = new PDFParse({ data: await readFile(filePath) })
    try {
      const result = await parser.getText()
      let tablesByPage = new Map<number, string[]>()
      try {
        const tables = await parser.getTable()
        tablesByPage = new Map(
          tables.pages.map((page) => [
            page.num,
            page.tables
              .filter((table) => table.length > 0)
              .map((table) => table.map((row) => `| ${row.join(' | ')} |`).join('\n'))
          ])
        )
      } catch (error) {
        // Table detection depends on visible vector lines and is not available
        // for every PDF. Text extraction must remain a reliable fallback.
        logger.debug(`PDF table detection skipped for ${path.basename(filePath)}`, error as Error)
      }

      return result.pages
        .map((page) => {
          const text = page.text.trim()
          const tables = tablesByPage.get(page.num) ?? []
          return {
            text: [text, ...(tables.length > 0 ? [`[检测到的表格]\n${tables.join('\n\n')}`] : [])]
              .filter(Boolean)
              .join('\n\n'),
            metadata: { page: page.num }
          }
        })
        .filter((section) => section.text)
    } finally {
      await parser.destroy()
    }
  }

  /**
   * Reads embedded Office images so a vision-capable model can inspect charts,
   * screenshots and photos instead of receiving only the surrounding text.
   * This intentionally handles only OOXML containers; legacy binary Office
   * files are still supported through officeParser text extraction.
   */
  public readEmbeddedImages = async (
    _: Electron.IpcMainInvokeEvent,
    id: string,
    options: EmbeddedFileImageOptions = {}
  ): Promise<EmbeddedFileImage[]> => {
    const filePath = this.getStoredFilePath(id)
    const extension = path.extname(filePath).toLowerCase()
    if (extension === '.pdf') {
      try {
        const parser = new PDFParse({ data: await readFile(filePath) })
        try {
          const requestedPages = [
            ...new Set((options.pageNumbers ?? []).filter((page) => Number.isInteger(page) && page > 0))
          ]
          const maxPages = Math.min(12, Math.max(1, Math.floor(options.maxPages ?? 6)))
          const screenshots = await parser.getScreenshot({
            ...(requestedPages.length > 0 ? { partial: requestedPages.slice(0, maxPages) } : { first: maxPages }),
            desiredWidth: 1600,
            imageBuffer: true,
            imageDataUrl: false
          })
          const maxBytes = 24 * MB
          let totalBytes = 0
          const pages = screenshots.pages.filter((page) => {
            if (!page.data || totalBytes + page.data.length > maxBytes) return false
            totalBytes += page.data.length
            return true
          })
          if (options.skipUniformPdfBatch && pages.length && (await allPdfPagesUniform(pages.map((page) => page.data))))
            return []
          const images: EmbeddedFileImage[] = []
          for (const page of pages) {
            const original = Buffer.from(page.data)
            const photo = await prepareModelImage(original, 'generic', undefined, true).catch(() => ({
              bytes: original,
              mime: 'image/png'
            }))
            const ext = photo.mime === 'image/jpeg' ? 'jpg' : 'png'
            images.push({
              name: 'page-' + page.pageNumber + '.' + ext,
              mediaType: photo.mime,
              base64: photo.bytes.toString('base64'),
              page: page.pageNumber
            })
          }
          return images
        } finally {
          await parser.destroy()
        }
      } catch (error) {
        logger.warn(`Failed to render PDF pages from ${path.basename(filePath)}`, error as Error)
        return []
      }
    }

    const mediaPrefix = extension.startsWith('.doc')
      ? 'word/media/'
      : extension.startsWith('.ppt')
        ? 'ppt/media/'
        : extension.startsWith('.xls')
          ? 'xl/media/'
          : ''

    if (!mediaPrefix) {
      return []
    }

    try {
      if ((await statFile(filePath)).size > MAX_STRUCTURED_DOCUMENT_BYTES) return []
      const archive = await readFile(filePath)
      if (archive.length > MAX_STRUCTURED_DOCUMENT_BYTES) return []
      const directory = readOfficeZipDirectory(archive)
      const xml = readOfficeXml(
        archive,
        directory,
        /^(?:ppt\/(?:presentation\.xml|_rels\/presentation\.xml\.rels|slides\/(?:[^/]+\.xml|_rels\/[^/]+\.xml\.rels))|word\/(?:document\.xml|_rels\/document\.xml\.rels)|xl\/(?:workbook\.xml|_rels\/workbook\.xml\.rels|(?:worksheets|drawings)\/(?:[^/]+\.xml|_rels\/[^/]+\.xml\.rels)))$/,
        inflateRawSync,
        crc32,
        DOMParser
      )
      const part = (entryName: string) => ({ entryName, getData: () => Buffer.from(xml.get(entryName) ?? '', 'utf8') })
      const zip: OfficeZip = {
        getEntry: (name) => (directory.has(name) ? part(name) : null),
        getEntries: () => [...directory.keys()].map(part)
      }
      const imageLocations = extension.startsWith('.ppt')
        ? getPptImageLocations(zip)
        : extension.startsWith('.xls')
          ? getXlsxImageLocations(zip)
          : structuredOfficeReaders.docxMedia(zip)
      const maxImages = 16
      const maxImageBytes = 6 * MB
      const maxTotalBytes = 24 * MB
      let totalBytes = 0
      const unique = new Map<string, { image: EmbeddedFileImage; locations: Set<string> }>()
      for (const [entryName, entry] of directory) {
        if (!entryName.toLowerCase().startsWith(mediaPrefix)) continue
        if (
          (extension.startsWith('.ppt') || directory.has('word/_rels/document.xml.rels')) &&
          !imageLocations.has(entryName)
        )
          continue
        const ext = path.posix.extname(entryName).toLowerCase()
        const mediaType = getMimeTypeForExtension(ext)
        if (!imageExts.includes(ext) || !mediaType.startsWith('image/')) continue
        if (
          entry.size > maxImageBytes ||
          totalBytes + entry.size > maxTotalBytes ||
          !entry.compressedSize ||
          entry.size / entry.compressedSize > 1000
        )
          continue
        const compressed = archive.subarray(entry.start, entry.start + entry.compressedSize)
        const data =
          entry.method === 8 ? inflateRawSync(compressed, { maxOutputLength: Math.max(1, entry.size) }) : compressed
        if (data.length !== entry.size || crc32(data) !== entry.crc) throw Error('Invalid media size or CRC')
        totalBytes += data.length
        const digest = crypto.createHash('sha256').update(data).digest('hex')
        let item = unique.get(digest)
        if (!item) {
          if (unique.size >= maxImages) continue
          item = {
            image: { name: path.posix.basename(entryName), mediaType, base64: data.toString('base64') },
            locations: new Set()
          }
          unique.set(digest, item)
        }
        for (const place of imageLocations.get(entryName) ?? []) item.locations.add(place)
      }
      return [...unique.values()].map(({ image, locations }) =>
        locations.size ? { ...image, location: [...locations].join('、') } : image
      )
    } catch (error) {
      logger.warn(`Failed to read embedded images from ${path.basename(filePath)}`, error as Error)
      return []
    }
  }

  public readStructuredFile = async (_: Electron.IpcMainInvokeEvent, id: string): Promise<StructuredFileContent> => {
    const filePath = this.getStoredFilePath(id)
    const format = path.extname(filePath).toLowerCase().replace(/^\./, '')
    let sections: StructuredFileSection[] = []

    try {
      switch (format) {
        case 'docx':
        case 'docm':
          sections = this.readStructuredDocx(filePath)
          break
        case 'pptx':
        case 'pptm':
          sections = this.readStructuredPptx(filePath)
          break
        case 'xlsx':
        case 'xlsm':
          sections = await this.readStructuredXlsx(filePath)
          break
        case 'xls':
          sections = await this.readStoredXls(filePath)
          break
        case 'pdf':
          sections = await this.readStructuredPdf(filePath)
          break
        default: {
          const text = await this.readFileCore(filePath, true)
          sections = text.trim() ? [{ text, metadata: { section: path.basename(filePath) } }] : []
        }
      }
    } catch (error) {
      logger.warn(`Failed to parse structured file ${path.basename(filePath)}`, error as Error)
      const reason = error instanceof Error && error.message ? `：${error.message}` : ''
      throw new Error(`无法读取文件“${path.basename(filePath)}”${reason}`, { cause: error })
    }

    if (sections.length === 0 && format !== 'xls') {
      const fallbackText = await this.readFileCore(filePath, true)
      sections = fallbackText.trim() ? [{ text: fallbackText, metadata: {} }] : []
    }

    return {
      parserVersion: STRUCTURED_FILE_PARSER_VERSION,
      format,
      sections
    }
  }

  /**
   * Reads and extracts content from a stored file.
   *
   * Supports multiple file formats including:
   * - Complex documents: .pdf, .doc, .docx, .pptx, .xlsx, .odt, .odp, .ods
   * - Text files: .txt, .md, .json, .csv, etc.
   * - Code files: .js, .ts, .py, .java, etc.
   *
   * For document formats, extracts text content using specialized parsers:
   * - .doc files: Uses word-extractor library
   * - Other Office formats: Uses officeparser library
   *
   * For text files, can optionally detect encoding automatically.
   *
   * @param _ - Electron IPC invoke event (unused)
   * @param id - File identifier with extension (e.g., "uuid.docx")
   * @param detectEncoding - Whether to auto-detect text file encoding (default: false)
   * @returns Promise resolving to the extracted text content of the file
   * @throws Error if file reading fails or file is not found
   *
   * @example
   * // Read a DOCX file
   * const content = await readFile(event, "document.docx");
   *
   * @example
   * // Read a text file with encoding detection
   * const content = await readFile(event, "text.txt", true);
   *
   * @example
   * // Read a PDF file
   * const content = await readFile(event, "manual.pdf");
   */
  public readFile = async (
    _: Electron.IpcMainInvokeEvent,
    id: string,
    detectEncoding: boolean = false
  ): Promise<string> => {
    const filePath = this.getStoredFilePath(id)
    return this.readFileCore(filePath, detectEncoding)
  }

  /**
   * Reads and extracts content from an external file path.
   *
   * Similar to readFile, but operates on external file paths instead of stored files.
   * Supports the same file formats including complex documents and text files.
   *
   * @param _ - Electron IPC invoke event (unused)
   * @param filePath - Absolute path to the external file
   * @param detectEncoding - Whether to auto-detect text file encoding (default: false)
   * @returns Promise resolving to the extracted text content of the file
   * @throws Error if file does not exist or reading fails
   *
   * @example
   * // Read an external DOCX file
   * const content = await readExternalFile(event, "/path/to/document.docx");
   *
   * @example
   * // Read an external text file with encoding detection
   * const content = await readExternalFile(event, "/path/to/text.txt", true);
   */
  public readExternalFile = async (
    _: Electron.IpcMainInvokeEvent,
    filePath: string,
    detectEncoding: boolean = false
  ): Promise<string> => {
    if (!fs.existsSync(filePath)) {
      throw new Error(`File does not exist: ${filePath}`)
    }

    return this.readFileCore(filePath, detectEncoding)
  }

  public createTempFile = async (_: Electron.IpcMainInvokeEvent, fileName: string): Promise<string> => {
    return path.join(this.tempDir, `temp_file_${uuidv4()}_${fileName}`)
  }

  public writeFile = async (
    _: Electron.IpcMainInvokeEvent,
    filePath: string,
    data: Uint8Array | string
  ): Promise<void> => {
    await fs.promises.writeFile(filePath, data)
  }

  public fileNameGuard = async (
    _: Electron.IpcMainInvokeEvent,
    dirPath: string,
    fileName: string,
    isFile: boolean
  ): Promise<{ safeName: string; exists: boolean }> => {
    const safeName = checkName(fileName)
    const finalName = getName(dirPath, safeName, isFile)
    const fullPath = path.join(dirPath, finalName + (isFile ? '.md' : ''))
    const exists = fs.existsSync(fullPath)

    logger.debug(`File name guard: ${fileName} -> ${finalName}, exists: ${exists}`)
    return { safeName: finalName, exists }
  }

  public mkdir = async (_: Electron.IpcMainInvokeEvent, dirPath: string): Promise<string> => {
    try {
      logger.debug(`Attempting to create directory: ${dirPath}`)
      await fs.promises.mkdir(dirPath, { recursive: true })
      return dirPath
    } catch (error) {
      logger.error('Failed to create directory:', error as Error)
      throw new Error(`Failed to create directory: ${dirPath}. Error: ${(error as Error).message}`)
    }
  }

  public chatThumbnail = async (_: Electron.IpcMainInvokeEvent, id: string): Promise<string> => {
    if (/^data:/i.test(id)) {
      const parsed = parseDataUrl(id)
      if (!parsed?.isBase64 || !parsed.mediaType?.startsWith('image/') || !parsed.data)
        throw new Error('Invalid inline image')
      return createChatThumbnail(Buffer.from(parsed.data, 'base64'))
    }
    return createChatThumbnail(this.getStoredFilePath(id))
  }

  public readModelImage = async (_: Electron.IpcMainInvokeEvent, id: string, protocol: ModelImageProtocol) => {
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,160}\.[a-zA-Z0-9]{1,8}$/.test(id))
      throw Error('Invalid model image file ID')
    const lease = await captureAccount()
    const target = this.getStoredFilePath(id)
    const canonicalRoot = await fs.promises.realpath(this.storageDir)
    const canonicalFile = await fs.promises.realpath(target)
    if (path.relative(canonicalRoot, path.dirname(canonicalFile)) !== '') throw Error('Model image outside storage')
    const before = await fs.promises.lstat(target)
    if (!before.isFile() || before.nlink !== 1) throw Error('Invalid model image entry')
    const file = await open(target, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0))

    try {
      const stat = await file.stat()
      if (
        !stat.isFile() ||
        stat.dev !== before.dev ||
        stat.ino !== before.ino ||
        stat.nlink !== 1 ||
        stat.size <= 0 ||
        stat.size > 32 * MB
      )
        throw Error('Invalid model image file size')
      const bytes = Buffer.alloc(stat.size)
      let offset = 0
      while (offset < bytes.length) {
        const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset)
        if (!bytesRead) throw Error('Model image changed while reading')
        offset += bytesRead
      }
      const after = await file.stat()
      const current = await fs.promises.lstat(target)
      if (
        after.size !== stat.size ||
        after.mtimeMs !== stat.mtimeMs ||
        after.ctimeMs !== stat.ctimeMs ||
        current.dev !== stat.dev ||
        current.ino !== stat.ino ||
        after.nlink !== 1 ||
        path.relative(canonicalFile, await fs.promises.realpath(target)) !== ''
      )
        throw Error('Model image changed while reading')
      return await modelImagePayload(bytes, protocol, lease)
    } finally {
      await file.close()
    }
  }

  public base64Image = async (
    _: Electron.IpcMainInvokeEvent,
    id: string
  ): Promise<{ mime: string; base64: string; data: string }> => {
    const filePath = this.getStoredFilePath(id)
    const data = await fs.promises.readFile(filePath)
    if (data.length === 0) {
      throw new Error(`Image file is empty: ${id}`)
    }
    const base64 = data.toString('base64')
    const ext = path.extname(filePath).slice(1) == 'jpg' ? 'jpeg' : path.extname(filePath).slice(1)
    const mime = `image/${ext}`
    return {
      mime,
      base64,
      data: `data:${mime};base64,${base64}`
    }
  }

  public saveBase64Image = async (_: Electron.IpcMainInvokeEvent, base64Data: string): Promise<FileMetadata> => {
    try {
      if (!base64Data) {
        throw new Error('Base64 data is required')
      }

      const parseResult = parseDataUrl(base64Data)
      const base64String = parseResult?.data ?? base64Data
      const ext = parseResult?.mediaType ? this.getExtensionFromMimeType(parseResult.mediaType) : '.png'

      const buffer = Buffer.from(base64String, 'base64')
      if (buffer.length === 0) {
        throw new Error('Base64 image data is empty')
      }
      const uuid = uuidv4()
      const destPath = path.join(this.storageDir, uuid + ext)

      logger.debug('Saving base64 image:', {
        storageDir: this.storageDir,
        destPath,
        bufferSize: buffer.length
      })

      // 确保目录存在
      if (!fs.existsSync(this.storageDir)) {
        fs.mkdirSync(this.storageDir, { recursive: true })
      }

      await fs.promises.writeFile(destPath, buffer)

      return {
        id: uuid,
        origin_name: uuid + ext,
        name: uuid + ext,
        path: destPath,
        created_at: new Date().toISOString(),
        size: buffer.length,
        ext: ext.slice(1),
        type: getFileTypeByExt(ext),
        count: 1
      }
    } catch (error) {
      logger.error('Failed to save base64 image:', error as Error)
      throw error
    }
  }

  public savePastedImage = async (
    _: Electron.IpcMainInvokeEvent,
    imageData: Uint8Array | Buffer,
    extension?: string
  ): Promise<FileMetadata> => {
    try {
      const uuid = uuidv4()
      const ext = extension || '.png'
      const destPath = path.join(this.storageDir, uuid + ext)

      logger.debug('Saving pasted image:', {
        storageDir: this.storageDir,
        destPath,
        bufferSize: imageData.length
      })

      // 确保目录存在
      if (!fs.existsSync(this.storageDir)) {
        fs.mkdirSync(this.storageDir, { recursive: true })
      }

      // 确保 imageData 是 Buffer
      const buffer = Buffer.isBuffer(imageData) ? imageData : Buffer.from(imageData)

      // 如果图片大于1MB，进行压缩处理
      if (buffer.length > MB) {
        await this.compressImageBuffer(buffer, destPath, ext)
      } else {
        await fs.promises.writeFile(destPath, buffer)
      }

      const stats = await fs.promises.stat(destPath)

      return {
        id: uuid,
        origin_name: `pasted_image_${uuid}${ext}`,
        name: uuid + ext,
        path: destPath,
        created_at: new Date().toISOString(),
        size: stats.size,
        ext: ext.slice(1),
        type: getFileTypeByExt(ext),
        count: 1
      }
    } catch (error) {
      logger.error('Failed to save pasted image:', error as Error)
      throw error
    }
  }

  private async compressImageBuffer(imageBuffer: Buffer, destPath: string, ext: string): Promise<void> {
    try {
      // 创建临时文件
      const tempPath = path.join(this.tempDir, `temp_${uuidv4()}${ext}`)
      await fs.promises.writeFile(tempPath, imageBuffer)

      // 使用现有的压缩方法
      await this.compressImage(tempPath, destPath)

      // 清理临时文件
      try {
        await fs.promises.unlink(tempPath)
      } catch (error) {
        logger.warn('Failed to cleanup temp file:', error as Error)
      }
    } catch (error) {
      logger.error('Image buffer compression failed, saving original:', error as Error)
      // 压缩失败时保存原始文件
      await fs.promises.writeFile(destPath, imageBuffer)
    }
  }

  public base64File = async (_: Electron.IpcMainInvokeEvent, id: string): Promise<{ data: string; mime: string }> => {
    const filePath = this.getStoredFilePath(id)
    const buffer = await fs.promises.readFile(filePath)
    const base64 = buffer.toString('base64')
    const mime = getMimeTypeForExtension(path.extname(filePath))
    return { data: base64, mime }
  }

  public async readLegacyPaintingImage(id: string, maxBytes: number): Promise<Buffer> {
    const file = this.getStoredFilePath(id)
    const stat = await fs.promises.lstat(file)
    if (!stat.isFile() || stat.size > maxBytes) throw new Error('invalid_legacy_image')
    return fs.promises.readFile(file)
  }

  public pdfPageCount = async (_: Electron.IpcMainInvokeEvent, id: string): Promise<number> => {
    const filePath = this.getStoredFilePath(id)
    const buffer = await fs.promises.readFile(filePath)

    const pdfDoc = await PDFDocument.load(buffer)
    return pdfDoc.getPageCount()
  }

  public binaryImage = async (_: Electron.IpcMainInvokeEvent, id: string): Promise<{ data: Buffer; mime: string }> => {
    const filePath = this.getStoredFilePath(id)
    const data = await fs.promises.readFile(filePath)
    const mime = `image/${path.extname(filePath).slice(1)}`
    return { data, mime }
  }

  public clear = async (): Promise<void> => {
    await fs.promises.rm(this.storageDir, { recursive: true })
    this.initStorageDir()
  }

  public clearTemp = async (): Promise<void> => {
    await fs.promises.rm(this.tempDir, { recursive: true })
    await fs.promises.mkdir(this.tempDir, { recursive: true })
  }

  public open = async (
    _: Electron.IpcMainInvokeEvent,
    options: OpenDialogOptions
  ): Promise<{ fileName: string; filePath: string; content?: Buffer; size: number } | null> => {
    try {
      const result: OpenDialogReturnValue = await dialog.showOpenDialog({
        title: t('dialog.open_file'),
        properties: ['openFile'],
        filters: [{ name: t('dialog.all_files'), extensions: ['*'] }],
        ...options
      })

      if (!result.canceled && result.filePaths.length > 0) {
        const filePath = result.filePaths[0]
        const fileName = filePath.split('/').pop() || ''
        const stats = await fs.promises.stat(filePath)

        // If the file is less than 2GB, read the content
        if (stats.size < 2 * 1024 * 1024 * 1024) {
          const content = await readFile(filePath)
          return { fileName, filePath, content, size: stats.size }
        }

        // For large files, only return file information, do not read content
        return { fileName, filePath, size: stats.size }
      }

      return null
    } catch (err) {
      logger.error('[IPC - Error] An error occurred opening the file:', err as Error)
      return null
    }
  }

  public checkPaths = async (_: Electron.IpcMainInvokeEvent, paths: string[]): Promise<FilePathCheck[]> => {
    if (
      !Array.isArray(paths) ||
      paths.length > 200 ||
      paths.some(
        (filePath) =>
          typeof filePath !== 'string' ||
          !path.isAbsolute(filePath) ||
          filePath.includes('\0') ||
          /[\r\n]/.test(filePath)
      )
    ) {
      throw new Error('Expected at most 200 absolute file paths')
    }
    return Promise.all(
      [...new Set(paths)].map(async (filePath): Promise<FilePathCheck> => {
        try {
          const stat = await fs.promises.stat(filePath)
          if (stat.isFile()) return { path: filePath, status: 'available', size: stat.size, modifiedAt: stat.mtimeMs }
          return { path: filePath, status: stat.isDirectory() ? 'available' : 'unavailable' }
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code
          return { path: filePath, status: code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'unavailable' }
        }
      })
    )
  }

  public openPath = async (event: Electron.IpcMainInvokeEvent, filePath: string): Promise<void> => {
    const [check] = await this.checkPaths(event, [filePath])
    if (check.status !== 'available') throw new Error(`File or folder is ${check.status}: ${filePath}`)
    const resolved = await shell.openPath(filePath)
    if (resolved !== '') {
      throw new Error(resolved)
    }
  }

  /**
   * 通过相对路径打开文件，跨设备时使用
   * @param _
   * @param file
   */
  public openFileWithRelativePath = async (_: Electron.IpcMainInvokeEvent, file: FileMetadata): Promise<void> => {
    const filePath = path.join(this.storageDir, file.name)
    if (fs.existsSync(filePath)) {
      shell.openPath(filePath).catch((err) => logger.error('[IPC - Error] Failed to open file:', err))
    } else {
      logger.warn(`[IPC - Warning] File does not exist: ${filePath}`)
    }
  }

  public getDirectoryStructure = async (_: Electron.IpcMainInvokeEvent, dirPath: string): Promise<NotesTreeNode[]> => {
    try {
      return await scanDir(dirPath)
    } catch (error) {
      logger.error('Failed to get directory structure:', error as Error)
      throw error
    }
  }

  public listDirectory = async (
    _: Electron.IpcMainInvokeEvent,
    dirPath: string,
    options?: DirectoryListOptions
  ): Promise<string[]> => {
    const mergedOptions: Required<DirectoryListOptions> = {
      ...DEFAULT_DIRECTORY_LIST_OPTIONS,
      ...options
    }

    const resolvedPath = path.resolve(dirPath)

    const stat = await fs.promises.stat(resolvedPath).catch((error) => {
      logger.error(`[IPC - Error] Failed to access directory: ${resolvedPath}`, error as Error)
      throw error
    })

    if (!stat.isDirectory()) {
      throw new Error(`Path is not a directory: ${resolvedPath}`)
    }

    // Use ripgrep for file listing with relevance-based sorting
    if (!getRipgrepBinaryPath()) {
      throw new Error('Ripgrep binary not available')
    }

    return await this.listDirectoryWithRipgrep(resolvedPath, mergedOptions)
  }

  /**
   * Search directories by name pattern
   */
  private async searchDirectories(
    resolvedPath: string,
    options: Required<DirectoryListOptions>,
    currentDepth: number = 0
  ): Promise<string[]> {
    if (!options.includeDirectories) return []
    if (!options.recursive && currentDepth > 0) return []
    if (options.maxDepth > 0 && currentDepth >= options.maxDepth) return []

    const directories: string[] = []
    const excludedDirs = new Set([
      'node_modules',
      '.git',
      '.idea',
      '.vscode',
      'dist',
      'build',
      '.next',
      '.nuxt',
      'coverage',
      '.cache'
    ])

    try {
      const entries = await fs.promises.readdir(resolvedPath, { withFileTypes: true })
      const searchPatternLower = options.searchPattern.toLowerCase()

      for (const entry of entries) {
        if (!entry.isDirectory()) continue

        // Skip hidden directories unless explicitly included
        if (!options.includeHidden && entry.name.startsWith('.')) continue

        // Skip excluded directories
        if (excludedDirs.has(entry.name)) continue

        const fullPath = path.join(resolvedPath, entry.name).replace(/\\/g, '/')

        // Check if directory name matches search pattern
        if (options.searchPattern === '.' || entry.name.toLowerCase().includes(searchPatternLower)) {
          directories.push(fullPath)
        }

        // Recursively search subdirectories
        if (options.recursive && currentDepth < options.maxDepth) {
          const subDirs = await this.searchDirectories(fullPath, options, currentDepth + 1)
          directories.push(...subDirs)
        }
      }
    } catch (error) {
      logger.warn(`Failed to search directories in: ${resolvedPath}`, error as Error)
    }

    return directories
  }

  /**
   * Search files by filename pattern
   */
  private async searchByFilename(resolvedPath: string, options: Required<DirectoryListOptions>): Promise<string[]> {
    const files: string[] = []
    const directories: string[] = []

    // Search for files using ripgrep
    if (options.includeFiles) {
      const args: string[] = ['--files']

      // Handle hidden files
      if (!options.includeHidden) {
        args.push('--glob', '!.*')
      }

      // Use --iglob to let ripgrep filter filenames (case-insensitive)
      if (options.searchPattern && options.searchPattern !== '.') {
        args.push('--iglob', `*${options.searchPattern}*`)
      }

      // Exclude common hidden directories and large directories
      args.push('-g', '!**/node_modules/**')
      args.push('-g', '!**/.git/**')
      args.push('-g', '!**/.idea/**')
      args.push('-g', '!**/.vscode/**')
      args.push('-g', '!**/.DS_Store')
      args.push('-g', '!**/dist/**')
      args.push('-g', '!**/build/**')
      args.push('-g', '!**/.next/**')
      args.push('-g', '!**/.nuxt/**')
      args.push('-g', '!**/coverage/**')
      args.push('-g', '!**/.cache/**')

      // Handle max depth
      if (!options.recursive) {
        args.push('--max-depth', '1')
      } else if (options.maxDepth > 0) {
        args.push('--max-depth', options.maxDepth.toString())
      }

      // Add the directory path
      args.push(resolvedPath)

      const { exitCode, output } = await executeRipgrep(args)

      // Exit code 0 means files found, 1 means no files found (still success), 2+ means error
      if (exitCode >= 2) {
        throw new Error(`Ripgrep failed with exit code ${exitCode}: ${output}`)
      }

      // Parse ripgrep output (no need to filter by filename - ripgrep already did it)
      files.push(
        ...output
          .split('\n')
          .filter((line) => line.trim())
          .map((line) => line.replace(/\\/g, '/'))
      )
    }

    // Search for directories
    if (options.includeDirectories) {
      directories.push(...(await this.searchDirectories(resolvedPath, options)))
    }

    // Combine and sort: directories first (alphabetically), then files (alphabetically)
    const sortedDirectories = directories.sort((a, b) => {
      const aName = path.basename(a)
      const bName = path.basename(b)
      return aName.localeCompare(bName)
    })

    const sortedFiles = files.sort((a, b) => {
      const aName = path.basename(a)
      const bName = path.basename(b)
      return aName.localeCompare(bName)
    })

    return [...sortedDirectories, ...sortedFiles].slice(0, options.maxEntries)
  }

  /**
   * Fuzzy match: checks if all characters in query appear in text in order (case-insensitive)
   * Example: "updater" matches "packages/update/src/node/updateController.ts"
   */
  private isFuzzyMatch(text: string, query: string): boolean {
    let i = 0 // text index
    let j = 0 // query index
    const textLower = text.toLowerCase()
    const queryLower = query.toLowerCase()

    while (i < textLower.length && j < queryLower.length) {
      if (textLower[i] === queryLower[j]) {
        j++
      }
      i++
    }
    return j === queryLower.length
  }

  /**
   * Scoring constants for fuzzy match relevance ranking
   * Higher values = higher priority in search results
   */
  private static readonly SCORE_SEGMENT_MATCH = 60 // Per path segment that matches query
  private static readonly SCORE_FILENAME_CONTAINS = 80 // Filename contains exact query substring
  private static readonly SCORE_FILENAME_STARTS = 100 // Filename starts with query (highest priority)
  private static readonly SCORE_CONSECUTIVE_CHAR = 15 // Per consecutive character match
  private static readonly SCORE_WORD_BOUNDARY = 20 // Query matches start of a word
  private static readonly PATH_LENGTH_PENALTY_FACTOR = 4 // Logarithmic penalty multiplier for longer paths

  /**
   * Calculate fuzzy match score (higher is better)
   * Scoring factors:
   * - Consecutive character matches (bonus)
   * - Match at word boundaries (bonus)
   * - Shorter path length (bonus)
   * - Match in filename vs directory (bonus)
   */
  private getFuzzyMatchScore(filePath: string, query: string): number {
    const pathLower = filePath.toLowerCase()
    const queryLower = query.toLowerCase()
    const fileName = filePath.split('/').pop() || ''
    const fileNameLower = fileName.toLowerCase()

    let score = 0

    // Count how many times query-related words appear in path segments
    const pathSegments = pathLower.split(/[/\\]/)
    let segmentMatchCount = 0
    for (const segment of pathSegments) {
      if (this.isFuzzyMatch(segment, queryLower)) {
        segmentMatchCount++
      }
    }
    score += segmentMatchCount * FileStorage.SCORE_SEGMENT_MATCH

    // Bonus for filename starting with query (stronger than generic "contains")
    if (fileNameLower.startsWith(queryLower)) {
      score += FileStorage.SCORE_FILENAME_STARTS
    } else if (fileNameLower.includes(queryLower)) {
      // Bonus for exact substring match in filename (e.g., "updater" in "RCUpdater.js")
      score += FileStorage.SCORE_FILENAME_CONTAINS
    }

    // Calculate consecutive match bonus
    let i = 0
    let j = 0
    let consecutiveCount = 0
    let maxConsecutive = 0

    while (i < pathLower.length && j < queryLower.length) {
      if (pathLower[i] === queryLower[j]) {
        consecutiveCount++
        maxConsecutive = Math.max(maxConsecutive, consecutiveCount)
        j++
      } else {
        consecutiveCount = 0
      }
      i++
    }
    score += maxConsecutive * FileStorage.SCORE_CONSECUTIVE_CHAR

    // Bonus for word boundary matches (e.g., "upd" matches start of "update")
    // Only count once to avoid inflating scores for paths with repeated patterns
    const boundaryPrefix = queryLower.slice(0, Math.min(3, queryLower.length))
    const words = pathLower.split(/[/\\._-]/)
    for (const word of words) {
      if (word.startsWith(boundaryPrefix)) {
        score += FileStorage.SCORE_WORD_BOUNDARY
        break
      }
    }

    // Penalty for longer paths (prefer shorter, more specific matches)
    // Use logarithmic scaling to prevent long paths from dominating the score
    // A 50-char path gets ~-16 penalty, 100-char gets ~-18, 200-char gets ~-21
    score -= Math.log(filePath.length + 1) * FileStorage.PATH_LENGTH_PENALTY_FACTOR

    return score
  }

  /**
   * Convert query to glob pattern for ripgrep pre-filtering
   * e.g., "updater" -> "*u*p*d*a*t*e*r*"
   */
  private queryToGlobPattern(query: string): string {
    // Escape special glob characters (including ! for negation)
    const escaped = query.replace(/[[\]{}()*+?.,\\^$|#!]/g, '\\$&')
    // Convert to fuzzy glob: each char separated by *
    return '*' + escaped.split('').join('*') + '*'
  }

  /**
   * Greedy substring match: check if all characters in query can be matched
   * by finding consecutive substrings in text (not necessarily single chars)
   * e.g., "updatercontroller" matches "updateController" by:
   *   "update" + "r" (from Controller) + "controller"
   */
  private isGreedySubstringMatch(text: string, query: string): boolean {
    const textLower = text.toLowerCase()
    const queryLower = query.toLowerCase()

    let queryIndex = 0
    let searchStart = 0

    while (queryIndex < queryLower.length) {
      // Try to find the longest matching substring starting at queryIndex
      let bestMatchLen = 0
      let bestMatchPos = -1

      for (let len = queryLower.length - queryIndex; len >= 1; len--) {
        const substr = queryLower.slice(queryIndex, queryIndex + len)
        const foundAt = textLower.indexOf(substr, searchStart)
        if (foundAt !== -1) {
          bestMatchLen = len
          bestMatchPos = foundAt
          break // Found longest possible match
        }
      }

      if (bestMatchLen === 0) {
        // No substring match found, query cannot be matched
        return false
      }

      queryIndex += bestMatchLen
      searchStart = bestMatchPos + bestMatchLen
    }

    return true
  }

  /**
   * Calculate greedy substring match score (higher is better)
   * Rewards: fewer match fragments, shorter match span, matches in filename
   */
  private getGreedyMatchScore(filePath: string, query: string): number {
    const textLower = filePath.toLowerCase()
    const queryLower = query.toLowerCase()
    const fileName = filePath.split('/').pop() || ''
    const fileNameLower = fileName.toLowerCase()

    let queryIndex = 0
    let searchStart = 0
    let fragmentCount = 0
    let firstMatchPos = -1
    let lastMatchEnd = 0

    while (queryIndex < queryLower.length) {
      let bestMatchLen = 0
      let bestMatchPos = -1

      for (let len = queryLower.length - queryIndex; len >= 1; len--) {
        const substr = queryLower.slice(queryIndex, queryIndex + len)
        const foundAt = textLower.indexOf(substr, searchStart)
        if (foundAt !== -1) {
          bestMatchLen = len
          bestMatchPos = foundAt
          break
        }
      }

      if (bestMatchLen === 0) {
        return -Infinity // No match
      }

      fragmentCount++
      if (firstMatchPos === -1) firstMatchPos = bestMatchPos
      lastMatchEnd = bestMatchPos + bestMatchLen
      queryIndex += bestMatchLen
      searchStart = lastMatchEnd
    }

    const matchSpan = lastMatchEnd - firstMatchPos
    let score = 0

    // Fewer fragments = better (single continuous match is best)
    // Max bonus when fragmentCount=1, decreases as fragments increase
    score += Math.max(0, 100 - (fragmentCount - 1) * 30)

    // Shorter span relative to query length = better (tighter match)
    // Perfect match: span equals query length
    const spanRatio = queryLower.length / matchSpan
    score += spanRatio * 50

    // Bonus for match in filename
    if (this.isGreedySubstringMatch(fileNameLower, queryLower)) {
      score += 80
    }

    // Penalty for longer paths
    score -= Math.log(filePath.length + 1) * 4

    return score
  }

  /**
   * Build common ripgrep arguments for file listing
   */
  private buildRipgrepBaseArgs(options: Required<DirectoryListOptions>, resolvedPath: string): string[] {
    const args: string[] = ['--files']

    // Handle hidden files
    if (!options.includeHidden) {
      args.push('--glob', '!.*')
    }

    // Exclude common hidden directories and large directories
    args.push('-g', '!**/node_modules/**')
    args.push('-g', '!**/.git/**')
    args.push('-g', '!**/.idea/**')
    args.push('-g', '!**/.vscode/**')
    args.push('-g', '!**/.DS_Store')
    args.push('-g', '!**/dist/**')
    args.push('-g', '!**/build/**')
    args.push('-g', '!**/.next/**')
    args.push('-g', '!**/.nuxt/**')
    args.push('-g', '!**/coverage/**')
    args.push('-g', '!**/.cache/**')

    // Handle max depth
    if (!options.recursive) {
      args.push('--max-depth', '1')
    } else if (options.maxDepth > 0) {
      args.push('--max-depth', options.maxDepth.toString())
    }

    args.push(resolvedPath)

    return args
  }

  private async listDirectoryWithRipgrep(
    resolvedPath: string,
    options: Required<DirectoryListOptions>
  ): Promise<string[]> {
    // Fuzzy search mode: use ripgrep glob for pre-filtering, then score in JS
    if (options.fuzzy && options.searchPattern && options.searchPattern !== '.') {
      const args = this.buildRipgrepBaseArgs(options, resolvedPath)

      // Insert glob pattern before the path (last element)
      const globPattern = this.queryToGlobPattern(options.searchPattern)
      args.splice(args.length - 1, 0, '--iglob', globPattern)

      const { exitCode, output } = await executeRipgrep(args)

      if (exitCode >= 2) {
        throw new Error(`Ripgrep failed with exit code ${exitCode}: ${output}`)
      }

      const filteredFiles = output
        .split('\n')
        .filter((line) => line.trim())
        .map((line) => line.replace(/\\/g, '/'))

      // If fuzzy glob found results, validate fuzzy match, sort and return
      if (filteredFiles.length > 0) {
        return filteredFiles
          .filter((file) => this.isFuzzyMatch(file, options.searchPattern))
          .map((file) => ({ file, score: this.getFuzzyMatchScore(file, options.searchPattern) }))
          .sort((a, b) => b.score - a.score)
          .slice(0, options.maxEntries)
          .map((item) => item.file)
      }

      // Fallback: if no results, try greedy substring match on all files
      logger.debug('Fuzzy glob returned no results, falling back to greedy substring match')
      const fallbackArgs = this.buildRipgrepBaseArgs(options, resolvedPath)

      const fallbackResult = await executeRipgrep(fallbackArgs)

      if (fallbackResult.exitCode >= 2) {
        return []
      }

      const allFiles = fallbackResult.output
        .split('\n')
        .filter((line) => line.trim())
        .map((line) => line.replace(/\\/g, '/'))

      const greedyMatched = allFiles.filter((file) => this.isGreedySubstringMatch(file, options.searchPattern))

      return greedyMatched
        .map((file) => ({ file, score: this.getGreedyMatchScore(file, options.searchPattern) }))
        .sort((a, b) => b.score - a.score)
        .slice(0, options.maxEntries)
        .map((item) => item.file)
    }

    // Fallback: search by filename only (non-fuzzy mode)
    logger.debug('Searching by filename pattern', { pattern: options.searchPattern, path: resolvedPath })
    const filenameResults = await this.searchByFilename(resolvedPath, options)

    logger.debug('Found matches by filename', { count: filenameResults.length })
    return filenameResults.slice(0, options.maxEntries)
  }

  public validateNotesDirectory = async (_: Electron.IpcMainInvokeEvent, dirPath: string): Promise<boolean> => {
    try {
      if (!dirPath || typeof dirPath !== 'string') {
        return false
      }

      // Normalize path
      const normalizedPath = path.resolve(dirPath)

      // Check if directory exists
      if (!fs.existsSync(normalizedPath)) {
        return false
      }

      // Check if it's actually a directory
      const stats = fs.statSync(normalizedPath)
      if (!stats.isDirectory()) {
        return false
      }

      // Get app paths to prevent selection of restricted directories
      const appDataPath = path.resolve(process.env.APPDATA || path.join(require('os').homedir(), '.config'))
      const filesDir = path.resolve(getFilesDir())
      const currentNotesDir = path.resolve(getNotesDir())

      // Prevent selecting app data directories
      if (
        normalizedPath.startsWith(filesDir) ||
        normalizedPath.startsWith(appDataPath) ||
        normalizedPath === currentNotesDir
      ) {
        logger.warn(`Invalid directory selection: ${normalizedPath} (app data directory)`)
        return false
      }

      // Prevent selecting system root directories
      const isSystemRoot =
        process.platform === 'win32'
          ? /^[a-zA-Z]:[\\/]?$/.test(normalizedPath)
          : normalizedPath === '/' ||
            normalizedPath === '/usr' ||
            normalizedPath === '/etc' ||
            normalizedPath === '/System'

      if (isSystemRoot) {
        logger.warn(`Invalid directory selection: ${normalizedPath} (system root directory)`)
        return false
      }

      // Check write permissions
      try {
        fs.accessSync(normalizedPath, fs.constants.W_OK)
      } catch (error) {
        logger.warn(`Directory not writable: ${normalizedPath}`)
        return false
      }

      return true
    } catch (error) {
      logger.error('Failed to validate notes directory:', error as Error)
      return false
    }
  }

  public save = async (
    _: Electron.IpcMainInvokeEvent,
    fileName: string,
    content: string,
    options?: SaveDialogOptions
  ): Promise<string> => {
    try {
      const result: SaveDialogReturnValue = await dialog.showSaveDialog({
        title: t('dialog.save_file'),
        defaultPath: fileName,
        ...options
      })

      if (result.canceled) {
        return Promise.reject(new Error('User canceled the save dialog'))
      }

      if (!result.canceled && result.filePath) {
        writeFileSync(result.filePath, content, { encoding: 'utf-8' })
      }

      return result.filePath
    } catch (err: any) {
      logger.error('[IPC - Error] An error occurred saving the file:', err as Error)
      return Promise.reject('An error occurred saving the file: ' + err?.message)
    }
  }

  public saveDiagnosticPackage = async (
    _: Electron.IpcMainInvokeEvent,
    fileName: string,
    files: DiagnosticPackageFile[],
    options?: SaveDialogOptions
  ): Promise<string> => {
    try {
      const result: SaveDialogReturnValue = await dialog.showSaveDialog({
        title: t('dialog.save_file'),
        defaultPath: fileName.endsWith('.zip') ? fileName : `${fileName}.zip`,
        filters: [{ name: 'ZIP', extensions: ['zip'] }],
        ...options
      })

      if (result.canceled || !result.filePath) {
        return Promise.reject(new Error(SAVE_DIALOG_CANCELED))
      }

      await fs.promises.writeFile(result.filePath, buildDiagnosticArchive(files))
      return result.filePath
    } catch (err: any) {
      if (err?.message === SAVE_DIALOG_CANCELED) {
        return Promise.reject(SAVE_DIALOG_CANCELED)
      }

      logger.error('[IPC - Error] An error occurred saving diagnostic package:', err as Error)
      return Promise.reject('An error occurred saving diagnostic package: ' + err?.message)
    }
  }

  public saveImage = async (_: Electron.IpcMainInvokeEvent, name: string, data: string): Promise<boolean> => {
    try {
      const filePath = dialog.showSaveDialogSync({
        defaultPath: `${name}.png`,
        filters: [{ name: t('dialog.png_image'), extensions: ['png'] }]
      })

      if (filePath) {
        const parseResult = parseDataUrl(data)
        fs.writeFileSync(filePath, parseResult?.data ?? data, 'base64')
        return true
      }
    } catch (error) {
      logger.error('[IPC - Error] An error occurred saving the image:', error as Error)
    }
    return false
  }

  public selectFolder = async (_: Electron.IpcMainInvokeEvent, options: OpenDialogOptions): Promise<string | null> => {
    try {
      const result: OpenDialogReturnValue = await dialog.showOpenDialog({
        title: t('dialog.select_folder'),
        properties: ['openDirectory'],
        ...options
      })

      if (!result.canceled && result.filePaths.length > 0) {
        return result.filePaths[0]
      }

      return null
    } catch (err) {
      logger.error('[IPC - Error] An error occurred selecting the folder:', err as Error)
      return null
    }
  }

  public downloadFile = async (
    _: Electron.IpcMainInvokeEvent,
    url: string,
    isUseContentType?: boolean
  ): Promise<FileMetadata> => {
    try {
      const response = await net.fetch(url)
      if (!response.ok) {
        throw new Error(`HTTP error! status: ${response.status}`)
      }

      // 尝试从Content-Disposition获取文件名
      const contentDisposition = response.headers.get('Content-Disposition')
      let filename = 'download'

      if (contentDisposition) {
        const filenameMatch = contentDisposition.match(/filename="?(.+)"?/i)
        if (filenameMatch) {
          filename = filenameMatch[1]
        }
      }

      // 如果URL中有文件名，使用URL中的文件名
      const urlFilename = url.split('/').pop()?.split('?')[0]
      if (urlFilename && urlFilename.includes('.')) {
        filename = urlFilename
      }

      // 如果文件名没有后缀，根据Content-Type添加后缀
      if (isUseContentType || !filename.includes('.')) {
        const contentType = response.headers.get('Content-Type')
        const ext = this.getExtensionFromMimeType(contentType)
        filename += ext
      }

      const uuid = uuidv4()
      const ext = path.extname(filename)
      const destPath = path.join(this.storageDir, uuid + ext)

      // 将响应内容写入文件
      const buffer = Buffer.from(await response.arrayBuffer())
      await fs.promises.writeFile(destPath, buffer)

      const stats = await fs.promises.stat(destPath)
      const fileType = await this.getFileType(destPath)

      return {
        id: uuid,
        origin_name: filename,
        name: uuid + ext,
        path: destPath,
        created_at: stats.birthtime.toISOString(),
        size: stats.size,
        ext: ext,
        type: fileType,
        count: 1
      }
    } catch (error) {
      logger.error('Download file error:', error as Error)
      throw error
    }
  }

  private getExtensionFromMimeType(mimeType: string | null): string {
    if (!mimeType) return '.bin'

    const mimeToExtension: { [key: string]: string } = {
      'image/jpeg': '.jpg',
      'image/png': '.png',
      'image/gif': '.gif',
      'image/webp': '.webp',
      'image/bmp': '.bmp',
      'application/pdf': '.pdf',
      'text/plain': '.txt',
      'application/msword': '.doc',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
      'application/zip': '.zip',
      'application/x-zip-compressed': '.zip',
      'application/octet-stream': '.bin'
    }

    return mimeToExtension[mimeType] || '.bin'
  }

  // @TraceProperty({ spanName: 'copyFile', tag: 'FileStorage' })
  public copyFile = async (_: Electron.IpcMainInvokeEvent, id: string, destPath: string): Promise<void> => {
    try {
      const sourcePath = this.getStoredFilePath(id)

      // 确保目标目录存在
      const destDir = path.dirname(destPath)
      if (!fs.existsSync(destDir)) {
        await fs.promises.mkdir(destDir, { recursive: true })
      }

      // 复制文件
      await fs.promises.copyFile(sourcePath, destPath)
      logger.debug(`File copied successfully: ${sourcePath} to ${destPath}`)
    } catch (error) {
      logger.error('Copy file failed:', error as Error)
      throw error
    }
  }

  /** Copies a stored file into the validated workspace of one Agent message. */
  public copyFileToAgentAttachment = async (
    event: Electron.IpcMainInvokeEvent,
    id: string,
    workspace: string,
    sessionId: string,
    messageId: string,
    fileName: string,
    lease?: ScopeLease
  ): Promise<string> => {
    const safeFileName = validateAgentAttachmentFileName(fileName)
    const source = this.getStoredFilePath(id)
    if (isMediaExtension(path.extname(safeFileName)) && (await fs.promises.stat(source)).size > AGENT_MEDIA_MAX_BYTES)
      throw new Error(t('new_assistant.media_attachment.too_large').replace('{{name}}', () => safeFileName))
    const attachmentDir = await ensureAgentAttachmentDirectory(workspace, sessionId, messageId)
    const destination = path.join(attachmentDir, safeFileName)
    const tmp = path.join(attachmentDir, newCopyId() + '.tmp')
    await fs.promises.copyFile(source, tmp, fs.constants.COPYFILE_EXCL)
    try {
      await fs.promises.rename(tmp, destination)
    } finally {
      await fs.promises.rm(tmp, { force: true })
    }
    if (lease && /\.(png|jpe?g|webp)$/i.test(destination))
      await registerReferenceCopy(event.sender.id, lease, messageId, id, source, destination).catch(() => undefined)
    await recordVisionAttachment(sessionId, destination).catch(() => undefined)
    logger.debug(`Agent attachment copied successfully: ${id} to ${destination}`)
    return destination
  }

  public writeFileWithId = async (_: Electron.IpcMainInvokeEvent, id: string, content: string): Promise<void> => {
    try {
      const filePath = this.getStoredFilePath(id)
      logger.debug(`Writing file: ${filePath}`)

      // 确保目录存在
      if (!fs.existsSync(this.storageDir)) {
        logger.debug(`Creating storage directory: ${this.storageDir}`)
        fs.mkdirSync(this.storageDir, { recursive: true })
      }

      await fs.promises.writeFile(filePath, content, 'utf8')
      logger.debug(`File written successfully: ${filePath}`)
    } catch (error) {
      logger.error('Failed to write file:', error as Error)
      throw error
    }
  }

  public startFileWatcher = async (
    event: Electron.IpcMainInvokeEvent,
    dirPath: string,
    config?: FileWatcherConfig
  ): Promise<void> => {
    try {
      this.watcherConfig = { ...DEFAULT_WATCHER_CONFIG, ...config }

      if (!dirPath?.trim()) {
        throw new Error('Directory path is required')
      }

      const normalizedPath = path.resolve(dirPath.trim())

      if (!fs.existsSync(normalizedPath)) {
        throw new Error(`Directory does not exist: ${normalizedPath}`)
      }

      const stats = fs.statSync(normalizedPath)
      if (!stats.isDirectory()) {
        throw new Error(`Path is not a directory: ${normalizedPath}`)
      }

      if (this.currentWatchPath === normalizedPath && this.watcher) {
        this.watcherSender = event.sender
        logger.debug('Already watching directory, updated sender', { path: normalizedPath })
        return
      }

      await this.stopFileWatcher()

      logger.info('Starting file watcher', {
        path: normalizedPath,
        config: {
          extensions: this.watcherConfig.watchExtensions,
          debounceMs: this.watcherConfig.debounceMs,
          maxDepth: this.watcherConfig.maxDepth
        }
      })

      this.currentWatchPath = normalizedPath
      this.watcherSender = event.sender

      const watchOptions = {
        ignored: this.watcherConfig.ignoredPatterns,
        persistent: true,
        ignoreInitial: true,
        depth: this.watcherConfig.maxDepth,
        usePolling: this.watcherConfig.usePolling,
        awaitWriteFinish: {
          stabilityThreshold: this.watcherConfig.stabilityThreshold,
          pollInterval: 100
        },
        alwaysStat: false,
        atomic: true
      }

      this.watcher = chokidar.watch(normalizedPath, watchOptions)

      const handleChange = this.createChangeHandler()

      this.watcher
        .on('add', (filePath: string) => handleChange('add', filePath))
        .on('unlink', (filePath: string) => handleChange('unlink', filePath))
        .on('addDir', (dirPath: string) => handleChange('addDir', dirPath))
        .on('unlinkDir', (dirPath: string) => handleChange('unlinkDir', dirPath))
        .on('error', (error: unknown) => {
          logger.error('File watcher error', { error: error as Error, path: normalizedPath })
          if (this.watcherConfig.retryOnError) {
            this.handleWatcherError(error as Error)
          }
        })
        .on('ready', () => {
          logger.debug('File watcher ready', { path: normalizedPath })
        })

      logger.info('File watcher started successfully')
    } catch (error) {
      logger.error('Failed to start file watcher', error as Error)
      this.cleanup()
      throw error
    }
  }

  private createChangeHandler() {
    return (eventType: string, filePath: string) => {
      // Skip processing if watcher is paused
      if (this.isPaused) {
        logger.debug('File change ignored (watcher paused)', { eventType, filePath })
        return
      }

      if (!this.shouldWatchFile(filePath, eventType)) {
        return
      }

      logger.debug('File change detected', { eventType, filePath, path: this.currentWatchPath })

      // 对于目录操作，立即触发同步，不使用防抖
      if (eventType === 'addDir' || eventType === 'unlinkDir') {
        logger.debug('Directory operation detected, triggering immediate sync', { eventType, filePath })
        this.notifyChange(eventType, filePath)
        return
      }

      // 对于文件操作，使用防抖机制
      if (this.debounceTimer) {
        clearTimeout(this.debounceTimer)
      }

      this.debounceTimer = setTimeout(() => {
        this.notifyChange(eventType, filePath)
        this.debounceTimer = undefined
      }, this.watcherConfig.debounceMs)
    }
  }

  private shouldWatchFile(filePath: string, eventType: string): boolean {
    if (eventType.includes('Dir')) {
      return true
    }

    const ext = path.extname(filePath).toLowerCase()
    return this.watcherConfig.watchExtensions.includes(ext)
  }

  private notifyChange(eventType: string, filePath: string) {
    try {
      if (!this.watcherSender || this.watcherSender.isDestroyed()) {
        logger.warn('Sender destroyed, stopping watcher')
        void this.stopFileWatcher()
        return
      }

      logger.debug('Sending file change event', {
        eventType,
        filePath,
        channel: this.watcherConfig.eventChannel,
        senderExists: !!this.watcherSender,
        senderDestroyed: this.watcherSender.isDestroyed()
      })
      this.watcherSender.send(this.watcherConfig.eventChannel, {
        eventType,
        filePath,
        watchPath: this.currentWatchPath
      })
      logger.debug('File change event sent successfully')
    } catch (error) {
      logger.error('Failed to send notification', error as Error)
    }
  }

  private handleWatcherError(error: Error) {
    const retryableErrors = ['EMFILE', 'ENFILE', 'ENOSPC']
    const isRetryable = retryableErrors.some((code) => error.message.includes(code))

    if (isRetryable && this.currentWatchPath && this.watcherSender && !this.watcherSender.isDestroyed()) {
      logger.warn('Attempting restart due to recoverable error', { error: error.message })

      setTimeout(async () => {
        try {
          if (this.currentWatchPath && this.watcherSender && !this.watcherSender.isDestroyed()) {
            const mockEvent = { sender: this.watcherSender } as Electron.IpcMainInvokeEvent
            await this.startFileWatcher(mockEvent, this.currentWatchPath, this.watcherConfig)
          }
        } catch (retryError) {
          logger.error('Restart failed', retryError as Error)
        }
      }, this.watcherConfig.retryDelayMs)
    }
  }

  private cleanup() {
    this.currentWatchPath = undefined
    this.watcherSender = undefined
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer)
      this.debounceTimer = undefined
    }
  }

  public stopFileWatcher = async (): Promise<void> => {
    try {
      if (this.watcher) {
        logger.info('Stopping file watcher', { path: this.currentWatchPath })
        await this.watcher.close()
        this.watcher = undefined
        logger.debug('File watcher stopped')
      }
      this.cleanup()
    } catch (error) {
      logger.error('Failed to stop file watcher', error as Error)
      this.watcher = undefined
      this.cleanup()
    }
  }

  public getWatcherStatus(): { isActive: boolean; watchPath?: string; hasValidSender: boolean } {
    return {
      isActive: !!this.watcher,
      watchPath: this.currentWatchPath,
      hasValidSender: !!this.watcherSender && !this.watcherSender.isDestroyed()
    }
  }

  public getFilePathById(file: FileMetadata): string {
    return this.getStoredFilePath(file.id + file.ext)
  }

  public isTextFile = async (_: Electron.IpcMainInvokeEvent, filePath: string): Promise<boolean> => {
    return this._isTextFile(filePath)
  }

  private _isTextFile = async (filePath: string): Promise<boolean> => {
    if (isSpatialModelExtension(path.extname(filePath))) return false
    try {
      const isBinary = await isBinaryFile(filePath)
      if (isBinary) {
        return false
      }

      const length = 8 * KB
      const fileHandle = await fs.promises.open(filePath, 'r')
      const buffer = Buffer.alloc(length)
      const { bytesRead } = await fileHandle.read(buffer, 0, length, 0)
      await fileHandle.close()

      const sampleBuffer = buffer.subarray(0, bytesRead)
      const matches = chardet.analyse(sampleBuffer)

      // 如果检测到的编码置信度较高，认为是文本文件
      if (matches.length > 0 && matches[0].confidence > 0.8) {
        return true
      }

      return false
    } catch (error) {
      logger.error('Failed to check if file is text:', error as Error)
      return false
    }
  }

  public isDirectory = async (_: Electron.IpcMainInvokeEvent, filePath: string): Promise<boolean> => {
    try {
      const stat = await fs.promises.stat(filePath)
      return stat.isDirectory()
    } catch {
      return false
    }
  }

  public showInFolder = async (_: Electron.IpcMainInvokeEvent, path: string): Promise<void> => {
    if (!fs.existsSync(path)) {
      const msg = `File or folder does not exist: ${path}`
      logger.error(msg)
      throw new Error(msg)
    }
    try {
      shell.showItemInFolder(path)
    } catch (error) {
      logger.error('Failed to show item in folder:', error as Error)
    }
  }

  /**
   * Batch upload markdown files from native File objects
   * This handles all I/O operations in the Main process to avoid blocking Renderer
   */
  public batchUploadMarkdownFiles = async (
    _: Electron.IpcMainInvokeEvent,
    filePaths: string[],
    targetPath: string
  ): Promise<{
    fileCount: number
    folderCount: number
    skippedFiles: number
  }> => {
    try {
      logger.info('Starting batch upload', { fileCount: filePaths.length, targetPath })

      const basePath = path.resolve(targetPath)
      const MARKDOWN_EXTS = ['.md', '.markdown']

      // Filter markdown files
      const markdownFiles = filePaths.filter((filePath) => {
        const ext = path.extname(filePath).toLowerCase()
        return MARKDOWN_EXTS.includes(ext)
      })

      const skippedFiles = filePaths.length - markdownFiles.length

      if (markdownFiles.length === 0) {
        return { fileCount: 0, folderCount: 0, skippedFiles }
      }

      // Collect unique folders needed
      const foldersSet = new Set<string>()
      const fileOperations: Array<{ sourcePath: string; targetPath: string }> = []

      for (const filePath of markdownFiles) {
        try {
          // Get relative path if file is from a directory upload
          const fileName = path.basename(filePath)
          const relativePath = path.dirname(filePath)

          // Determine target directory structure
          let targetDir = basePath
          const folderParts: string[] = []

          // Extract folder structure from file path for nested uploads
          // This is a simplified version - in real scenario we'd need the original directory structure
          if (relativePath && relativePath !== '.') {
            const parts = relativePath.split(path.sep)
            // Get the last few parts that represent the folder structure within upload
            const relevantParts = parts.slice(Math.max(0, parts.length - 3))
            folderParts.push(...relevantParts)
          }

          // Build target directory path
          for (const part of folderParts) {
            targetDir = path.join(targetDir, part)
            foldersSet.add(targetDir)
          }

          // Determine final file name
          const nameWithoutExt = fileName.endsWith('.md')
            ? fileName.slice(0, -3)
            : fileName.endsWith('.markdown')
              ? fileName.slice(0, -9)
              : fileName

          const { safeName } = await this.fileNameGuard(_, targetDir, nameWithoutExt, true)
          const finalPath = path.join(targetDir, safeName + '.md')

          fileOperations.push({ sourcePath: filePath, targetPath: finalPath })
        } catch (error) {
          logger.error('Failed to prepare file operation:', error as Error, { filePath })
        }
      }

      // Create folders in order (shallow to deep)
      const sortedFolders = Array.from(foldersSet).sort((a, b) => a.length - b.length)
      for (const folder of sortedFolders) {
        try {
          if (!fs.existsSync(folder)) {
            await fs.promises.mkdir(folder, { recursive: true })
          }
        } catch (error) {
          logger.debug('Folder already exists or creation failed', { folder, error: (error as Error).message })
        }
      }

      // Process files in batches
      const BATCH_SIZE = 10 // Higher batch size since we're in Main process
      let successCount = 0

      for (let i = 0; i < fileOperations.length; i += BATCH_SIZE) {
        const batch = fileOperations.slice(i, i + BATCH_SIZE)

        const results = await Promise.allSettled(
          batch.map(async (op) => {
            // Read from source and write to target in Main process
            const content = await fs.promises.readFile(op.sourcePath, 'utf-8')
            await fs.promises.writeFile(op.targetPath, content, 'utf-8')
            return true
          })
        )

        results.forEach((result, index) => {
          if (result.status === 'fulfilled') {
            successCount++
          } else {
            logger.error('Failed to upload file:', result.reason, {
              file: batch[index].sourcePath
            })
          }
        })
      }

      logger.info('Batch upload completed', {
        successCount,
        folderCount: foldersSet.size,
        skippedFiles
      })

      return {
        fileCount: successCount,
        folderCount: foldersSet.size,
        skippedFiles
      }
    } catch (error) {
      logger.error('Batch upload failed:', error as Error)
      throw error
    }
  }

  /**
   * Pause file watcher to prevent events during batch operations
   */
  public pauseFileWatcher = async (): Promise<void> => {
    if (this.watcher) {
      logger.debug('Pausing file watcher')
      this.isPaused = true
      // Clear any pending debounced notifications
      if (this.debounceTimer) {
        clearTimeout(this.debounceTimer)
        this.debounceTimer = undefined
      }
    }
  }

  /**
   * Resume file watcher and trigger a refresh
   */
  public resumeFileWatcher = async (): Promise<void> => {
    if (this.watcher && this.currentWatchPath) {
      logger.debug('Resuming file watcher')
      this.isPaused = false
      // Send a synthetic refresh event to trigger tree reload
      this.notifyChange('refresh', this.currentWatchPath)
    }
  }
}

export const fileStorage = new FileStorage()

export async function createChatThumbnail(source: string | Buffer): Promise<string> {
  const { default: sharp } = await import('sharp')
  const image = sharp(source, { limitInputPixels: 50_000_000 }).autoOrient()
  const bytes = await image
    .resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true })
    .flatten({ background: '#fff' })
    .webp({ quality: 82 })
    .toBuffer()
  if (bytes.length > 2 * MB) throw new Error('Visual thumbnail exceeds size budget')
  return bytes.toString('base64')
}
