import path from 'node:path'

import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js'

import { type ImageAssetInput, type LoadedImageAsset } from './assistantAssets'
import { type BrandThemeInput, type DocumentStyleMode, type ResolvedDocumentStyle } from './assistantDocumentStyles'
import { createDocxBuffer } from './assistantDocx'
import { createPdfBuffer } from './assistantPdfBuilder'
import { type PptxStyleReferenceInput, type PptxStyleReferenceProfile } from './assistantPptxReference'
import { type PptxTemplateInput } from './assistantPptxTemplate'
import { createPptxBuffer, type NormalizedSlide, type SlideInput } from './assistantPptxXmlBuilder'
import { createXlsxBuffer, type WorkbookInput } from './assistantXlsx'

const SUPPORTED_FILE_FORMATS = ['md', 'txt', 'csv', 'docx', 'xlsx', 'pptx', 'pdf'] as const
type SupportedFileFormat = (typeof SUPPORTED_FILE_FORMATS)[number]
type CellValue = string | number | boolean | null

export interface CreateFileArgs {
  file_path?: string
  format?: string
  title?: string
  content?: string
  pdf_pages?: string[]
  expected_pages?: number
  visual_style?: string
  document_type?: string
  style_mode?: DocumentStyleMode
  brand_theme?: BrandThemeInput
  pptx_style_reference?: PptxStyleReferenceInput
  pptx_template?: PptxTemplateInput
  rows?: CellValue[][]
  workbook?: WorkbookInput
  slides?: SlideInput[]
  assets?: ImageAssetInput[]
  render_validation?: 'auto' | 'required' | 'skip'
  overwrite?: boolean
}

interface OutputBufferOptions {
  format: SupportedFileFormat
  title: string
  content: string
  rows: string[][]
  workbook?: WorkbookInput
  slides: NormalizedSlide[]
  assets: Map<string, LoadedImageAsset>
  style?: ResolvedDocumentStyle
  referenceProfile?: PptxStyleReferenceProfile
  productQuality?: boolean
}

export function normalizeFormat(format: string | undefined, filePath: string): SupportedFileFormat {
  const rawFormat = (format || path.extname(filePath).slice(1)).toLowerCase()
  if (SUPPORTED_FILE_FORMATS.includes(rawFormat as SupportedFileFormat)) {
    return rawFormat as SupportedFileFormat
  }
  throw new McpError(
    ErrorCode.InvalidParams,
    `Unsupported file format: ${rawFormat || '(empty)'}. Supported formats: ${SUPPORTED_FILE_FORMATS.join(', ')}`
  )
}

export function normalizeRows(rows: CellValue[][] | undefined, content: string): string[][] {
  if (Array.isArray(rows) && rows.length > 0) {
    return rows.map((row) =>
      Array.isArray(row) ? row.map((cell) => stringifyCell(cell)) : [stringifyCell(row as any)]
    )
  }

  const trimmed = content.trim()
  if (!trimmed) return [['Content'], ['']]

  return trimmed.split(/\r?\n/).map((line) => {
    if (line.includes('\t')) return line.split('\t').map((cell) => cell.trim())
    if (line.includes(',')) return splitCsvLine(line)
    return [line.trim()]
  })
}

export async function createOutputBuffer(options: OutputBufferOptions): Promise<Buffer> {
  switch (options.format) {
    case 'md':
    case 'txt':
      return Buffer.from(options.content || options.title, 'utf-8')
    case 'csv':
      return Buffer.from('\uFEFF' + toCsv(options.rows), 'utf-8')
    case 'docx':
      return await createDocxBuffer(
        options.title,
        options.content,
        options.rows,
        options.assets,
        options.style,
        options.productQuality
      )
    case 'xlsx':
      return createXlsxBuffer(options.workbook, options.rows, options.title, options.productQuality)
    case 'pptx':
      return await createPptxBuffer(
        options.slides,
        options.assets,
        options.style,
        options.referenceProfile,
        options.productQuality
      )
    case 'pdf':
      return await createPdfBuffer(options.title, options.content, options.assets, options.style)
  }
}

function toCsv(rows: string[][]) {
  return rows.map((row) => row.map(csvEscape).join(',')).join('\r\n')
}

function splitCsvLine(line: string) {
  const cells: string[] = []
  let current = ''
  let inQuotes = false

  for (let i = 0; i < line.length; i++) {
    const char = line[i]
    if (char === '"' && line[i + 1] === '"') {
      current += '"'
      i++
    } else if (char === '"') {
      inQuotes = !inQuotes
    } else if (char === ',' && !inQuotes) {
      cells.push(current.trim())
      current = ''
    } else {
      current += char
    }
  }
  cells.push(current.trim())
  return cells
}

function csvEscape(value: string) {
  if (!/[",\r\n]/.test(value)) return value
  return `"${value.replace(/"/g, '""')}"`
}

function stringifyCell(cell: CellValue) {
  return cell === null || cell === undefined ? '' : String(cell)
}
