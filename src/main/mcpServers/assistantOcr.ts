import { randomUUID } from 'node:crypto'
import { type BigIntStats, constants as fsConstants } from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'

import { loggerService } from '@logger'
import { ocrService } from '@main/services/ocr/OcrService'
import { VisionOcrError } from '@main/services/vision/visionOcrError'
import type { VisionOcrCallback } from '@main/services/vision/visionOcrService'
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js'
import {
  BuiltinOcrProviderIds,
  FILE_TYPE,
  type ImageFileMetadata,
  type OcrProvider,
  type OcrResult,
  type OcrTask
} from '@types'
import { app } from 'electron'
import { PDFParse } from 'pdf-parse'
import sharp from 'sharp'

import { isUnsupportedControlCharacter, stripUnsupportedControlCharacters } from './assistantText'

const logger = loggerService.withContext('MCPServer:Assistant')

export const SUPPORTED_OCR_IMAGE_EXTENSIONS = new Set([
  '.bmp',
  '.gif',
  '.jpeg',
  '.jpg',
  '.png',
  '.tif',
  '.tiff',
  '.webp'
])

export const MAX_OCR_RESPONSE_CHARS = 120_000
export const MAX_OCR_FILE_BYTES = 100 * 1024 * 1024
export const MAX_OCR_PDF_PAGES = 50
export const MAX_OCR_VISION_PAGES_PER_CALL = 20
export const MAX_OCR_VISION_CONCURRENCY = 3
export const OCR_VISION_PAGE_TIMEOUT_MS = 45_000
export const OCR_INTERNAL_BUDGET_MS = 185_000
const MAX_RENDER_PIXELS = 40_000_000
const MAX_RENDER_EDGE = 1800
const LOCAL_OCR_TASK_TIMEOUT_MS = 60_000

export type OcrMode = 'auto' | 'fast' | 'accurate'
export type OcrUpgradeReason =
  | 'local_empty'
  | 'low_text_quality'
  | 'table_structure_risk'
  | 'formula_structure_risk'
  | 'explicit_accurate'
export type OcrPageStatus =
  | 'local_success'
  | 'vision_success'
  | 'local_fallback'
  | 'blank'
  | 'unreadable'
  | 'vision_limit_reached'
  | 'timeout'
  | 'failed'
export type OcrTopLevelStatus = 'completed' | 'completed_with_warnings' | 'partial' | 'failed' | 'cancelled'
export type OcrEngineMode = 'local' | 'vision' | 'local_fallback' | 'none'

export interface OcrFileArgs {
  file_path?: string
  mode?: OcrMode
  provider?: 'auto' | 'system' | 'tesseract'
  languages?: Array<'zh-cn' | 'zh-tw' | 'en-us'>
  pages?: number[]
  max_pages?: number
  output_path?: string
  overwrite?: boolean
}

type OcrLanguage = NonNullable<OcrFileArgs['languages']>[number]

export interface OcrLayoutRisk {
  high: boolean
  reason?: 'table_structure_risk' | 'formula_structure_risk'
  signals: string[]
  excludedAs?: 'code' | 'log' | 'numbered_list'
}

export interface OcrTextQuality {
  score: number
  shouldFallback: boolean
  characterCount: number
  lineBreaks: number
  cjkSpacingRatio: number
  isolatedLetterRatio: number
  joinedWordRatio?: number
  invalidCharacters: number
  paragraphCount?: number
  scriptMismatchCharacters?: number
}

export interface OcrPageResult {
  page: number
  status: OcrPageStatus
  provider: string
  engineMode: OcrEngineMode
  text: string
  quality: OcrTextQuality
  layoutRisk?: OcrLayoutRisk
  upgradeReason?: OcrUpgradeReason
  visionModel?: string
  candidateCount: number
  confidence?: number
  error?: string
}

export interface OcrExecutionContext {
  mode?: OcrMode
  signal?: AbortSignal
  visionEnabled?: boolean
  visionModel?: string
  offlineOnly?: boolean
  extractVisionOcr?: VisionOcrCallback
  budgetMs?: number
}

export interface OcrRunResult {
  status: OcrTopLevelStatus
  pages: OcrPageResult[]
  totalPages: number
  limited: boolean
  remainingPages: number[]
  failedPages: number[]
  visionPagesUsed: number
  visionModel?: string
  cancelled: boolean
  budgetExhausted: boolean
}

interface OcrCandidate {
  provider: 'system' | 'tesseract'
  label: string
  rawText: string
  text: string
  lines?: OcrResult['lines']
  quality: OcrTextQuality
  confidence?: number
}

const CJK_CHARACTER_CLASS = '\\u3400-\\u4dbf\\u4e00-\\u9fff\\uf900-\\ufaff'

function emptyQuality(): OcrTextQuality {
  return {
    score: 0,
    shouldFallback: true,
    characterCount: 0,
    lineBreaks: 0,
    cjkSpacingRatio: 0,
    isolatedLetterRatio: 0,
    joinedWordRatio: 0,
    invalidCharacters: 0,
    paragraphCount: 0,
    scriptMismatchCharacters: 0
  }
}

