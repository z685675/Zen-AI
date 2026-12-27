import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'

import { loggerService } from '@logger'
import { managedPythonService } from '@main/services/python/ManagedPythonService'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { CallToolRequestSchema, ErrorCode, ListToolsRequestSchema, McpError } from '@modelcontextprotocol/sdk/types.js'
import { createAssistantToolFailure } from '@shared/agents/toolFailure'
import { diagnosticText } from '@shared/diagnostics'
import { app } from 'electron'

import { loadImageAssets, validateImageAssetUsage } from './assistantAssets'
import { notifyDelivery } from './assistantDelivery'
import { type PresentedOutputVerification, verifyPresentedOutput } from './assistantDeliveryValidation'
import { diagnostics } from './assistantDiagnostics'
import { resolveDocumentStyle } from './assistantDocumentStyles'
import { writeAssistantOutput } from './assistantFileSafety'
import {
  buildHtmlPptxReference,
  callHtmlPptxTool,
  EXPORT_HTML_TO_PPTX_TOOL,
  isHtmlPptxTool,
  PREVIEW_HTML_SLIDES_TOOL
} from './assistantHtmlPptxTool'
import { PaperReadError } from './assistantLiterature'
import { assistantMediaTools, callAssistantMediaTool, getAssistantMediaTools } from './assistantMediaTools'
import {
  formatOcrPages,
  MAX_OCR_RESPONSE_CHARS,
  type OcrFileArgs,
  ocrImage,
  ocrPdf,
  SUPPORTED_OCR_IMAGE_EXTENSIONS
} from './assistantOcr'
import { type CreateFileArgs, createOutputBuffer, normalizeFormat, normalizeRows } from './assistantOutputBuilder'
import {
  DocxPageCountMismatchError,
  type GeneratedOutputVerification,
  verifyGeneratedOutput
} from './assistantOutputValidation'
import {
  analyzePptxBuffer,
  analyzePptxStyleReference,
  applyPptxReferenceFonts,
  comparePptxReferenceComposition,
  comparePptxReferenceDesignLanguage,
  isImageHeavyPptxReference,
  pptxReferenceSummary,
  type PptxStyleReferenceProfile,
  referenceBrandTheme
} from './assistantPptxReference'
import {
  createPptxFromTemplate,
  type PptxTemplateSummary,
  pptxTemplateSummary,
  profilePptxTemplateSlides
} from './assistantPptxTemplate'
import {
  normalizeSlides,
  validateNativeTemplateImageReplacements,
  validateReferenceImageDiversity
} from './assistantPptxXmlBuilder'
import {
  ASSISTANT_PRODUCT_TOOLS,
  type AssistantProductOptions,
  callAssistantProductTool,
  INSTALL_SKILL_TOOLS,
  PREFERENCE_TOOLS
} from './assistantProductTools'
import { READ_DOCUMENT_TOOL, readAssistantDocument } from './assistantReadDocument'
import {
  CREATE_FILE_TOOL,
  DIAGNOSE_TOOL,
  INSPECT_PPTX_TEMPLATE_TOOL,
  NAVIGATE_TOOL,
  OCR_FILE_TOOL,
  PRESENT_FILES_TOOL,
  PYTHON_EXECUTE_TOOL,
  VALIDATE_FILE_TOOL
} from './assistantToolSchemas'
import { reviewRule, startVisualReview } from './assistantVisualReview'
import { reviewOfflinePage } from './assistantWebReview'
import { staticSummaryWarning, WorkbookError } from './assistantXlsxValidation'

const logger = loggerService.withContext('MCPServer:Assistant')
// Allowed route prefixes to prevent arbitrary navigation
const ALLOWED_ROUTES = [
  '/settings/',
  '/agents',
  '/knowledge',
  '/openclaw',
  '/paintings',
  '/translate',
  '/files',
  '/notes',
  '/apps',
  '/code',
  '/store',
  '/launchpad',
  '/'
]

interface WorkbookPolicy {
  static_details_only?: boolean
}

class StaticSummaryError extends Error {
  constructor() {
    super('XLSX delivery validation failed. ' + staticSummaryWarning)
  }
}

function checkWorkbookPolicy(verification: GeneratedOutputVerification | undefined, args: WorkbookPolicy) {
  if (verification?.details.static_summary_without_formulas && args.static_details_only !== true)
    throw new StaticSummaryError()
}

interface PresentFilesArgs extends WorkbookPolicy {
  file_paths?: string[]
  paths?: string[]
  final?: boolean
}

interface ValidateFileArgs extends WorkbookPolicy {
  file_path?: string
  expected_pages?: number
  expected_slides?: number
  render_validation?: 'auto' | 'required' | 'skip'
}

interface PresentedFileResult extends Omit<PresentedOutputVerification, 'verification_scope'> {
  path: string
  kind?: 'directory'
  format: string
  size: number
  verification_scope: PresentedOutputVerification['verification_scope'] | 'directory-exists'
}

interface PythonExecuteArgs {
  packages?: string[]
  code?: string
  script_path?: string
  arguments?: string[]
  working_directory?: string
  timeout_ms?: number
}

class AssistantServer {
  public mcpServer: McpServer
  private allowedRoots: string[]

  constructor(
    allowedRoots: string[] = [],
    private readonly product?: AssistantProductOptions
  ) {
    this.allowedRoots = normalizeAllowedRoots(allowedRoots)
    this.mcpServer = new McpServer(
      {
        name: 'assistant',
        version: '1.0.0'
      },
      {
        capabilities: {
          tools: {}
        }
      }
    )
    this.setupHandlers()
  }