function normalizeOcrText(rawText: string) {
  return stripUnsupportedControlCharacters(rawText.normalize('NFC').replace(/\r\n?/g, '\n'))
    .split('\n')
    .map((line) =>
      line
        .trim()
        .replace(new RegExp(`([${CJK_CHARACTER_CLASS}])[ \\t]+(?=[${CJK_CHARACTER_CLASS}])`, 'gu'), '$1')
        .replace(new RegExp(`([${CJK_CHARACTER_CLASS}])[ \\t]+([，。！？；：、）》】])`, 'gu'), '$1$2')
        .replace(new RegExp(`([（《【])[ \\t]+([${CJK_CHARACTER_CLASS}])`, 'gu'), '$1$2')
        .replace(/[ \t]{3,}/g, ' ')
    )
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function assessOcrTextQuality(rawText: string): OcrTextQuality {
  const normalizedLineEndings = rawText.replace(/\r\n?/g, '\n')
  const characterCount = [...normalizedLineEndings].filter((character) => !/\s/u.test(character)).length
  const lineBreaks = (normalizedLineEndings.match(/\n/g) ?? []).length
  const cjkCharacters = normalizedLineEndings.match(new RegExp(`[${CJK_CHARACTER_CLASS}]`, 'gu')) ?? []
  const cjkSpacing =
    normalizedLineEndings.match(new RegExp(`[${CJK_CHARACTER_CLASS}][ \\t]+(?=[${CJK_CHARACTER_CLASS}])`, 'gu')) ?? []
  const cjkSpacingRatio = cjkCharacters.length > 1 ? cjkSpacing.length / (cjkCharacters.length - 1) : 0
  const asciiWords = normalizedLineEndings.match(/[A-Za-z]+/g) ?? []
  const isolatedLetters = asciiWords.filter((word) => word.length === 1 && !/^[aAiI]$/.test(word)).length
  const isolatedLetterRatio = asciiWords.length > 0 ? isolatedLetters / asciiWords.length : 0
  const joinedWords = asciiWords.filter(
    (word) =>
      /(?:inthe|ofthe|tothe|andthe|forthe|forthis|withthe|fromthe|onthe|atthe|untilthe|untillast)$/iu.test(word) &&
      word.length >= 6
  ).length
  const joinedWordRatio = asciiWords.length > 0 ? joinedWords / asciiWords.length : 0
  const invalidCharacters = [...normalizedLineEndings].filter(
    (character) => character === '\ufffd' || isUnsupportedControlCharacter(character)
  ).length
  const longSingleLine = characterCount >= 320 && lineBreaks === 0

  let score = 100
  if (characterCount < 8) score -= 70
  else if (characterCount < 32) score -= 20
  if (longSingleLine) score -= 35
  score -= Math.min(35, cjkSpacingRatio * 55)
  score -= Math.min(20, isolatedLetterRatio * 80)
  score -= Math.min(20, joinedWordRatio * 100)
  score -= Math.min(30, invalidCharacters * 6)

  return {
    score: Math.max(0, Math.round(score * 10) / 10),
    shouldFallback:
      characterCount < 8 ||
      longSingleLine ||
      cjkSpacingRatio >= 0.08 ||
      isolatedLetterRatio >= 0.08 ||
      joinedWordRatio >= 0.02 ||
      invalidCharacters > 0,
    characterCount,
    lineBreaks,
    cjkSpacingRatio,
    isolatedLetterRatio,
    joinedWordRatio,
    invalidCharacters
  }
}

function chooseBestOcrCandidate(candidates: OcrCandidate[]) {
  const maximumCharacterCount = Math.max(...candidates.map((candidate) => candidate.quality.characterCount), 1)
  return candidates.reduce((best, candidate) => {
    const coverage = candidate.quality.characterCount / maximumCharacterCount
    const adjustedScore = candidate.quality.score - Math.max(0, 0.65 - coverage) * 50
    const bestCoverage = best.quality.characterCount / maximumCharacterCount
    const bestAdjustedScore = best.quality.score - Math.max(0, 0.65 - bestCoverage) * 50
    return adjustedScore > bestAdjustedScore ? candidate : best
  })
}

function createAssistantOcrProvider(
  providerId: 'system' | 'tesseract',
  languages: OcrLanguage[],
  preprocess: 'auto' | 'high-contrast' = 'auto',
  offlineOnly = false
): OcrProvider {
  if (providerId === BuiltinOcrProviderIds.system) {
    return {
      id: providerId,
      name: 'System OCR',
      capabilities: { image: true },
      config: { langs: languages, preprocess, ...(offlineOnly ? { offlineOnly: true } : {}) }
    } as OcrProvider
  }

  const languageMap = {
    'zh-cn': 'chi_sim',
    'zh-tw': 'chi_tra',
    'en-us': 'eng'
  } as const
  return {
    id: providerId,
    name: 'Tesseract',
    capabilities: { image: true },
    config: {
      langs: Object.fromEntries(languages.map((language) => [languageMap[language], true])),
      preprocess,
      ...(offlineOnly ? { offlineOnly: true } : {})
    }
  } as OcrProvider
}

const LIKELY_TRADITIONAL_CHARACTERS = new Set([
  ...'\u5E7E\u8207\u70BA\u65BC\u9577\u9580\u958B\u95DC\u5F8C\u88E1\u9019\u500B\u4F86\u6642\u6703\u767C\u73FE\u61C9\u5C0D\u904E\u9084\u842C\u7121\u4E26\u696D\u6771\u8ECA\u66F8\u570B\u83EF\u81FA\u7063\u5B78\u7FD2\u9AD4\u52D9\u7368\u96E2\u8CA1\u986F\u8C9D\u5167\u7372\u9EE8\u54E1\u9078\u8209\u64D4\u8A72\u7A2E\u932F\u8655\u8CC7\u8A0A\u5BE6\u969B'
])

function formatOcrResult(result: OcrResult) {
  const rawText = normalizeOcrPunctuation(result.text)
  const lines = result.lines?.filter((line) => line.text.trim()) ?? []
  if (lines.length < 2) return rawText

  const structured: string[] = []
  let previousParagraph: number | undefined
  for (const line of lines) {
    if (
      structured.length > 0 &&
      line.paragraph !== undefined &&
      previousParagraph !== undefined &&
      line.paragraph !== previousParagraph
    ) {
      structured.push('')
    }
    structured.push(line.text)
    previousParagraph = line.paragraph
  }
  const structuredText = normalizeOcrPunctuation(structured.join('\n'))
  return visibleOcrCharacterCount(structuredText) >= visibleOcrCharacterCount(rawText) * 0.7 ? structuredText : rawText
}

function normalizeOcrPunctuation(rawText: string) {
  return normalizeOcrText(rawText)
    .split('\n')
    .map((line) =>
      line
        .replace(
          new RegExp(
            `([${CJK_CHARACTER_CLASS}])[ \\t]+([\\uFF0C\\u3002\\uFF01\\uFF1F\\uFF1B\\uFF1A\\u3001\\uFF09\\u300B\\u3011])`,
            'gu'
          ),
          '$1$2'
        )
        .replace(new RegExp(`([\\uFF08\\u300A\\u3010])[ \\t]+([${CJK_CHARACTER_CLASS}])`, 'gu'), '$1$2')
        .replace(/[ \t]+([,.;:!?])/g, '$1')
    )
    .join('\n')
}

export function assessOcrCandidateQuality(text: string, languages: OcrLanguage[], confidence?: number): OcrTextQuality {
  const quality = assessOcrTextQuality(text)
  const scriptMismatchCharacters =
    languages.includes('zh-cn') && !languages.includes('zh-tw')
      ? [...text].filter((character) => LIKELY_TRADITIONAL_CHARACTERS.has(character)).length
      : 0
  const paragraphCount = text.split(/\n\s*\n/).filter((paragraph) => paragraph.trim()).length
  let score = quality.score - Math.min(25, scriptMismatchCharacters * 1.5)
  if (confidence !== undefined && confidence < 70) score -= Math.min(25, (70 - confidence) * 0.6)
  if (confidence !== undefined) score = Math.min(score, confidence)
  return {
    ...quality,
    score: Math.max(0, Math.round(score * 10) / 10),
    shouldFallback:
      quality.shouldFallback || scriptMismatchCharacters >= 4 || (confidence !== undefined && confidence < 55),
    paragraphCount,
    scriptMismatchCharacters
  }
}

const MATH_UNICODE_RE = /[∫∑∏√∂∇±×÷≈≠≤≥∞∈∉⊂⊃∪∩∀∃⇒⇔→←αβγδεζηθλμνξπρστυφχψωΔΣΠΩ]/gu
const MATH_SUPER_SUB_RE = /[²³⁴⁵⁶⁷⁸⁹⁰¹⁻⁺₀₁₂₃₄₅₆₇₈₉]/gu
const MATH_EQUATION_LINE_RE =
  /(?:[a-zA-Z]\s*\([a-zA-Z0-9,\s]+\)\s*=|\b(?:sin|cos|tan|log|ln|lim|det|exp)\s*\(|\bd[a-z]\s*\/\s*d[a-z]\b|[a-zA-Z]\^[0-9{(])/u
const INVOICE_FINANCE_KEYWORDS = [
  /发票/u,
  /税额/u,
  /税率/u,
  /价税合计/u,
  /金额/u,
  /单价/u,
  /数量/u,
  /小计/u,
  /合计/u,
  /总计/u,
  /营业收入/u,
  /净利润/u,
  /资产负债/u,
  /利润表/u,
  /现金流量/u,
  /同比/u,
  /环比/u,
  /\binvoice\b/i,
  /\bsubtotal\b/i,
  /\btax\b/i,
  /\btotal\b/i,
  /\bamount\b/i,
  /\bqty\b/i,
  /\bunit\s+price\b/i,
  /\bbalance\s+sheet\b/i,
  /\brevenue\b/i
]
const NUMERIC_TOKEN_RE =
  /(?:[¥$€£￥]\s*\d[\d,]*(?:\.\d+)?|[+-]?\d[\d,]*(?:\.\d+)?%|\b\d{4}[-/.]\d{1,2}[-/.]\d{1,2}\b|[+-]?\d{1,3}(?:,\d{3})+(?:\.\d+)?|[+-]?\d+\.\d+|\b\d{2,}\b)/g
const CODE_LINE_RE =
  /(?:^\s*(?:import|export|const|let|var|function|class|interface|type|return|if|else|for|while|switch|try|catch|def|async|await|public|private|protected|package|#include)\b|=>|===|!==|\{\s*$|\}\s*[;,]?\s*$|;\s*$|^\s*\/\/|^\s*\/\*|\bconsole\.\w+\()/
const LOG_LINE_RE =
  /(?:^\s*(?:\[\d{2,4}[-/:]\d{2}[-/:]\d{2}|\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}|\d{2}:\d{2}:\d{2}(?:\.\d+)?)\b|\b(?:INFO|WARN|WARNING|ERROR|DEBUG|TRACE|FATAL)\b.*(?:\[|\b\w+=\S+))/
const SIMPLE_LIST_LINE_RE = /^\s*(?:\d+[.)]|\(\d+\)|[-*•])\s+\S+/

function extractNumbers(text: string): string[] {
  return (text.match(/\d+(?:[.,]\d+)*/g) ?? []).map((token) => token.replace(/,/g, ''))
}

function hasBboxMultiColumn(lines?: OcrResult['lines']): boolean {
  const boxes = (lines ?? [])
    .map((line) => line.bbox)
    .filter((bbox): bbox is NonNullable<NonNullable<OcrResult['lines']>[number]['bbox']> => {
      return Boolean(bbox && Number.isFinite(bbox.x0) && Number.isFinite(bbox.y0) && bbox.x1 > bbox.x0 && bbox.y1 > bbox.y0)
    })
  if (boxes.length < 4) return false

  let sideBySidePairs = 0
  for (let i = 0; i < boxes.length; i++) {
    for (let j = i + 1; j < boxes.length; j++) {
      const a = boxes[i]
      const b = boxes[j]
      const overlapY = Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0)
      const minHeight = Math.min(a.y1 - a.y0, b.y1 - b.y0)
      if (minHeight > 0 && overlapY / minHeight >= 0.4) {
        const gapX = Math.max(a.x0 - b.x1, b.x0 - a.x1)
        if (gapX >= 15) sideBySidePairs++
      }
    }
  }
  if (sideBySidePairs >= 2) return true

  // Check for >= 2 distinct vertical left-edge column clusters
  const sortedX = boxes.map((bbox) => bbox.x0).sort((a, b) => a - b)
  const clusters: number[][] = []
  for (const x of sortedX) {
    const cluster = clusters.find((group) => Math.abs(group[0] - x) <= 25)
    if (cluster) cluster.push(x)
    else clusters.push([x])
  }
  const majorClusters = clusters.filter((group) => group.length >= 3)
  if (majorClusters.length >= 2) {
    const span = majorClusters[majorClusters.length - 1][0] - majorClusters[0][0]
    if (span >= 60) return true
  }
  return false
}

function hasCrossEngineLayoutDivergence(
  candidates?: Array<{ rawText: string; text: string }>
): boolean {
  if (!candidates || candidates.length < 2) return false
  for (let i = 0; i < candidates.length; i++) {
    for (let j = i + 1; j < candidates.length; j++) {
      const a = candidates[i]
      const b = candidates[j]
      const lenA = visibleOcrCharacterCount(a.text)
      const lenB = visibleOcrCharacterCount(b.text)
      if (Math.min(lenA, lenB) < 20) continue
      const lengthRatio = Math.min(lenA, lenB) / Math.max(lenA, lenB)
      if (lengthRatio < 0.65) continue

      const linesA = a.rawText.split(/\r?\n/).filter((line) => line.trim()).length
      const linesB = b.rawText.split(/\r?\n/).filter((line) => line.trim()).length
      const lineDiff = Math.abs(linesA - linesB)
      // Windows WinRT system OCR flattens newlines into a single line (lines === 1).
      // Only treat line-count divergence as multi-column table risk when both engines preserve line breaks.
      if (Math.min(linesA, linesB) >= 2 && lineDiff >= 3 && lineDiff / Math.max(linesA, linesB, 1) >= 0.35) {
        return true
      }

      const numsA = extractNumbers(a.rawText)
      const numsB = extractNumbers(b.rawText)
      if (numsA.length >= 4 && numsB.length >= 4 && numsA.length === numsB.length) {
        const sameBag = [...numsA].sort().join('|') === [...numsB].sort().join('|')
        const sameOrder = numsA.join('|') === numsB.join('|')
        if (sameBag && !sameOrder) return true
      }
    }
  }
  return false
}

/**
 * Assess structural/layout risk BEFORE normalizeOcrText() compresses whitespace.
 * Detects tables, invoices/financial statements, multi-column layouts, math formulas,
 * and cross-engine layout/numeric ordering divergence while excluding ordinary code,
 * logs, and simple numbered lists.
 */
export function assessOcrLayoutRisk(input: {
  rawText: string
  lines?: OcrResult['lines']
  candidates?: Array<{ rawText: string; text: string }>
}): OcrLayoutRisk {
  const rawNormalizedNewlines = input.rawText.replace(/\r\n?/g, '\n')
  const nonEmptyLines = rawNormalizedNewlines.split('\n').filter((line) => line.trim().length > 0)
  if (nonEmptyLines.length === 0) {
    return { high: false, signals: [] }
  }

  const mathUnicodeMatches = rawNormalizedNewlines.match(MATH_UNICODE_RE) ?? []
  const mathSuperSubMatches = rawNormalizedNewlines.match(MATH_SUPER_SUB_RE) ?? []
  const invoiceKeywordHits = INVOICE_FINANCE_KEYWORDS.filter((re) => re.test(rawNormalizedNewlines)).length

  // False-positive protection: logs
  const logLines = nonEmptyLines.filter((line) => LOG_LINE_RE.test(line)).length
  if (logLines >= 3 && logLines / nonEmptyLines.length >= 0.4 && invoiceKeywordHits < 3 && mathUnicodeMatches.length < 3) {
    return { high: false, signals: [], excludedAs: 'log' }
  }

  // False-positive protection: source code
  const codeLines = nonEmptyLines.filter((line) => CODE_LINE_RE.test(line)).length
  if (
    codeLines >= 3 &&
    codeLines / nonEmptyLines.length >= 0.3 &&
    invoiceKeywordHits < 3 &&
    mathUnicodeMatches.length < 3
  ) {
    return { high: false, signals: [], excludedAs: 'code' }
  }

  // Formula signals
  const equationLines = nonEmptyLines.filter((line) => MATH_EQUATION_LINE_RE.test(line)).length
  const distinctMathSymbols = new Set(mathUnicodeMatches).size
  const hasFormulaRisk =
    mathUnicodeMatches.length >= 3 ||
    (distinctMathSymbols >= 2 && /[=]/.test(rawNormalizedNewlines)) ||
    (mathUnicodeMatches.length >= 1 && mathSuperSubMatches.length >= 2) ||
    equationLines >= 2

  // Table / financial / multi-column signals (measured on RAW text before whitespace compression)
  const numericColumnRows = nonEmptyLines.filter((line) => {
    const tokens = line.match(NUMERIC_TOKEN_RE) ?? []
    return tokens.length >= 2
  }).length
  const whitespaceColumnRows = nonEmptyLines.filter((line) => {
    const trimmed = line.trim()
    const parts = trimmed.split(/\t| {2,}/).filter((part) => part.trim().length > 0)
    return parts.length >= 2
  }).length
  const shortFragmentLines = nonEmptyLines.filter((line) => visibleOcrCharacterCount(line) <= 12).length
  const numericShortLines = nonEmptyLines.filter((line) => {
    const visible = visibleOcrCharacterCount(line)
    return visible <= 16 && (line.match(NUMERIC_TOKEN_RE)?.length ?? 0) >= 1
  }).length
  const totalNumericTokens = (rawNormalizedNewlines.match(NUMERIC_TOKEN_RE) ?? []).length

  const hasDenseShortFragments =
    nonEmptyLines.length >= 8 &&
    shortFragmentLines / nonEmptyLines.length >= 0.6 &&
    numericShortLines >= 3
  const hasInvoiceFinance = invoiceKeywordHits >= 3 && totalNumericTokens >= 2
  const hasBboxColumns = hasBboxMultiColumn(input.lines)
  const hasCrossEngineDivergence = hasCrossEngineLayoutDivergence(input.candidates)

  // False-positive protection: simple numbered/bulleted prose lists without tabular/formula evidence
  const listLines = nonEmptyLines.filter((line) => SIMPLE_LIST_LINE_RE.test(line)).length
  if (
    listLines >= 3 &&
    listLines / nonEmptyLines.length >= 0.5 &&
    !hasFormulaRisk &&
    !hasInvoiceFinance &&
    !hasBboxColumns &&
    !hasCrossEngineDivergence &&
    whitespaceColumnRows < 3 &&
    numericColumnRows < 3 &&
    !hasDenseShortFragments
  ) {
    return { high: false, signals: [], excludedAs: 'numbered_list' }
  }

  const signals: string[] = []
  if (hasFormulaRisk) signals.push('formula_symbol_cluster')
  if (numericColumnRows >= 3) signals.push('numeric_column_rows')
  if (whitespaceColumnRows >= 3) signals.push('whitespace_columns')
  if (hasDenseShortFragments) signals.push('dense_short_fragment_lines')
  if (hasBboxColumns) signals.push('bbox_multicolumn')
  if (hasInvoiceFinance) signals.push('invoice_finance_fields')
  if (hasCrossEngineDivergence) signals.push('cross_engine_layout_divergence')

  const hasTableRisk =
    hasBboxColumns ||
    hasInvoiceFinance ||
    hasCrossEngineDivergence ||
    numericColumnRows >= 3 ||
    hasDenseShortFragments ||
    (whitespaceColumnRows >= 3 && (numericColumnRows >= 2 || totalNumericTokens >= 3))

  if (hasTableRisk) {
    return { high: true, reason: 'table_structure_risk', signals }
  }
  if (hasFormulaRisk) {
    return { high: true, reason: 'formula_structure_risk', signals }
  }
  return { high: false, signals }
}

function chooseBestOcrCandidateV2(candidates: OcrCandidate[]) {
  const baseline = chooseBestOcrCandidate(candidates)
  const maximumCharacterCount = Math.max(...candidates.map((candidate) => candidate.quality.characterCount), 1)
  return candidates.reduce((best, candidate) => {
    const score = adjustedOcrCandidateScore(candidate, maximumCharacterCount)
    const bestScore = adjustedOcrCandidateScore(best, maximumCharacterCount)
    if (score === bestScore) return candidate === baseline ? candidate : best
    return score > bestScore ? candidate : best
  }, baseline)
}

function adjustedOcrCandidateScore(candidate: OcrCandidate, maximumCharacterCount: number) {
  const coverage = candidate.quality.characterCount / maximumCharacterCount
  return candidate.quality.score - Math.max(0, 0.65 - coverage) * 50
}

function visibleOcrCharacterCount(value: string) {
  return [...value].filter((character) => !/\s/u.test(character)).length
}

function shouldCompareOcrEngines(languages: OcrLanguage[]) {
  return languages.includes('en-us') && (languages.includes('zh-cn') || languages.includes('zh-tw'))
}

export function formatOcrPages(pages: OcrPageResult[], totalPages: number, format: 'markdown' | 'text') {
  return pages
    .filter((entry) => entry.text.trim().length > 0)
    .map((entry) => {
      if (totalPages <= 1) return entry.text.trim()
      const heading = format === 'markdown' ? `## Page ${entry.page}` : `===== Page ${entry.page} =====`
      return `${heading}\n\n${entry.text.trim()}`
    })
    .join('\n\n')
    .trim()
}

function fileIdentity(stat: BigIntStats) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs, stat.nlink].join(':')
}

async function readSafePdfBytes(filePath: string, signal?: AbortSignal): Promise<Buffer> {
  signal?.throwIfAborted()
  const before = await fsp.lstat(filePath, { bigint: true })
  if (!before.isFile()) {
    throw new McpError(ErrorCode.InvalidParams, `OCR input is not a regular file: ${filePath}`)
  }
  if (before.size > BigInt(MAX_OCR_FILE_BYTES)) {
    throw new McpError(ErrorCode.InvalidParams, 'OCR input exceeds the 100MB limit')
  }
  const fd = await fsp.open(filePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0))
  try {
    const opened = await fd.stat({ bigint: true })
    if (!opened.isFile() || fileIdentity(opened) !== fileIdentity(before)) {
      throw new Error('PDF file changed while opening')
    }
    const size = Number(opened.size)
    const buffer = Buffer.alloc(size)
    for (let offset = 0; offset < size; ) {
      signal?.throwIfAborted()
      const { bytesRead } = await fd.read(buffer, offset, Math.min(size - offset, 1024 * 1024), offset)
      if (!bytesRead) throw new Error('PDF file changed during read')
      offset += bytesRead
    }
    const afterFd = await fd.stat({ bigint: true })
    const afterPath = await fsp.lstat(filePath, { bigint: true })
    if (fileIdentity(afterFd) !== fileIdentity(before) || fileIdentity(afterPath) !== fileIdentity(before)) {
      throw new Error('PDF file changed during read')
    }
    if (buffer.toString('ascii', 0, 5) !== '%PDF-') {
      throw new McpError(ErrorCode.InvalidParams, 'OCR input is not a valid PDF file')
    }
    return buffer
  } finally {
    await fd.close()
  }
}

async function boundRenderedPageImage(rawBuffer: Buffer, signal?: AbortSignal): Promise<Buffer> {
  signal?.throwIfAborted()
  const image = sharp(rawBuffer, { limitInputPixels: MAX_RENDER_PIXELS, failOn: 'error' })
  const { width, height } = await image.metadata()
  signal?.throwIfAborted()
  if (!width || !height || width * height > MAX_RENDER_PIXELS) {
    throw new Error('Rendered PDF page exceeds pixel limit')
  }
  if (width <= MAX_RENDER_EDGE && height <= MAX_RENDER_EDGE) {
    return rawBuffer
  }
  const resized = await image
    .resize(MAX_RENDER_EDGE, MAX_RENDER_EDGE, { fit: 'inside', withoutEnlargement: true })
    .png()
    .toBuffer()
  signal?.throwIfAborted()
  return resized
}

function isCancellationError(error: unknown, signal?: AbortSignal): boolean {
  if (signal) {
    return signal.aborted && signal.reason?.name !== 'TimeoutError'
  }
  if (error instanceof VisionOcrError) return error.code === 'cancelled'
  return (error as { name?: string } | undefined)?.name === 'AbortError'
}

function isTimeoutError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted && signal.reason?.name === 'TimeoutError') return true
  if (error instanceof VisionOcrError) return error.code === 'timeout'
  return (error as { name?: string } | undefined)?.name === 'TimeoutError'
}

function createSemaphore(limit: number) {
  let active = 0
  const waiters: Array<() => void> = []
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active >= limit) {
      await new Promise<void>((resolve) => waiters.push(resolve))
    }
    active++
    try {
      return await fn()
    } finally {
      active--
      waiters.shift()?.()
    }
  }
}

function computeTopLevelStatus(options: {
  pages: OcrPageResult[]
  remainingPages: number[]
  failedPages: number[]
  cancelled: boolean
}): OcrTopLevelStatus {
  const { pages, remainingPages, failedPages, cancelled } = options
  if (cancelled) return 'cancelled'
  const succeededCount = pages.filter((entry) =>
    ['local_success', 'vision_success', 'local_fallback', 'blank', 'vision_limit_reached'].includes(entry.status)
  ).length
  if (succeededCount === 0 && (failedPages.length > 0 || remainingPages.length > 0)) {
    return 'failed'
  }
  if (remainingPages.length > 0 || failedPages.length > 0) {
    return 'partial'
  }
  const hasWarnings = pages.some(
    (entry) =>
      entry.status === 'local_fallback' ||
      entry.status === 'vision_limit_reached' ||
      (entry.status !== 'vision_success' && entry.quality.shouldFallback)
  )
  return hasWarnings ? 'completed_with_warnings' : 'completed'
}