  private setupHandlers() {
    this.mcpServer.server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [
        NAVIGATE_TOOL,
        DIAGNOSE_TOOL,
        INSPECT_PPTX_TEMPLATE_TOOL,
        ...(this.product && !this.product.readOnly && process.env.ZEN_PPTX_HTML_ENGINE !== '0'
          ? [PREVIEW_HTML_SLIDES_TOOL, EXPORT_HTML_TO_PPTX_TOOL]
          : []),
        this.product
          ? {
              ...CREATE_FILE_TOOL,
              description:
                CREATE_FILE_TOOL.description +
                '\nExisting inputs and previous results are preserved by default: conflicting output names are numbered. Use the returned path. Editing an existing file via scripts instead requires prepare_file_copy first.',
              inputSchema: {
                ...CREATE_FILE_TOOL.inputSchema,
                properties: {
                  ...CREATE_FILE_TOOL.inputSchema.properties,
                  overwrite: {
                    type: 'boolean',
                    default: false,
                    description:
                      'Default false: save a new file, automatically numbering a conflicting name. Use the returned path, which may differ from file_path. True only for explicitly requested replacement; user confirmation and a verified retained backup are required, including in automatic mode.'
                  }
                }
              }
            }
          : CREATE_FILE_TOOL,
        ...(this.product?.readOnly ? [] : [PRESENT_FILES_TOOL]),
        VALIDATE_FILE_TOOL,
        this.product
          ? {
              ...PYTHON_EXECUTE_TOOL,
              description:
                PYTHON_EXECUTE_TOOL.description +
                '\nFor modifications to an existing document, first use prepare_file_copy, then read/write only the returned working_path. Runtime isolation is not a filesystem sandbox; do not write to originals or delete files.'
            }
          : PYTHON_EXECUTE_TOOL,
        this.product
          ? {
              ...OCR_FILE_TOOL,
              inputSchema: {
                ...OCR_FILE_TOOL.inputSchema,
                properties: {
                  ...OCR_FILE_TOOL.inputSchema.properties,
                  overwrite: {
                    type: 'boolean',
                    default: false,
                    description:
                      'Default false: save a new numbered output on name conflict. True requests a confirmed replacement with a verified retained backup. Use the returned output_path.'
                  }
                }
              }
            }
          : OCR_FILE_TOOL,
        ...(this.product && !this.product.readOnly && !this.product.allowedTools
          ? [
              ...getAssistantMediaTools(this.product.imageStudio),
              ...(this.product.skillAccess ? INSTALL_SKILL_TOOLS : []),
              ...(this.product.enablePreferences ? PREFERENCE_TOOLS : [])
            ]
          : []),
        ...(this.product ? [READ_DOCUMENT_TOOL, ...ASSISTANT_PRODUCT_TOOLS] : [])
      ]
        .filter((tool) => !this.product?.allowedTools || this.product.allowedTools.includes(tool.name))
        .map((tool) => {
          if (!['create_file', 'validate_file', 'present_files'].includes(tool.name)) return tool
          return {
            ...tool,
            inputSchema: {
              ...tool.inputSchema,
              properties: {
                ...tool.inputSchema.properties,
                static_details_only: {
                  type: 'boolean',
                  description:
                    'XLSX only. Set true only for explicitly requested static detail exports, never to bypass a failed formula.'
                }
              }
            }
          }
        })
    }))

    this.mcpServer.server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      const toolName = request.params.name
      const args = request.params.arguments ?? {}
      const turn = this.product?.signal
      const requestSignal = turn ? AbortSignal.any([turn, extra.signal]) : extra.signal
      const started = performance.now()
      let failed = false

      try {
        if (this.product?.allowedTools && !this.product.allowedTools.includes(toolName))
          throw new McpError(ErrorCode.MethodNotFound, 'Tool is not available in this entry profile')
        if (this.product?.allowedTools && args.overwrite === true)
          throw new Error('Background tasks cannot overwrite existing files')
        if (
          this.product?.readOnly &&
          (isHtmlPptxTool(toolName) ||
            (toolName === 'inspect_pptx_template' && args.render_reference_preview === true) ||
            [
              'create_file',
              'present_files',
              'ocr_file',
              'python_execute',
              'prepare_file_copy',
              'backup_file',
              'navigate'
            ].includes(toolName))
        )
          throw new Error('Plan mode does not permit mutating tools')
        if (this.product && assistantMediaTools.some((tool) => tool.name === toolName)) {
          if (this.product.readOnly || this.product.allowedTools)
            throw new Error('Media tools require interactive Build mode')
          if (!getAssistantMediaTools(this.product.imageStudio).some((tool) => tool.name === toolName))
            throw Error('Media tool unavailable')
          this.product.onStage?.(toolName, args)
          return await callAssistantMediaTool(toolName, args, this.product, extra.signal)
        }
        if (
          this.product &&
          [...ASSISTANT_PRODUCT_TOOLS, ...PREFERENCE_TOOLS, ...INSTALL_SKILL_TOOLS].some(
            (tool) => tool.name === toolName
          )
        ) {
          const result = await callAssistantProductTool(toolName, args, this.allowedRoots, this.product, extra.signal)
          return { content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }] }
        }
        this.product?.onStage?.(toolName, args)
        let result: CallToolResult
        switch (toolName) {
          case 'read_document': {
            if (!this.product) throw new McpError(ErrorCode.MethodNotFound, `Unknown tool: ${toolName}`)
            const document = await readAssistantDocument(
              args,
              (filePath) => this.resolveInputPath(filePath),
              requestSignal
            )
            result = { content: [{ type: 'text', text: JSON.stringify(document) }] }
            break
          }
          case 'navigate':
            result = await this.navigate(args as Record<string, string | Record<string, string> | undefined>)
            break
          case 'diagnose':
            result = await diagnostics.diagnose(args)
            break
          case 'inspect_pptx_template':
            result = await this.inspectPptxTemplate(args, extra.signal)
            break
          case 'preview_html_slides':
          case 'export_html_to_pptx':
            if (!this.product || process.env.ZEN_PPTX_HTML_ENGINE === '0')
              throw new McpError(ErrorCode.MethodNotFound, 'HTML PPTX tools are not available')
            result = await callHtmlPptxTool(toolName, args, this.allowedRoots, this.product, extra.signal)
            break
          case 'create_file':
            result = await this.createFile(args as CreateFileArgs, requestSignal)
            break
          case 'present_files':
            result = await this.presentFiles(args as PresentFilesArgs, requestSignal)
            break
          case 'validate_file':
            result = await this.validateFile(args as ValidateFileArgs, extra.signal)
            break
          case 'python_execute':
            result = await this.executePython(args as PythonExecuteArgs, extra.signal)
            break
          case 'ocr_file':
            result = await this.ocrFile(args as OcrFileArgs, requestSignal)
            break
          default:
            throw new McpError(ErrorCode.MethodNotFound, `Unknown tool: ${toolName}`)
        }
        failed = result.isError === true
        return result
      } catch (error) {
        failed = true
        const message = error instanceof Error ? error.message : String(error)
        logger.error(`Tool error: ${toolName}`, { error: diagnosticText(message) })
        return {
          content: [
            {
              type: 'text' as const,
              text: this.product
                ? JSON.stringify({
                    status: 'failed',
                    failure: createAssistantToolFailure(toolName, error, this.product.signal?.aborted),
                    ...(error instanceof StaticSummaryError
                      ? { static_summary_without_formulas: true, verified: false, warnings: [staticSummaryWarning] }
                      : {}),
                    ...(error instanceof WorkbookError ? { formula_errors: error.issues } : {}),
                    ...(['validate_file', 'export_html_to_pptx'].includes(toolName) ? { guidance: reviewRule } : {}),
                    ...(error instanceof PaperReadError ? { measurement: error.measurement } : {})
                  })
                : `Error: ${message}`
            }
          ],
          isError: true
        }
      } finally {
        try {
          this.product?.onTool?.(toolName, Math.round(performance.now() - started), failed)
        } catch {
          /* Observation must not fail a tool. */
        }
      }
    })
  }

  private async navigate(args: Record<string, string | Record<string, string> | undefined>) {
    const targetPath = args.path as string | undefined
    if (!targetPath) throw new McpError(ErrorCode.InvalidParams, "'path' is required for navigate")

    const normalizedPath = targetPath.startsWith('/') ? targetPath : `/${targetPath}`

    if (!ALLOWED_ROUTES.some((route) => normalizedPath === route || normalizedPath.startsWith(route))) {
      throw new McpError(ErrorCode.InvalidParams, `Blocked navigation to disallowed route: ${normalizedPath}`)
    }

    // Serialize query params if provided
    const queryObj = args.query as Record<string, string> | undefined
    let fullPath = normalizedPath
    if (queryObj && typeof queryObj === 'object') {
      const params = new URLSearchParams()
      for (const [key, value] of Object.entries(queryObj)) {
        if (typeof value === 'string') {
          params.set(key, value)
        }
      }
      const qs = params.toString()
      if (qs) {
        fullPath = `${normalizedPath}?${qs}`
      }
    }

    // Don't actually navigate here 鈥?the renderer will show a clickable button
    // that the user can click to navigate. This keeps the tool non-blocking.
    logger.info('Navigate tool called (deferred to user click)', { path: fullPath })
    return {
      content: [{ type: 'text' as const, text: `Navigate link created: ${fullPath}` }]
    }
  }

  private async createFile(args: CreateFileArgs & WorkbookPolicy, requestSignal: AbortSignal) {
    const filePath = typeof args.file_path === 'string' ? args.file_path.trim() : ''
    if (!filePath) throw new McpError(ErrorCode.InvalidParams, "'file_path' is required for create_file")

    const format = normalizeFormat(args.format, filePath)
    let outputPath = this.resolveOutputPath(filePath)
    const title =
      typeof args.title === 'string' && args.title.trim()
        ? args.title.trim()
        : path.basename(outputPath, path.extname(outputPath))
    let content = typeof args.content === 'string' ? args.content : ''
    let expectedPages = args.expected_pages
    if (args.pdf_pages !== undefined && format !== 'pdf')
      throw new McpError(ErrorCode.InvalidParams, 'pdf_pages is only supported for PDF output')
    if (expectedPages !== undefined && format !== 'pdf' && format !== 'docx')
      throw new McpError(ErrorCode.InvalidParams, 'expected_pages is only supported for PDF and DOCX output')
    if (expectedPages !== undefined && (!Number.isInteger(expectedPages) || expectedPages < 1 || expectedPages > 100)) {
      throw new McpError(ErrorCode.InvalidParams, 'expected_pages must be an integer from 1 to 100')
    }
    if (args.pdf_pages !== undefined) {
      if (
        !Array.isArray(args.pdf_pages) ||
        args.pdf_pages.length < 1 ||
        args.pdf_pages.length > 100 ||
        args.pdf_pages.some((page) => typeof page !== 'string' || !page.trim())
      ) {
        throw new McpError(ErrorCode.InvalidParams, 'pdf_pages must contain 1 to 100 nonempty Markdown strings')
      }
      if (content.trim()) throw new McpError(ErrorCode.InvalidParams, 'Use pdf_pages or content, not both')
      if (expectedPages !== undefined && expectedPages !== args.pdf_pages.length) {
        throw new McpError(ErrorCode.InvalidParams, 'expected_pages must equal pdf_pages.length')
      }
      expectedPages = args.pdf_pages.length
      content = args.pdf_pages.join('\n\n<!-- pagebreak -->\n\n')
    }
    const styleContent = [
      content,
      ...(Array.isArray(args.slides)
        ? args.slides.flatMap((slide) => [
            slide.title,
            slide.left_title,
            slide.right_title,
            slide.subtitle,
            slide.takeaway,
            ...(slide.bullets || [])
          ])
        : [])
    ]
      .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
      .join('\n')
    const referenceInput = args.pptx_style_reference
    const templateInput = args.pptx_template
    const templateMode = templateInput?.mode || 'edit-copy'
    const adaptiveTemplate = templateMode === 'adaptive-design'
    if (referenceInput && templateInput) {
      throw new McpError(
        ErrorCode.InvalidParams,
        'Use either pptx_style_reference for approximate style guidance or pptx_template for native template reuse, not both'
      )
    }
    if (referenceInput && format !== 'pptx') {
      throw new McpError(ErrorCode.InvalidParams, 'pptx_style_reference is only supported for PPTX output')
    }
    if (templateInput && format !== 'pptx') {
      throw new McpError(ErrorCode.InvalidParams, 'pptx_template is only supported for PPTX output')
    }
    if (adaptiveTemplate && (templateInput?.shape_replacements?.length || templateInput?.target_slide_number)) {
      throw new McpError(
        ErrorCode.InvalidParams,
        'adaptive-design creates new content-fit pages and cannot use target_slide_number or shape_replacements'
      )
    }
    let referenceProfile: PptxStyleReferenceProfile | undefined
    if (referenceInput) {
      const referencePathValue = typeof referenceInput.file_path === 'string' ? referenceInput.file_path.trim() : ''
      if (!referencePathValue) {
        throw new McpError(ErrorCode.InvalidParams, "'pptx_style_reference.file_path' is required")
      }
      const referencePath = this.resolveInputPath(referencePathValue)
      try {
        referenceProfile = await analyzePptxStyleReference(referencePath, referenceInput.slide_number)
      } catch (error) {
        throw new McpError(
          ErrorCode.InvalidParams,
          `Unable to analyze PPT style reference: ${error instanceof Error ? error.message : String(error)}`
        )
      }
    }
    let templatePath: string | undefined
    let templateBuffer: Buffer | undefined
    let templateProfile: PptxStyleReferenceProfile | undefined
    if (templateInput) {
      const templatePathValue = typeof templateInput.file_path === 'string' ? templateInput.file_path.trim() : ''
      if (!templatePathValue) {
        throw new McpError(ErrorCode.InvalidParams, "'pptx_template.file_path' is required")
      }
      templatePath = this.resolveInputPath(templatePathValue)
      if (path.extname(templatePath).toLowerCase() !== '.pptx') {
        throw new McpError(ErrorCode.InvalidParams, 'pptx_template.file_path must point to a .pptx file')
      }
      if (path.resolve(templatePath).toLowerCase() === path.resolve(outputPath).toLowerCase()) {
        throw new McpError(
          ErrorCode.InvalidParams,
          'pptx_template output must use a different path from the source PPTX'
        )
      }
      const stat = await fsp.stat(templatePath)
      if (!stat.isFile()) throw new McpError(ErrorCode.InvalidParams, 'pptx_template reference is not a file')
      if (stat.size > 100 * 1024 * 1024) {
        throw new McpError(ErrorCode.InvalidParams, 'pptx_template reference exceeds the 100 MB limit')
      }
      templateBuffer = await fsp.readFile(templatePath)
      if (templateMode === 'new-deck' || adaptiveTemplate) {
        try {
          templateProfile = analyzePptxBuffer(templateBuffer, templatePath)
          if (adaptiveTemplate) referenceProfile = templateProfile
        } catch (error) {
          throw new McpError(
            ErrorCode.InvalidParams,
            `Unable to inspect native PPTX template composition: ${error instanceof Error ? error.message : String(error)}`
          )
        }
      }
    }
    const requestedStyleMode =
      args.style_mode && args.style_mode !== 'auto'
        ? args.style_mode
        : referenceProfile?.suggestedMode || args.style_mode
    let documentStyle =
      (format === 'docx' || format === 'pptx' || format === 'pdf') && (!templateInput || adaptiveTemplate)
        ? resolveDocumentStyle({
            visualStyle: referenceProfile?.suggestedVisualStyle || args.visual_style,
            styleMode: requestedStyleMode,
            documentType: args.document_type,
            title,
            content: styleContent,
            format,
            brandTheme: referenceProfile ? referenceBrandTheme(referenceProfile, args.brand_theme) : args.brand_theme
          })
        : undefined
    if (documentStyle && referenceProfile) {
      documentStyle = applyPptxReferenceFonts(documentStyle, referenceProfile, false)
    }
    const hasExplicitRows = Array.isArray(args.rows) && args.rows.length > 0
    const rows = hasExplicitRows || format === 'csv' || format === 'xlsx' ? normalizeRows(args.rows, content) : []
    const workbook = args.workbook && typeof args.workbook === 'object' ? args.workbook : undefined
    const assets = await loadImageAssets(args.assets, (assetPath) => this.resolveInputPath(assetPath))
    if (assets.size > 0 && !['docx', 'pptx', 'pdf'].includes(format)) {
      throw new McpError(ErrorCode.InvalidParams, `Image assets are not supported for ${format.toUpperCase()} output`)
    }
    const slides =
      templateInput && !Array.isArray(args.slides)
        ? []
        : normalizeSlides(args.slides, title, content, Boolean(this.product))
    if (templateInput && templateProfile && !adaptiveTemplate) {
      validateNativeTemplateImageReplacements(templateInput, templateProfile, slides)
    }
    const assetUsage = validateImageAssetUsage(
      assets,
      format === 'docx' || format === 'pdf' ? content : '',
      format === 'pptx' ? slides.map((slide) => slide.imageAssetId) : []
    )
    const usedAssets = new Map(assetUsage.usedAssetIds.map((id) => [id, assets.get(id)!]))
    if (
      referenceProfile &&
      isImageHeavyPptxReference(referenceProfile) &&
      !slides.some((slide) => slide.imageAssetId)
    ) {
      throw new McpError(
        ErrorCode.InvalidParams,
        'The supplied PPTX style reference is image-heavy, but no output slide uses an image. Add topic-relevant local images through assets and assign image_asset_id to the corresponding slides; do not reuse unrelated reference photos or submit a text-only approximation.'
      )
    }
    const referenceImageDiversity = referenceProfile
      ? validateReferenceImageDiversity(referenceProfile, slides, usedAssets)
      : undefined
    let templateSummary: PptxTemplateSummary | undefined
    let buffer: Buffer
    if (templateInput && !adaptiveTemplate) {
      const generated = await createPptxFromTemplate(templateBuffer!, templatePath!, slides, templateInput, usedAssets)
      templateSummary = generated.summary
      buffer = generated.buffer
    } else {
      buffer = await createOutputBuffer({
        format,
        title,
        content,
        rows,
        workbook,
        slides,
        assets: usedAssets,
        style: documentStyle,
        referenceProfile,
        productQuality: Boolean(this.product)
      })
    }
    let verification: GeneratedOutputVerification
    if (args.render_validation !== 'skip' && ['pdf', 'pptx', 'docx', 'xlsx'].includes(format))
      this.product?.onStage?.('validate_file', { format })
    try {
      verification = await verifyGeneratedOutput({
        format,
        buffer,
        expectedPages,
        expectedSlides: format === 'pptx' ? templateSummary?.outputSlides || slides.length : undefined,
        expectedMediaAssets: usedAssets.size,
        renderValidation: args.render_validation
      })
    } catch (error) {
      if (!this.product || !(error instanceof DocxPageCountMismatchError)) throw error
      // Keep a repairable new working file. A failed requirement must neither
      // replace an original (even with overwrite:true) nor publish a file card.
      const working = await writeAssistantOutput(outputPath, buffer, this.allowedRoots, {
        overwrite: false,
        signal: this.product.signal,
        onWrite: this.product.onFileWrite
      })
      return {
        isError: true,
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify(
              {
                status: 'needs_revision',
                working_path: working.path,
                expected_pages: error.expectedPages,
                actual_pages: error.actualPages,
                failure: createAssistantToolFailure('create_file', error),
                next_step:
                  'Edit only this working_path to adjust pagination, preserving required facts. Validate the edited file with validate_file and expected_pages, then present_files after it passes. Do not call create_file to validate or regenerate this working file.'
              },
              null,
              2
            )
          }
        ]
      }
    }
    checkWorkbookPolicy(verification, args)
    if (this.product) {
      if (format === 'xlsx') verification.checks.push('explicit-formula-results-and-numeric-formats')
      if (format === 'docx') verification.checks.push('word-pagination-policy')
      if (format === 'pptx' && (!templateInput || adaptiveTemplate))
        verification.checks.push('pptx-visible-content-coverage')
    }
    if (referenceProfile?.kind === 'pptx') {
      const outputProfile = analyzePptxBuffer(buffer, path.basename(outputPath))
      const similarity = comparePptxReferenceComposition(
        referenceProfile,
        outputProfile,
        slides.map((slide) => slide.layout)
      )
      if (similarity.errors.length) {
        throw new Error(`Generated PPTX failed reference-composition validation: ${similarity.errors.join('; ')}`)
      }
      verification.checks.push('pptx-reference-composition')
      verification.warnings.push(...similarity.warnings)
      Object.assign(verification.details, similarity.details)
    } else if (referenceProfile?.kind === 'image') {
      const outputProfile = analyzePptxBuffer(buffer, path.basename(outputPath))
      const similarity = comparePptxReferenceDesignLanguage(referenceProfile, outputProfile)
      verification.checks.push('pptx-reference-design-language')
      verification.warnings.push(...similarity.warnings)
      Object.assign(verification.details, similarity.details)
    }
    if (assetUsage.unusedAssetIds.length > 0) {
      verification.warnings.push(`Unused image assets: ${assetUsage.unusedAssetIds.join(', ')}`)
    }
    verification.details.referenced_image_assets = usedAssets.size
    verification.details.unused_image_assets = assetUsage.unusedAssetIds.length
    if (referenceImageDiversity) {
      verification.details.reference_image_slide_assignments = referenceImageDiversity.assignments
      verification.details.reference_unique_image_media = referenceImageDiversity.uniqueMedia
      verification.details.reference_dominant_image_reuse_ratio = referenceImageDiversity.dominantReuseRatio
    }
    if (documentStyle) {
      verification.details.visual_style = documentStyle.id
      verification.details.visual_style_label = documentStyle.label
      verification.details.visual_style_source = documentStyle.source
      verification.details.style_mode = documentStyle.mode
      verification.details.document_type = args.document_type?.trim() || 'auto'
    }
    if (referenceProfile) {
      verification.warnings.push(...referenceProfile.warnings)
      if (args.visual_style && args.visual_style !== referenceProfile.suggestedVisualStyle) {
        verification.warnings.push(
          `visual_style '${args.visual_style}' was ignored because pptx_style_reference leads the layout language; resolved '${referenceProfile.suggestedVisualStyle}' from the reference.`
        )
      }
      verification.details.style_reference_kind = referenceProfile.kind
      verification.details.style_reference_slide = referenceProfile.analyzedSlide || 0
      verification.details.style_reference_confidence = referenceProfile.layoutConfidence
      verification.details.style_reference_aspect_ratio = referenceProfile.aspectRatio
      verification.details.style_reference_aspect_compatible = referenceProfile.aspectRatioCompatible
      verification.details.style_reference_picture_slide_ratio = referenceProfile.metrics.pictureSlideRatio
      verification.details.style_reference_picture_coverage = referenceProfile.metrics.averagePictureCoverage
      verification.details.style_reference_chart_slide_ratio = referenceProfile.metrics.chartSlideRatio
      verification.details.style_reference_native_layouts = referenceProfile.metrics.nativeLayoutCount
      verification.details.style_reference_visual_layout_diversity = referenceProfile.metrics.visualLayoutDiversityRatio
      verification.details.style_reference_design_language = JSON.stringify(referenceProfile.designLanguage)
      if (adaptiveTemplate) {
        verification.details.pptx_template_mode = 'adaptive-design'
        verification.details.pptx_template_source_path = templatePath || ''
        verification.details.pptx_template_exact_package_reuse = false
      }
    }
    if (templateSummary) {
      verification.warnings.push(...templateSummary.warnings)
      verification.details.pptx_template_mode = templateSummary.mode
      verification.details.pptx_template_source_slides = templateSummary.sourceSlides
      verification.details.pptx_template_output_slides = templateSummary.outputSlides
      verification.details.pptx_template_edited_slides = templateSummary.editedSlides.join(',')
      verification.details.pptx_template_cloned_slides = templateSummary.clonedSlides.join(',')
      verification.details.pptx_template_masters_preserved = templateSummary.mastersPreserved
      verification.details.pptx_template_layouts_preserved = templateSummary.layoutsPreserved
      verification.details.pptx_template_media_preserved = templateSummary.mediaPreserved
      verification.details.pptx_template_exact_package_reuse = templateSummary.exactPackageReuse
    }
    const writeResult = this.product
      ? await writeAssistantOutput(outputPath, buffer, this.allowedRoots, {
          overwrite: args.overwrite,
          signal: this.product.signal,
          approve: this.product.approveOverwrite,
          onWrite: this.product.onFileWrite
        })
      : undefined
    if (writeResult) outputPath = writeResult.path
    if (!this.product) {
      await fsp.mkdir(path.dirname(outputPath), { recursive: true })
      await fsp.writeFile(outputPath, buffer)
    }

    const stat = await fsp.stat(outputPath)
    const verified = stat.isFile() && stat.size > 0 && verification.passed
    if (verified)
      notifyDelivery(this.product, { files: [{ path: outputPath, format, size: stat.size, verified }] }, requestSignal)
    logger.info('Assistant create_file generated output', {
      path: outputPath,
      format,
      size: stat.size
    })

    return {
      content: [
        {
          type: 'text' as const,
          text: JSON.stringify(
            {
              status: 'created',
              ...writeResult,
              path: outputPath,
              format,
              size: stat.size,
              verified,
              render_verified: verification.details.render_verification === 'passed',
              render_verification: verification.details.render_verification ?? 'not_applicable',
              visual_style: documentStyle?.id,
              visual_style_label: documentStyle?.label,
              visual_style_source: documentStyle?.source,
              style_mode: documentStyle?.mode,
              document_type: documentStyle ? args.document_type?.trim() || 'auto' : undefined,
              pptx_style_reference: referenceProfile ? pptxReferenceSummary(referenceProfile) : undefined,
              pptx_template: templateSummary ? pptxTemplateSummary(templateSummary) : undefined,
              pptx_template_strategy: adaptiveTemplate ? 'adaptive-design' : templateSummary?.mode,
              verification
            },
            null,
            2
          )
        }
      ]
    }
  }

  private async validateFile(args: ValidateFileArgs, requestSignal: AbortSignal) {
    if (typeof args.file_path !== 'string' || !args.file_path.trim())
      throw new McpError(ErrorCode.InvalidParams, "'file_path' is required for validate_file")
    const filePath = this.resolveInputPath(args.file_path.trim())
    const format = path.extname(filePath).slice(1).toLowerCase()
    const web = ['html', 'htm', 'svg'].includes(format)
    if (!web && !['docx', 'pptx', 'xlsx', 'pdf'].includes(format))
      throw new McpError(ErrorCode.InvalidParams, 'validate_file supports DOCX, PPTX, XLSX, PDF, HTML and SVG')
    if (args.expected_pages !== undefined && !['docx', 'pdf'].includes(format))
      throw new McpError(ErrorCode.InvalidParams, 'expected_pages is only supported for PDF and DOCX')
    if (args.expected_slides !== undefined && format !== 'pptx')
      throw new McpError(ErrorCode.InvalidParams, 'expected_slides is only supported for PPTX')
    for (const count of [args.expected_pages, args.expected_slides]) {
      if (count !== undefined && (!Number.isInteger(count) || count < 1 || count > 100))
        throw new McpError(ErrorCode.InvalidParams, 'Expected page/slide counts must be integers from 1 to 100')
    }
    if (args.render_validation && !['auto', 'required', 'skip'].includes(args.render_validation))
      throw new McpError(ErrorCode.InvalidParams, 'Invalid render_validation mode')
    const stat = await fsp.stat(filePath)
    if (!stat.isFile()) throw new McpError(ErrorCode.InvalidParams, 'validate_file requires a regular file')
    const signal = this.product?.signal ? AbortSignal.any([this.product.signal, requestSignal]) : requestSignal
    const review =
      this.product && !this.product.readOnly && format !== 'xlsx' && args.render_validation !== 'skip'
        ? startVisualReview(this.product, filePath, signal)
        : undefined
    if (web) {
      if (!review || !this.product || stat.size > 16 * 1024 * 1024)
        throw new Error('Offline checks require Build mode, rendering enabled and a workspace file up to 16 MiB')
      const { assertSafeOutput } = await import('./assistantFileSafety')
      await assertSafeOutput(filePath, [this.product.workspace])
      try {
        const report = await reviewOfflinePage(filePath, review.save, signal)
        const current = await fsp.stat(filePath)
        if (current.size !== stat.size || current.mtimeMs !== stat.mtimeMs)
          throw new Error('File changed during preview')
        if (report.verified)
          notifyDelivery(
            this.product,
            { files: [{ path: filePath, format: 'html', size: current.size, verified: true }] },
            signal
          )
        return review.finish({ file_path: filePath, ...report }, false, !report.verified)
      } catch (error) {
        return review.finish(
          { file_path: filePath, verified: false, status: 'unavailable', reason: String(error) },
          true,
          true
        )
      }
    }
    let validation
    try {
      validation = await verifyPresentedOutput(filePath, stat.size, {
        onPreview: review?.save,
        renderValidation: args.render_validation ?? 'auto',
        expectedPages: args.expected_pages,
        expectedSlides: args.expected_slides
      })
    } catch (error) {
      if (review) return review.failed(error)
      throw error
    }
    const after = await fsp.stat(filePath)
    if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs)
      throw new Error('File changed during validation; finish editing and validate again')
    checkWorkbookPolicy(validation.verification, args)
    if (review)
      return review.finish(
        { file_path: filePath, ...validation },
        validation.verification?.details.render_verification === 'unavailable',
        !validation.verified
      )
    return {
      isError: !validation.verified,
      content: [{ type: 'text' as const, text: JSON.stringify({ file_path: filePath, ...validation }, null, 2) }]
    }
  }

  private async presentFiles(args: PresentFilesArgs, requestSignal: AbortSignal) {
    // The common alias retains the same authorization and content validation.
    if (
      args.file_paths !== undefined &&
      args.paths !== undefined &&
      JSON.stringify(args.file_paths) !== JSON.stringify(args.paths)
    )
      throw new McpError(ErrorCode.InvalidParams, "Provide 'file_paths' only; conflicting 'paths' was also supplied")
    const supplied = args.file_paths ?? args.paths
    const requestedPaths = Array.isArray(supplied)
      ? supplied.filter((filePath): filePath is string => typeof filePath === 'string' && filePath.trim().length > 0)
      : []
    const uniquePaths = [...new Set(requestedPaths.map((filePath) => filePath.trim()))]

    if (uniquePaths.length === 0) {
      throw new McpError(ErrorCode.InvalidParams, "'file_paths' must contain at least one file path")
    }
    if (uniquePaths.length > 20) {
      throw new McpError(ErrorCode.InvalidParams, "'file_paths' supports at most 20 final files")
    }

    const files: PresentedFileResult[] = []
    for (const filePath of uniquePaths) {
      const resolvedPath = this.resolveInputPath(filePath)
      const stat = await fsp.stat(resolvedPath).catch(() => {
        throw new McpError(ErrorCode.InvalidParams, `Final output file does not exist: ${resolvedPath}`)
      })
      if (stat.isFile() && stat.size === 0) throw new McpError(ErrorCode.InvalidParams, 'Final output file is empty')
      if (!stat.isFile() && !stat.isDirectory()) {
        throw new McpError(ErrorCode.InvalidParams, `Final output path is not a file or directory: ${resolvedPath}`)
      }

      this.product?.signal?.throwIfAborted()
      if (stat.isFile() && /\.xlsx$/i.test(resolvedPath)) this.product?.onStage?.('validate_file', { format: 'xlsx' })
      let validation:
        | PresentedOutputVerification
        | { verified: true; verification_scope: 'directory-exists'; warnings: string[] }
      try {
        validation = stat.isDirectory()
          ? { verified: true, verification_scope: 'directory-exists', warnings: [] }
          : await verifyPresentedOutput(resolvedPath, stat.size, {
              renderValidation: /\.xlsx$/i.test(resolvedPath) && !this.product?.readOnly ? 'auto' : 'skip'
            })
      } catch (error) {
        if (error instanceof WorkbookError) throw error
        throw new McpError(
          ErrorCode.InvalidParams,
          `Final output failed validation: ${resolvedPath}: ${error instanceof Error ? error.message : String(error)}`
        )
      }
      if ('verification' in validation) checkWorkbookPolicy(validation.verification, args)
      files.push({
        path: resolvedPath,
        ...(stat.isDirectory() ? { kind: 'directory' as const } : {}),
        format: path.extname(resolvedPath).slice(1).toLowerCase() || 'file',
        size: stat.size,
        ...validation
      })
    }

    await this.product?.onFilesPresented?.(files.filter((file) => file.kind !== 'directory').map((file) => file.path))
    notifyDelivery(this.product, { files, ...(args.final === true ? { final: true } : {}) }, requestSignal)
    logger.info('Assistant present_files registered final outputs', {
      count: files.length,
      paths: files.map((file) => file.path)
    })

    return {
      content: [
        {
          type: 'text' as const,
          text: JSON.stringify(
            {
              status: 'ready',
              ...(args.final === true ? { final: true } : {}),
              files
            },
            null,
            2
          )
        }
      ]
    }
  }

  private async inspectPptxTemplate(args: Record<string, unknown>, signal: AbortSignal) {
    const filePathValue = typeof args.file_path === 'string' ? args.file_path.trim() : ''
    if (!filePathValue) throw new McpError(ErrorCode.InvalidParams, "'file_path' is required")
    const templatePath = this.resolveInputPath(filePathValue)
    if (path.extname(templatePath).toLowerCase() !== '.pptx') {
      throw new McpError(ErrorCode.InvalidParams, 'file_path must point to a .pptx file')
    }
    const stat = await fsp.stat(templatePath)
    if (!stat.isFile()) throw new McpError(ErrorCode.InvalidParams, 'PPTX template is not a file')
    if (stat.size > 100 * 1024 * 1024) {
      throw new McpError(ErrorCode.InvalidParams, 'PPTX template exceeds the 100 MB limit')
    }

    const templateBuffer = await fsp.readFile(templatePath)
    const profiles = profilePptxTemplateSlides(templateBuffer)
    const styleProfile = analyzePptxBuffer(templateBuffer, templatePath)
    const designLanguage = styleProfile.designLanguage
    const referencePreview =
      args.render_reference_preview === true && this.product && process.env.ZEN_PPTX_HTML_ENGINE !== '0'
        ? await buildHtmlPptxReference(templateBuffer, this.product, signal)
        : undefined
    const payload = {
      reference_preview: referencePreview,
      source_path: templatePath,
      slide_count: profiles.length,
      planning_rule: referencePreview
        ? 'Write a new-topic storyline and use the design language, representative thumbnails, and suitable brand assets to compose a new HTML deck.'
        : 'Plan the new-topic storyline independently, then preserve the source design language rather than its old content sequence. Reuse a source page only when its semantic structure fits; otherwise choose a better source page or use the closest supported composition. Keep item counts within capacity and body copy inside the reported density range. Photo pages require a topic-relevant image_asset_id. Native charts require numeric label:value items. Never copy source-topic text, icons, pictures, or force sequential page mapping.',
      design_language: {
        palette_strategy: designLanguage.paletteStrategy,
        contrast: designLanguage.contrast,
        typography_scale: designLanguage.typographyScale,
        alignment: designLanguage.alignment,
        shape_language: designLanguage.shapeLanguage,
        content_density: designLanguage.contentDensity,
        image_treatment: designLanguage.imageTreatment,
        page_rhythm: designLanguage.pageRhythm,
        heading_font: styleProfile.headingFont,
        body_font: styleProfile.bodyFont,
        east_asia_font: styleProfile.eastAsiaFont,
        primary_color: styleProfile.primaryColor,
        secondary_color: styleProfile.secondaryColor,
        accent_color: styleProfile.accentColor,
        background_color: styleProfile.backgroundColor
      },
      deck_targets: {
        minimum_text_density_ratio: designLanguage.targets.minimumTextDensityRatio,
        maximum_text_density_ratio: designLanguage.targets.maximumTextDensityRatio,
        minimum_layout_diversity_ratio: designLanguage.targets.minimumLayoutDiversityRatio,
        picture_slide_ratio: designLanguage.targets.pictureSlideRatio,
        chart_slide_ratio: designLanguage.targets.chartSlideRatio,
        dark_slide_ratio: designLanguage.targets.darkSlideRatio
      },
      pages: profiles.map((profile) => ({
        slide_number: profile.slideNumber,
        archetype: profile.kind,
        item_capacity: profile.itemCapacity,
        arrangement: profile.arrangement,
        content_density: profile.contentDensity,
        source_text_units: profile.sourceTextUnits,
        source_body_text_units: profile.sourceBodyTextUnits,
        target_body_text_units_min: profile.targetBodyTextUnitsMin,
        target_body_text_units_max: profile.targetBodyTextUnitsMax,
        editable_text_blocks: profile.editableTextBlocks,
        preferred_detail_pattern:
          profile.contentDensity === 'dense'
            ? 'heading | evidence + interpretation + implication/action'
            : profile.contentDensity === 'balanced'
              ? 'heading | concise evidence + implication'
              : 'headline or metric | short explanation',
        requires_topic_image: profile.hasPicture,
        has_native_chart: profile.hasChart,
        chart_kind: profile.chartKind,
        has_native_table: profile.hasTable,
        metric_layout: profile.metricLike
      }))
    }
    return { content: [{ type: 'text' as const, text: JSON.stringify(payload, null, 2) }] }
  }

  private async executePython(args: PythonExecuteArgs, signal: AbortSignal) {
    const code = typeof args.code === 'string' ? args.code : ''
    const scriptPathValue = typeof args.script_path === 'string' ? args.script_path.trim() : ''
    if (Boolean(code.trim()) === Boolean(scriptPathValue)) {
      throw new McpError(ErrorCode.InvalidParams, "Provide exactly one of 'code' or 'script_path'")
    }

    const scriptPath = scriptPathValue ? this.resolveInputPath(scriptPathValue) : undefined
    if (scriptPath && path.extname(scriptPath).toLowerCase() !== '.py') {
      throw new McpError(ErrorCode.InvalidParams, "'script_path' must point to a .py file")
    }

    let cwd: string | undefined
    try {
      cwd = args.working_directory
        ? this.resolveInputPath(args.working_directory, { requireDirectory: true })
        : this.allowedRoots[0]
    } catch (error) {
      if (!(error instanceof McpError) || error.code !== ErrorCode.InvalidParams) throw error
      throw new McpError(
        ErrorCode.InvalidParams,
        `Invalid working_directory: ${JSON.stringify(args.working_directory)}. It must be an existing directory inside an allowed workspace/user folder, including its resolved path. Authorized workspace: ${this.allowedRoots[0] ?? '(none)'}. Omit working_directory to use the authorized workspace; keep the supplied input/output paths absolute. No Python was executed; permissions have not been expanded.`
      )
    }
    if (!cwd) throw new McpError(ErrorCode.InvalidParams, 'No allowed working directory is available')

    const packages =
      args.packages === undefined
        ? {}
        : {
            packages: args.packages,
            approvePackages: this.product?.approvePackages,
            signal: this.product?.signal ? AbortSignal.any([signal, this.product.signal]) : signal,
            deadline: Date.now() + 110000
          }
    const result = scriptPath
      ? await managedPythonService.executeScript(scriptPath, args.arguments ?? [], {
          cwd,
          ...packages,
          timeoutMs: args.timeout_ms
        })
      : await managedPythonService.execute(code, {
          cwd,
          ...packages,
          timeoutMs: args.timeout_ms
        })
    const payload = {
      status: result.exitCode === 0 ? 'completed' : 'failed',
      exit_code: result.exitCode,
      stdout: this.product && result.exitCode !== 0 ? diagnosticText(result.stdout) : result.stdout,
      stderr: this.product && result.exitCode !== 0 ? diagnosticText(result.stderr) : result.stderr,
      duration_ms: result.durationMs,
      working_directory: cwd,
      mode: scriptPath ? 'script' : 'inline',
      script_path: scriptPath,
      ...(this.product && result.exitCode !== 0
        ? {
            failure: createAssistantToolFailure(
              'python_execute',
              result.stderr || result.stdout || `Python exited with code ${result.exitCode}`,
              this.product.signal?.aborted
            )
          }
        : {})
    }

    return {
      content: [{ type: 'text' as const, text: JSON.stringify(payload, null, 2) }],
      ...(result.exitCode === 0 ? {} : { isError: true })
    }
  }

  private async ocrFile(args: OcrFileArgs, requestSignal?: AbortSignal) {
    const filePath = typeof args.file_path === 'string' ? args.file_path.trim() : ''
    if (!filePath) throw new McpError(ErrorCode.InvalidParams, "'file_path' is required for ocr_file")

    const mode = args.mode ?? 'auto'
    if (!['auto', 'fast', 'accurate'].includes(mode)) {
      throw new McpError(ErrorCode.InvalidParams, "'mode' must be one of: auto, fast, accurate")
    }
    const provider = args.provider ?? 'auto'
    if (!['auto', 'system', 'tesseract'].includes(provider)) {
      throw new McpError(ErrorCode.InvalidParams, "'provider' must be one of: auto, system, tesseract")
    }

    const inputPath = this.resolveInputPath(filePath)
    const stat = await fsp.stat(inputPath)
    if (!stat.isFile()) throw new McpError(ErrorCode.InvalidParams, `OCR input is not a file: ${inputPath}`)
    if (stat.size > 100 * 1024 * 1024) {
      throw new McpError(ErrorCode.InvalidParams, 'OCR input exceeds the 100MB limit')
    }

    const extension = path.extname(inputPath).toLowerCase()
    const languages: NonNullable<OcrFileArgs['languages']> = args.languages?.length
      ? args.languages
      : ['zh-cn', 'en-us']

    const ocrContext = {
      mode,
      signal: requestSignal,
      visionEnabled: Boolean(this.product?.vision && this.product?.extractVisionOcr),
      visionModel: this.product?.visionModel ?? this.product?.extractVisionOcr?.modelId,
      offlineOnly: this.product?.offlineOnly === true,
      extractVisionOcr: this.product?.extractVisionOcr
    }

    const runResult =
      extension === '.pdf'
        ? await ocrPdf(inputPath, provider, languages, args.pages, args.max_pages, ocrContext)
        : SUPPORTED_OCR_IMAGE_EXTENSIONS.has(extension)
          ? await ocrImage(inputPath, provider, languages, ocrContext)
          : (() => {
              throw new McpError(
                ErrorCode.InvalidParams,
                `Unsupported OCR file type: ${extension || '(none)'}. Use an image or PDF.`
              )
            })()

    const {
      status,
      pages,
      totalPages,
      limited,
      remainingPages,
      failedPages,
      visionPagesUsed,
      visionModel,
      cancelled,
      budgetExhausted
    } = runResult

    const responseFullText = formatOcrPages(pages, totalPages, 'markdown')
    let outputPath: string | undefined
    let writeResult: Awaited<ReturnType<typeof writeAssistantOutput>> | undefined

    if (args.output_path && !cancelled && !requestSignal?.aborted && status !== 'failed') {
      outputPath = this.resolveOutputPath(args.output_path)
      const outputExtension = path.extname(outputPath).toLowerCase()
      if (!['.txt', '.md'].includes(outputExtension)) {
        throw new McpError(ErrorCode.InvalidParams, "'output_path' must end with .txt or .md")
      }
      const outputText = formatOcrPages(pages, totalPages, outputExtension === '.md' ? 'markdown' : 'text')
      if (this.product) {
        writeResult = await writeAssistantOutput(outputPath, outputText, this.allowedRoots, {
          overwrite: args.overwrite,
          signal: requestSignal ?? this.product.signal,
          approve: this.product.approveOverwrite,
          onWrite: this.product.onFileWrite
        })
        outputPath = writeResult.path
      } else {
        await fsp.mkdir(path.dirname(outputPath), { recursive: true })
        await fsp.writeFile(outputPath, outputText, 'utf8')
      }
    }

    const responseText =
      responseFullText.length > MAX_OCR_RESPONSE_CHARS
        ? responseFullText.slice(0, MAX_OCR_RESPONSE_CHARS)
        : responseFullText
    const lowConfidencePages = pages
      .filter((entry) => entry.status !== 'vision_success' && entry.quality.shouldFallback)
      .map((entry) => entry.page)

    const warnings: string[] = []
    if (cancelled) {
      warnings.push('OCR was cancelled by user request; no output file was written.')
    }
    if (budgetExhausted && remainingPages.length > 0) {
      warnings.push(
        `OCR reached the 185s internal time budget. Resume remaining page(s) with pages: [${remainingPages.join(', ')}].`
      )
    }
    if (failedPages.length > 0) {
      warnings.push(`OCR failed on page(s): ${failedPages.join(', ')}.`)
    }
    if (pages.some((entry) => entry.status === 'vision_limit_reached')) {
      warnings.push('Cloud vision page cap (20 unique pages per call) was reached for some pages.')
    }
    if (lowConfidencePages.length > 0) {
      warnings.push(
        `OCR quality is uncertain on page(s): ${lowConfidencePages.join(', ')}. Verify names, numbers, dates, and missing text against the source image.`
      )
    }

    return {
      content: [
        {
          type: 'text' as const,
          text: JSON.stringify(
            {
              status,
              mode,
              input_path: inputPath,
              output_path: outputPath,
              ...writeResult,
              total_pages: totalPages,
              processed_pages: pages.map((entry) => entry.page),
              remaining_pages: remainingPages,
              failed_pages: failedPages,
              vision_pages_used: visionPagesUsed,
              vision_model: visionModel,
              providers: [...new Set(pages.map((entry) => entry.provider).filter((item) => item !== 'none'))],
              requested_languages: languages,
              page_results: pages.map((entry) => ({
                page: entry.page,
                status: entry.status,
                provider: entry.provider,
                engine_mode: entry.engineMode,
                upgrade_reason: entry.upgradeReason,
                vision_model: entry.visionModel,
                quality_score: entry.status === 'vision_success' ? undefined : entry.quality.score,
                engine_confidence: entry.status === 'vision_success' ? undefined : entry.confidence,
                candidate_count: entry.candidateCount,
                low_confidence: entry.status === 'vision_success' ? false : entry.quality.shouldFallback,
                error: entry.error
              })),
              low_confidence_pages: lowConfidencePages,
              warning: warnings.length > 0 ? warnings.join(' ') : undefined,
              limited,
              response_truncated: responseText.length < responseFullText.length,
              character_count: responseFullText.length,
              text: responseText
            },
            null,
            2
          )
        }
      ],
      ...(status === 'failed' || status === 'cancelled' ? { isError: true } : {})
    }
  }

  private resolveOutputPath(filePath: string) {
    const rawPath = path.isAbsolute(filePath)
      ? filePath
      : path.join(this.allowedRoots[0] ?? app.getPath('documents'), filePath)
    const resolved = path.resolve(rawPath)

    if (!this.allowedRoots.some((root) => isPathInside(resolved, root))) {
      throw new McpError(
        ErrorCode.InvalidParams,
        `Access denied: output path must be inside an allowed workspace/user folder. Allowed roots: ${this.allowedRoots.join(', ')}`
      )
    }

    return resolved
  }

  private resolveInputPath(filePath: string, options?: { requireDirectory?: boolean }) {
    const rawPath = path.isAbsolute(filePath)
      ? filePath
      : path.join(this.allowedRoots[0] ?? app.getPath('documents'), filePath)
    const resolved = path.resolve(rawPath)

    if (!this.allowedRoots.some((root) => isPathInside(resolved, root))) {
      throw new McpError(
        ErrorCode.InvalidParams,
        `Access denied: input path must be inside an allowed workspace/user folder. Allowed roots: ${this.allowedRoots.join(', ')}`
      )
    }
    let canonicalPath = resolved
    try {
      canonicalPath = fs.realpathSync.native(resolved)
    } catch {
      if (options?.requireDirectory) {
        throw new McpError(ErrorCode.InvalidParams, `Working directory does not exist: ${resolved}`)
      }
    }
    const canonicalRoots = this.allowedRoots.map((root) => {
      try {
        return fs.realpathSync.native(root)
      } catch {
        return root
      }
    })
    if (!canonicalRoots.some((root) => isPathInside(canonicalPath, root))) {
      throw new McpError(
        ErrorCode.InvalidParams,
        `Access denied: input resolves outside an allowed workspace/user folder. Allowed roots: ${this.allowedRoots.join(', ')}`
      )
    }
    if (options?.requireDirectory && !fs.statSync(canonicalPath, { throwIfNoEntry: false })?.isDirectory()) {
      throw new McpError(ErrorCode.InvalidParams, `Working directory does not exist: ${canonicalPath}`)
    }

    return canonicalPath
  }
}

function normalizeAllowedRoots(roots: string[]) {
  const defaultRoots = [app.getPath('desktop'), app.getPath('documents'), app.getPath('downloads'), app.getPath('temp')]
  const allRoots = [...roots, ...defaultRoots]
  return [...new Set(allRoots.filter(Boolean).map((root) => path.resolve(root)))]
}

function isPathInside(target: string, root: string) {
  const relative = path.relative(root, target)
  return relative === '' || (!!relative && !relative.startsWith('..') && !path.isAbsolute(relative))
}

export default AssistantServer

export { createPdfBuffer } from './assistantPdfBuilder'
export { createPptxBuffer } from './assistantPptxXmlBuilder'