interface LocalImageOcrOutcome {
  provider: string
  text: string
  quality: OcrTextQuality
  layoutRisk: OcrLayoutRisk
  candidateCount: number
  confidence?: number
  errors: string[]
}

async function runLocalOcrOnFile(options: {
  filePath: string
  provider: NonNullable<OcrFileArgs['provider']>
  languages: OcrLanguage[]
  offlineOnly: boolean
  operationId: string
  deadline: number
  signal?: AbortSignal
}): Promise<LocalImageOcrOutcome | undefined> {
  const { filePath, provider, languages, offlineOnly, operationId, deadline, signal } = options
  signal?.throwIfAborted()
  const stat = await fsp.stat(filePath)
  const metadata: ImageFileMetadata = {
    id: randomUUID(),
    name: path.basename(filePath),
    origin_name: path.basename(filePath),
    path: filePath,
    size: stat.size,
    ext: path.extname(filePath).toLowerCase(),
    type: FILE_TYPE.IMAGE,
    created_at: stat.birthtime.toISOString(),
    count: 1
  }
  const availableProviders = new Set(ocrService.listProviderIds())
  const errors: string[] = []
  const candidates: OcrCandidate[] = []

  const runCandidate = async (
    providerId: 'system' | 'tesseract',
    label: string = providerId,
    preprocess: 'auto' | 'high-contrast' = 'auto'
  ) => {
    signal?.throwIfAborted()
    if (!availableProviders.has(providerId)) {
      errors.push(`${label}: provider unavailable`)
      return undefined
    }
    const taskId = randomUUID()
    const task: OcrTask = {
      operationId,
      taskId,
      deadline: Math.min(deadline, Date.now() + LOCAL_OCR_TASK_TIMEOUT_MS),
      ...(offlineOnly ? { offlineOnly: true } : {})
    }
    try {
      const ocrProvider = createAssistantOcrProvider(providerId, languages, preprocess, offlineOnly)
      const result = await ocrService.ocr(metadata, ocrProvider, task)
      signal?.throwIfAborted()
      const text = formatOcrResult(result)
      if (!text) {
        errors.push(`${label}: empty result`)
        return undefined
      }

      const candidate: OcrCandidate = {
        provider: providerId,
        label,
        rawText: result.text,
        text,
        lines: result.lines,
        quality: assessOcrCandidateQuality(text, languages, result.confidence),
        confidence: result.confidence
      }
      candidates.push(candidate)
      return candidate
    } catch (error) {
      if (isCancellationError(error, signal)) throw error
      errors.push(`${label}: ${error instanceof Error ? error.message : String(error)}`)
      return undefined
    }
  }

  if (provider !== 'auto') {
    const requestedProvider = provider === 'system' ? BuiltinOcrProviderIds.system : BuiltinOcrProviderIds.tesseract
    const candidate = await runCandidate(requestedProvider)
    if (candidate) {
      const layoutRisk = assessOcrLayoutRisk({ rawText: candidate.rawText, lines: candidate.lines })
      return {
        provider: candidate.label,
        text: candidate.text,
        quality: candidate.quality,
        layoutRisk,
        candidateCount: 1,
        confidence: candidate.confidence,
        errors
      }
    }
    return undefined
  }

  const systemCandidate = await runCandidate(BuiltinOcrProviderIds.system)
  const compareEngines = shouldCompareOcrEngines(languages)
  if (!systemCandidate || compareEngines || systemCandidate.quality.shouldFallback) {
    await runCandidate(BuiltinOcrProviderIds.tesseract)
  }

  if (candidates.length > 0 && candidates.every((candidate) => candidate.quality.shouldFallback)) {
    await runCandidate(BuiltinOcrProviderIds.tesseract, 'tesseract-high-contrast', 'high-contrast')
  }

  if (candidates.length > 0) {
    const selected = chooseBestOcrCandidateV2(candidates)
    const layoutRisk = assessOcrLayoutRisk({
      rawText: selected.rawText,
      lines: selected.lines,
      candidates: candidates.map((candidate) => ({ rawText: candidate.rawText, text: candidate.text }))
    })
    logger.debug('Selected OCR result after quality fallback', {
      selected: selected.label,
      layoutRisk,
      candidates: candidates.map((candidate) => ({
        provider: candidate.label,
        confidence: candidate.confidence,
        ...candidate.quality
      }))
    })
    return {
      provider: selected.label,
      text: selected.text,
      quality: selected.quality,
      layoutRisk,
      candidateCount: candidates.length,
      confidence: selected.confidence,
      errors
    }
  }

  return undefined
}

function shouldDisableVisionForSession(error: unknown): boolean {
  if (!(error instanceof VisionOcrError)) return false
  return [
    'daily_quota_exhausted',
    'vision_unsupported',
    'unsupported_protocol',
    'upload_denied',
    'turn_invalid'
  ].includes(error.code)
}

function resolveStrategy(provider: NonNullable<OcrFileArgs['provider']>, ctx: OcrExecutionContext) {
  const mode: OcrMode = ctx.mode ?? 'auto'
  const explicitLocal = provider !== 'auto' || mode === 'fast'
  const offlineOnly = explicitLocal || ctx.offlineOnly === true
  const visionAllowed = !explicitLocal && Boolean(ctx.visionEnabled && ctx.extractVisionOcr && !ctx.offlineOnly)
  const visionModel = ctx.visionModel ?? ctx.extractVisionOcr?.modelId
  return { mode, offlineOnly, visionAllowed, visionModel }
}

async function callVisionPage(options: {
  sourceFilePath: string
  imageBytes?: Buffer
  languages: OcrLanguage[]
  mode: 'auto' | 'accurate'
  extractVisionOcr: VisionOcrCallback
  deadline: number
  signal?: AbortSignal
}): Promise<string> {
  const { sourceFilePath, imageBytes, languages, mode, extractVisionOcr, deadline, signal } = options
  for (let attempt = 0; attempt < 2; attempt++) {
    signal?.throwIfAborted()
    const remainingMs = deadline - Date.now()
    if (remainingMs <= 0) throw new VisionOcrError('timeout')
    if (attempt > 0 && remainingMs < 15_000) throw new VisionOcrError('timeout')
    const timeoutMs = Math.min(OCR_VISION_PAGE_TIMEOUT_MS, remainingMs)
    const timeoutSignal = AbortSignal.timeout(timeoutMs)
    const pageSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal
    try {
      const text = await extractVisionOcr({
        file: sourceFilePath,
        ...(imageBytes ? { imageBytes } : {}),
        languages,
        mode,
        signal: pageSignal
      })
      signal?.throwIfAborted()
      return text.trim()
    } catch (error) {
      if (attempt === 0 && !signal?.aborted && isTimeoutError(error, pageSignal)) {
        continue
      }
      throw error
    }
  }
  throw new VisionOcrError('timeout')
}

export async function ocrImage(
  filePath: string,
  provider: NonNullable<OcrFileArgs['provider']>,
  languages: NonNullable<OcrFileArgs['languages']>,
  context: OcrExecutionContext = {}
): Promise<OcrRunResult> {
  const { mode, offlineOnly, visionAllowed, visionModel } = resolveStrategy(provider, context)
  const signal = context.signal
  const deadline = Date.now() + (context.budgetMs ?? OCR_INTERNAL_BUDGET_MS)
  const operationId = randomUUID()
  const onAbort = () => ocrService.tasks?.cancel(operationId)
  signal?.addEventListener('abort', onAbort, { once: true })

  try {
    if (signal?.aborted) {
      return {
        status: 'cancelled',
        pages: [],
        totalPages: 1,
        limited: false,
        remainingPages: [1],
        failedPages: [],
        visionPagesUsed: 0,
        cancelled: true,
        budgetExhausted: false
      }
    }

    let visionPagesUsed = 0

    if (mode === 'accurate' && visionAllowed && context.extractVisionOcr) {
      visionPagesUsed = 1
      try {
        const text = await callVisionPage({
          sourceFilePath: filePath,
          languages,
          mode: 'accurate',
          extractVisionOcr: context.extractVisionOcr,
          deadline,
          signal
        })
        const pageResult: OcrPageResult = {
          page: 1,
          status: text ? 'vision_success' : 'blank',
          provider: 'vision',
          engineMode: 'vision',
          text,
          quality: text ? { ...assessOcrCandidateQuality(text, languages), shouldFallback: false } : emptyQuality(),
          upgradeReason: 'explicit_accurate',
          visionModel,
          candidateCount: 1
        }
        return {
          status: 'completed',
          pages: [pageResult],
          totalPages: 1,
          limited: false,
          remainingPages: [],
          failedPages: [],
          visionPagesUsed,
          visionModel,
          cancelled: false,
          budgetExhausted: false
        }
      } catch (error) {
        if (isCancellationError(error, signal)) {
          return {
            status: 'cancelled',
            pages: [],
            totalPages: 1,
            limited: false,
            remainingPages: [1],
            failedPages: [],
            visionPagesUsed,
            cancelled: true,
            budgetExhausted: false
          }
        }
        const visionError = error instanceof Error ? error.message : String(error)
        const local = await runLocalOcrOnFile({
          filePath,
          provider,
          languages,
          offlineOnly,
          operationId,
          deadline,
          signal
        })
        if (local) {
          const pageResult: OcrPageResult = {
            page: 1,
            status: 'local_fallback',
            provider: local.provider,
            engineMode: 'local_fallback',
            text: local.text,
            quality: local.quality,
            layoutRisk: local.layoutRisk,
            upgradeReason: 'explicit_accurate',
            candidateCount: local.candidateCount,
            confidence: local.confidence,
            error: visionError
          }
          return {
            status: 'completed_with_warnings',
            pages: [pageResult],
            totalPages: 1,
            limited: false,
            remainingPages: [],
            failedPages: [],
            visionPagesUsed,
            cancelled: false,
            budgetExhausted: false
          }
        }
        const timedOut = isTimeoutError(error, signal)
        const failedPage: OcrPageResult = {
          page: 1,
          status: timedOut ? 'timeout' : 'failed',
          provider: 'none',
          engineMode: 'none',
          text: '',
          quality: emptyQuality(),
          upgradeReason: 'explicit_accurate',
          candidateCount: 0,
          error: visionError
        }
        return {
          status: 'failed',
          pages: [failedPage],
          totalPages: 1,
          limited: false,
          remainingPages: [],
          failedPages: [1],
          visionPagesUsed,
          cancelled: false,
          budgetExhausted: false
        }
      }
    }

    const local = await runLocalOcrOnFile({
      filePath,
      provider,
      languages,
      offlineOnly,
      operationId,
      deadline,
      signal
    })

    if (mode === 'auto' && visionAllowed && context.extractVisionOcr) {
      const upgradeReason: OcrUpgradeReason | undefined = !local
        ? 'local_empty'
        : local.quality.shouldFallback
          ? 'low_text_quality'
          : local.layoutRisk.high
            ? local.layoutRisk.reason
            : undefined

      if (upgradeReason) {
        visionPagesUsed = 1
        try {
          const text = await callVisionPage({
            sourceFilePath: filePath,
            languages,
            mode: 'auto',
            extractVisionOcr: context.extractVisionOcr,
            deadline,
            signal
          })
          const pageResult: OcrPageResult = {
            page: 1,
            status: text ? 'vision_success' : 'blank',
            provider: 'vision',
            engineMode: 'vision',
            text,
            quality: text ? { ...assessOcrCandidateQuality(text, languages), shouldFallback: false } : emptyQuality(),
            layoutRisk: local?.layoutRisk,
            upgradeReason,
            visionModel,
            candidateCount: (local?.candidateCount ?? 0) + 1
          }
          return {
            status: 'completed',
            pages: [pageResult],
            totalPages: 1,
            limited: false,
            remainingPages: [],
            failedPages: [],
            visionPagesUsed,
            visionModel,
            cancelled: false,
            budgetExhausted: false
          }
        } catch (error) {
          if (isCancellationError(error, signal)) {
            return {
              status: 'cancelled',
              pages: [],
              totalPages: 1,
              limited: false,
              remainingPages: [1],
              failedPages: [],
              visionPagesUsed,
              cancelled: true,
              budgetExhausted: false
            }
          }
          const visionError = error instanceof Error ? error.message : String(error)
          if (local) {
            const pageResult: OcrPageResult = {
              page: 1,
              status: 'local_fallback',
              provider: local.provider,
              engineMode: 'local_fallback',
              text: local.text,
              quality: local.quality,
              layoutRisk: local.layoutRisk,
              upgradeReason,
              candidateCount: local.candidateCount,
              confidence: local.confidence,
              error: visionError
            }
            return {
              status: 'completed_with_warnings',
              pages: [pageResult],
              totalPages: 1,
              limited: false,
              remainingPages: [],
              failedPages: [],
              visionPagesUsed,
              cancelled: false,
              budgetExhausted: false
            }
          }
          const timedOut = isTimeoutError(error, signal)
          const failedPage: OcrPageResult = {
            page: 1,
            status: timedOut ? 'timeout' : 'failed',
            provider: 'none',
            engineMode: 'none',
            text: '',
            quality: emptyQuality(),
            upgradeReason,
            candidateCount: 0,
            error: visionError
          }
          return {
            status: 'failed',
            pages: [failedPage],
            totalPages: 1,
            limited: false,
            remainingPages: [],
            failedPages: [1],
            visionPagesUsed,
            cancelled: false,
            budgetExhausted: false
          }
        }
      }
    }

    if (local) {
      const pageResult: OcrPageResult = {
        page: 1,
        status: 'local_success',
        provider: local.provider,
        engineMode: 'local',
        text: local.text,
        quality: local.quality,
        layoutRisk: local.layoutRisk,
        candidateCount: local.candidateCount,
        confidence: local.confidence
      }
      return {
        status: local.quality.shouldFallback ? 'completed_with_warnings' : 'completed',
        pages: [pageResult],
        totalPages: 1,
        limited: false,
        remainingPages: [],
        failedPages: [],
        visionPagesUsed: 0,
        cancelled: false,
        budgetExhausted: false
      }
    }

    const failedPage: OcrPageResult = {
      page: 1,
      status: 'failed',
      provider: 'none',
      engineMode: 'none',
      text: '',
      quality: emptyQuality(),
      candidateCount: 0,
      error: 'No requested OCR provider produced readable text.'
    }
    return {
      status: 'failed',
      pages: [failedPage],
      totalPages: 1,
      limited: false,
      remainingPages: [],
      failedPages: [1],
      visionPagesUsed: 0,
      cancelled: false,
      budgetExhausted: false
    }
  } catch (error) {
    if (isCancellationError(error, signal)) {
      return {
        status: 'cancelled',
        pages: [],
        totalPages: 1,
        limited: false,
        remainingPages: [1],
        failedPages: [],
        visionPagesUsed: 0,
        cancelled: true,
        budgetExhausted: false
      }
    }
    throw error
  } finally {
    signal?.removeEventListener('abort', onAbort)
  }
}

export async function ocrPdf(
  filePath: string,
  provider: NonNullable<OcrFileArgs['provider']>,
  languages: NonNullable<OcrFileArgs['languages']>,
  requestedPages?: number[],
  requestedMaxPages?: number,
  context: OcrExecutionContext = {}
): Promise<OcrRunResult> {
  const maxPages = Math.min(Math.max(Math.round(requestedMaxPages ?? 20), 1), MAX_OCR_PDF_PAGES)
  const { mode, offlineOnly, visionAllowed, visionModel } = resolveStrategy(provider, context)
  const signal = context.signal
  const deadline = Date.now() + (context.budgetMs ?? OCR_INTERNAL_BUDGET_MS)
  const operationId = randomUUID()
  const onAbort = () => ocrService.tasks?.cancel(operationId)
  signal?.addEventListener('abort', onAbort, { once: true })

  let parser: PDFParse | undefined
  let tempDir: string | undefined

  try {
    if (signal?.aborted) {
      return {
        status: 'cancelled',
        pages: [],
        totalPages: 0,
        limited: false,
        remainingPages: requestedPages ?? [],
        failedPages: [],
        visionPagesUsed: 0,
        cancelled: true,
        budgetExhausted: false
      }
    }

    const data = await readSafePdfBytes(filePath, signal)
    parser = new PDFParse({ data })
    const info = await parser.getInfo()
    const totalPages = info.total
    const selectedPages = requestedPages?.length
      ? [...new Set(requestedPages.map((page) => Math.round(page)))].filter((page) => page >= 1 && page <= totalPages)
      : Array.from({ length: Math.min(totalPages, maxPages) }, (_, index) => index + 1)

    if (selectedPages.length === 0) {
      throw new McpError(ErrorCode.InvalidParams, 'No valid PDF pages were selected for OCR')
    }
    if (selectedPages.length > maxPages) {
      throw new McpError(ErrorCode.InvalidParams, `Selected ${selectedPages.length} pages; max_pages is ${maxPages}`)
    }

    tempDir = await fsp.mkdtemp(path.join(app.getPath('temp'), 'zen-ocr-'))
    const resultsByPage = new Map<number, OcrPageResult>()
    const runWithVisionSlot = createSemaphore(MAX_OCR_VISION_CONCURRENCY)
    const inFlightVision = new Set<Promise<void>>()

    let visionPagesUsed = 0
    let visionDisabledError: string | undefined
    let cancelled = false
    let budgetExhausted = false

    const runLocalOnRenderedPng = async (pageNumber: number, pngBuffer: Buffer): Promise<LocalImageOcrOutcome | undefined> => {
      const pagePath = path.join(tempDir!, `page-${pageNumber}-${randomUUID()}.png`)
      await fsp.writeFile(pagePath, pngBuffer)
      try {
        return await runLocalOcrOnFile({
          filePath: pagePath,
          provider,
          languages,
          offlineOnly,
          operationId,
          deadline,
          signal
        })
      } finally {
        await fsp.unlink(pagePath).catch(() => undefined)
      }
    }

    for (const pageNumber of selectedPages) {
      if (signal?.aborted) {
        cancelled = true
        break
      }
      if (Date.now() >= deadline) {
        budgetExhausted = true
        break
      }

      // Bounded backpressure: wait if vision pool is at capacity before rendering another page buffer
      while (inFlightVision.size >= MAX_OCR_VISION_CONCURRENCY) {
        await Promise.race(inFlightVision)
        if (signal?.aborted) {
          cancelled = true
          break
        }
        if (Date.now() >= deadline) {
          budgetExhausted = true
          break
        }
      }
      if (cancelled || budgetExhausted) break

      // Render a single page at a time (never getScreenshot(allPages))
      let renderedPng: Buffer
      try {
        const rendered = await parser.getScreenshot({
          partial: [pageNumber],
          desiredWidth: MAX_RENDER_EDGE,
          imageBuffer: true,
          imageDataUrl: false
        })
        signal?.throwIfAborted()
        const rawPage = rendered.pages[0]?.data
        if (!rawPage || rawPage.length === 0) {
          resultsByPage.set(pageNumber, {
            page: pageNumber,
            status: 'unreadable',
            provider: 'none',
            engineMode: 'none',
            text: '',
            quality: emptyQuality(),
            candidateCount: 0,
            error: 'PDF page rendered an empty image buffer'
          })
          continue
        }
        renderedPng = await boundRenderedPageImage(Buffer.from(rawPage), signal)
      } catch (error) {
        if (isCancellationError(error, signal)) {
          cancelled = true
          break
        }
        resultsByPage.set(pageNumber, {
          page: pageNumber,
          status: 'unreadable',
          provider: 'none',
          engineMode: 'none',
          text: '',
          quality: emptyQuality(),
          candidateCount: 0,
          error: error instanceof Error ? error.message : String(error)
        })
        continue
      }

      if (mode === 'accurate' && visionAllowed && context.extractVisionOcr) {
        if (visionDisabledError) {
          const local = await runLocalOnRenderedPng(pageNumber, renderedPng).catch((error) => {
            if (isCancellationError(error, signal)) throw error
            return undefined
          })
          if (signal?.aborted) {
            cancelled = true
            break
          }
          resultsByPage.set(
            pageNumber,
            local
              ? {
                  page: pageNumber,
                  status: 'local_fallback',
                  provider: local.provider,
                  engineMode: 'local_fallback',
                  text: local.text,
                  quality: local.quality,
                  layoutRisk: local.layoutRisk,
                  upgradeReason: 'explicit_accurate',
                  candidateCount: local.candidateCount,
                  confidence: local.confidence,
                  error: visionDisabledError
                }
              : {
                  page: pageNumber,
                  status: 'failed',
                  provider: 'none',
                  engineMode: 'none',
                  text: '',
                  quality: emptyQuality(),
                  upgradeReason: 'explicit_accurate',
                  candidateCount: 0,
                  error: visionDisabledError
                }
          )
          continue
        }

        if (visionPagesUsed >= MAX_OCR_VISION_PAGES_PER_CALL) {
          const local = await runLocalOnRenderedPng(pageNumber, renderedPng).catch((error) => {
            if (isCancellationError(error, signal)) throw error
            return undefined
          })
          if (signal?.aborted) {
            cancelled = true
            break
          }
          resultsByPage.set(
            pageNumber,
            local
              ? {
                  page: pageNumber,
                  status: 'vision_limit_reached',
                  provider: local.provider,
                  engineMode: 'local_fallback',
                  text: local.text,
                  quality: local.quality,
                  layoutRisk: local.layoutRisk,
                  upgradeReason: 'explicit_accurate',
                  candidateCount: local.candidateCount,
                  confidence: local.confidence,
                  error: `Cloud vision limit (${MAX_OCR_VISION_PAGES_PER_CALL} unique pages per call) reached; fell back to local OCR.`
                }
              : {
                  page: pageNumber,
                  status: 'vision_limit_reached',
                  provider: 'none',
                  engineMode: 'none',
                  text: '',
                  quality: emptyQuality(),
                  upgradeReason: 'explicit_accurate',
                  candidateCount: 0,
                  error: `Cloud vision limit (${MAX_OCR_VISION_PAGES_PER_CALL} unique pages per call) reached.`
                }
          )
          continue
        }

        visionPagesUsed++
        const pageBuffer = renderedPng
        const task = runWithVisionSlot(async () => {
          try {
            const text = await callVisionPage({
              sourceFilePath: filePath,
              imageBytes: pageBuffer,
              languages,
              mode: 'accurate',
              extractVisionOcr: context.extractVisionOcr!,
              deadline,
              signal
            })
            resultsByPage.set(pageNumber, {
              page: pageNumber,
              status: text ? 'vision_success' : 'blank',
              provider: 'vision',
              engineMode: 'vision',
              text,
              quality: text ? { ...assessOcrCandidateQuality(text, languages), shouldFallback: false } : emptyQuality(),
              upgradeReason: 'explicit_accurate',
              visionModel,
              candidateCount: 1
            })
          } catch (error) {
            if (isCancellationError(error, signal)) {
              cancelled = true
              return
            }
            const visionError = error instanceof Error ? error.message : String(error)
            if (shouldDisableVisionForSession(error)) {
              visionDisabledError = visionError
            }
            const local = await runLocalOnRenderedPng(pageNumber, pageBuffer).catch((localErr) => {
              if (isCancellationError(localErr, signal)) {
                cancelled = true
                return undefined
              }
              return undefined
            })
            if (cancelled || signal?.aborted) {
              cancelled = true
              return
            }
            if (local) {
              resultsByPage.set(pageNumber, {
                page: pageNumber,
                status: 'local_fallback',
                provider: local.provider,
                engineMode: 'local_fallback',
                text: local.text,
                quality: local.quality,
                layoutRisk: local.layoutRisk,
                upgradeReason: 'explicit_accurate',
                candidateCount: local.candidateCount,
                confidence: local.confidence,
                error: visionError
              })
            } else {
              resultsByPage.set(pageNumber, {
                page: pageNumber,
                status: isTimeoutError(error, signal) ? 'timeout' : 'failed',
                provider: 'none',
                engineMode: 'none',
                text: '',
                quality: emptyQuality(),
                upgradeReason: 'explicit_accurate',
                candidateCount: 0,
                error: visionError
              })
            }
          }
        })
        inFlightVision.add(task)
        void task.finally(() => inFlightVision.delete(task))
        continue
      }

      // mode === 'auto' | 'fast' | forced local
      let local: LocalImageOcrOutcome | undefined
      let localError: string | undefined
      try {
        local = await runLocalOnRenderedPng(pageNumber, renderedPng)
      } catch (error) {
        if (isCancellationError(error, signal)) {
          cancelled = true
          break
        }
        localError = error instanceof Error ? error.message : String(error)
      }
      if (signal?.aborted) {
        cancelled = true
        break
      }

      if (mode === 'auto' && visionAllowed && context.extractVisionOcr && !visionDisabledError) {
        const upgradeReason: OcrUpgradeReason | undefined = !local
          ? 'local_empty'
          : local.quality.shouldFallback
            ? 'low_text_quality'
            : local.layoutRisk.high
              ? local.layoutRisk.reason
              : undefined

        if (upgradeReason) {
          if (visionPagesUsed >= MAX_OCR_VISION_PAGES_PER_CALL) {
            resultsByPage.set(
              pageNumber,
              local
                ? {
                    page: pageNumber,
                    status: 'vision_limit_reached',
                    provider: local.provider,
                    engineMode: 'local_fallback',
                    text: local.text,
                    quality: local.quality,
                    layoutRisk: local.layoutRisk,
                    upgradeReason,
                    candidateCount: local.candidateCount,
                    confidence: local.confidence,
                    error: `Cloud vision limit (${MAX_OCR_VISION_PAGES_PER_CALL} unique pages per call) reached; kept local OCR.`
                  }
                : {
                    page: pageNumber,
                    status: 'vision_limit_reached',
                    provider: 'none',
                    engineMode: 'none',
                    text: '',
                    quality: emptyQuality(),
                    upgradeReason,
                    candidateCount: 0,
                    error: `Cloud vision limit (${MAX_OCR_VISION_PAGES_PER_CALL} unique pages per call) reached.`
                  }
            )
            continue
          }

          visionPagesUsed++
          const pageBuffer = renderedPng
          const localSnapshot = local
          const task = runWithVisionSlot(async () => {
            try {
              const text = await callVisionPage({
                sourceFilePath: filePath,
                imageBytes: pageBuffer,
                languages,
                mode: 'auto',
                extractVisionOcr: context.extractVisionOcr!,
                deadline,
                signal
              })
              resultsByPage.set(pageNumber, {
                page: pageNumber,
                status: text ? 'vision_success' : 'blank',
                provider: 'vision',
                engineMode: 'vision',
                text,
                quality: text ? { ...assessOcrCandidateQuality(text, languages), shouldFallback: false } : emptyQuality(),
                layoutRisk: localSnapshot?.layoutRisk,
                upgradeReason,
                visionModel,
                candidateCount: (localSnapshot?.candidateCount ?? 0) + 1
              })
            } catch (error) {
              if (isCancellationError(error, signal)) {
                cancelled = true
                return
              }
              const visionError = error instanceof Error ? error.message : String(error)
              if (shouldDisableVisionForSession(error)) {
                visionDisabledError = visionError
              }
              if (localSnapshot) {
                resultsByPage.set(pageNumber, {
                  page: pageNumber,
                  status: 'local_fallback',
                  provider: localSnapshot.provider,
                  engineMode: 'local_fallback',
                  text: localSnapshot.text,
                  quality: localSnapshot.quality,
                  layoutRisk: localSnapshot.layoutRisk,
                  upgradeReason,
                  candidateCount: localSnapshot.candidateCount,
                  confidence: localSnapshot.confidence,
                  error: visionError
                })
              } else {
                resultsByPage.set(pageNumber, {
                  page: pageNumber,
                  status: isTimeoutError(error, signal) ? 'timeout' : 'failed',
                  provider: 'none',
                  engineMode: 'none',
                  text: '',
                  quality: emptyQuality(),
                  upgradeReason,
                  candidateCount: 0,
                  error: visionError
                })
              }
            }
          })
          inFlightVision.add(task)
          void task.finally(() => inFlightVision.delete(task))
          continue
        }
      }

      if (local) {
        resultsByPage.set(pageNumber, {
          page: pageNumber,
          status: 'local_success',
          provider: local.provider,
          engineMode: 'local',
          text: local.text,
          quality: local.quality,
          layoutRisk: local.layoutRisk,
          candidateCount: local.candidateCount,
          confidence: local.confidence
        })
      } else {
        resultsByPage.set(pageNumber, {
          page: pageNumber,
          status: 'failed',
          provider: 'none',
          engineMode: 'none',
          text: '',
          quality: emptyQuality(),
          candidateCount: 0,
          error: localError ?? 'Local OCR produced no text.'
        })
      }
    }

    if (inFlightVision.size > 0) {
      await Promise.allSettled([...inFlightVision])
    }
    if (signal?.aborted) cancelled = true

    const pages: OcrPageResult[] = []
    const remainingPages: number[] = []
    for (const pageNumber of selectedPages) {
      const entry = resultsByPage.get(pageNumber)
      if (entry) pages.push(entry)
      else remainingPages.push(pageNumber)
    }

    const failedPages = pages
      .filter((entry) => entry.status === 'failed' || entry.status === 'timeout' || entry.status === 'unreadable')
      .map((entry) => entry.page)

    const status = computeTopLevelStatus({ pages, remainingPages, failedPages, cancelled })

    return {
      status,
      pages,
      totalPages,
      limited: selectedPages.length < totalPages || remainingPages.length > 0,
      remainingPages,
      failedPages,
      visionPagesUsed,
      visionModel: pages.some((entry) => entry.status === 'vision_success') ? visionModel : undefined,
      cancelled,
      budgetExhausted
    }
  } catch (error) {
    if (isCancellationError(error, signal)) {
      return {
        status: 'cancelled',
        pages: [],
        totalPages: 0,
        limited: false,
        remainingPages: requestedPages ?? [],
        failedPages: [],
        visionPagesUsed: 0,
        cancelled: true,
        budgetExhausted: false
      }
    }
    throw error
  } finally {
    signal?.removeEventListener('abort', onAbort)
    await parser?.destroy().catch(() => undefined)
    if (tempDir) {
      await fsp.rm(tempDir, { recursive: true, force: true }).catch(() => undefined)
    }
  }
}
