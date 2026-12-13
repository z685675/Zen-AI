import { randomUUID } from 'node:crypto'
import fsp from 'node:fs/promises'
import path from 'node:path'

import { loggerService } from '@logger'
import { ocrService } from '@main/services/ocr/OcrService'
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js'
import { BuiltinOcrProviderIds, FILE_TYPE, type ImageFileMetadata, type OcrProvider, type OcrResult } from '@types'
import { app } from 'electron'
import { PDFParse } from 'pdf-parse'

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
export interface OcrFileArgs {
  file_path?: string
  provider?: 'auto' | 'system' | 'tesseract'
  languages?: Array<'zh-cn' | 'zh-tw' | 'en-us'>
  pages?: number[]
  max_pages?: number
  output_path?: string
  overwrite?: boolean
}

type OcrLanguage = NonNullable<OcrFileArgs['languages']>[number]

export interface OcrPageResult {
  page: number
  provider: string
  text: string
  quality: OcrTextQuality
  candidateCount: number
  confidence?: number
}

interface OcrCandidate {
  provider: 'system' | 'tesseract'
  label: string
  text: string
  quality: OcrTextQuality
  confidence?: number
}

interface OcrTextQuality {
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

const CJK_CHARACTER_CLASS = '\\u3400-\\u4dbf\\u4e00-\\u9fff\\uf900-\\ufaff'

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
  preprocess: 'auto' | 'high-contrast' = 'auto'
): OcrProvider {
  if (providerId === BuiltinOcrProviderIds.system) {
    return {
      id: providerId,
      name: 'System OCR',
      capabilities: { image: true },
      config: { langs: languages, preprocess }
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
      preprocess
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
        .replace(/[ \\t]+([,.;:!?])/g, '$1')
    )
    .join('\n')
}

function assessOcrCandidateQuality(text: string, languages: OcrLanguage[], confidence?: number): OcrTextQuality {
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
    .map((entry) => {
      if (totalPages <= 1) return entry.text.trim()
      const heading = format === 'markdown' ? `## Page ${entry.page}` : `===== Page ${entry.page} =====`
      return `${heading}\n\n${entry.text.trim()}`
    })
    .join('\n\n')
    .trim()
}

export async function ocrPdf(
  filePath: string,
  provider: NonNullable<OcrFileArgs['provider']>,
  languages: NonNullable<OcrFileArgs['languages']>,
  requestedPages?: number[],
  requestedMaxPages?: number
): Promise<{ pages: OcrPageResult[]; totalPages: number; limited: boolean }> {
  const maxPages = Math.min(Math.max(Math.round(requestedMaxPages ?? 20), 1), 50)
  const data = await fsp.readFile(filePath)
  const parser = new PDFParse({ data })
  const tempDir = await fsp.mkdtemp(path.join(app.getPath('temp'), 'zen-ocr-'))

  try {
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

    const screenshots = await parser.getScreenshot({
      partial: selectedPages,
      desiredWidth: 1800,
      imageBuffer: true,
      imageDataUrl: false
    })
    const pages: OcrPageResult[] = []

    for (const screenshot of screenshots.pages) {
      const pagePath = path.join(tempDir, `page-${screenshot.pageNumber}.png`)
      await fsp.writeFile(pagePath, screenshot.data)
      const result = await ocrImage(pagePath, provider, languages)
      pages.push({
        page: screenshot.pageNumber,
        provider: result.provider,
        text: result.text,
        quality: result.quality,
        candidateCount: result.candidateCount,
        confidence: result.confidence
      })
    }

    return {
      pages,
      totalPages,
      limited: selectedPages.length < totalPages
    }
  } finally {
    await parser.destroy().catch(() => undefined)
    await fsp.rm(tempDir, { recursive: true, force: true }).catch(() => undefined)
  }
}

export async function ocrImage(
  filePath: string,
  provider: NonNullable<OcrFileArgs['provider']>,
  languages: NonNullable<OcrFileArgs['languages']>
): Promise<{
  provider: string
  text: string
  quality: OcrTextQuality
  candidateCount: number
  confidence?: number
}> {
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
    if (!availableProviders.has(providerId)) {
      errors.push(`${label}: provider unavailable`)
      return undefined
    }
    try {
      const ocrProvider = createAssistantOcrProvider(providerId, languages, preprocess)
      const result = await ocrService.ocr(metadata, ocrProvider)
      const text = formatOcrResult(result)
      if (!text) {
        errors.push(`${label}: empty result`)
        return undefined
      }

      const candidate: OcrCandidate = {
        provider: providerId,
        label,
        text,
        quality: assessOcrCandidateQuality(text, languages, result.confidence),
        confidence: result.confidence
      }
      candidates.push(candidate)
      return candidate
    } catch (error) {
      errors.push(`${label}: ${error instanceof Error ? error.message : String(error)}`)
      return undefined
    }
  }

  if (provider !== 'auto') {
    const requestedProvider = provider === 'system' ? BuiltinOcrProviderIds.system : BuiltinOcrProviderIds.tesseract
    const candidate = await runCandidate(requestedProvider)
    if (candidate) {
      return {
        provider: candidate.label,
        text: candidate.text,
        quality: candidate.quality,
        candidateCount: 1,
        confidence: candidate.confidence
      }
    }
    throw new Error(`OCR failed. ${errors.join('; ') || 'The requested OCR provider is unavailable.'}`)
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
    logger.debug('Selected OCR result after quality fallback', {
      selected: selected.label,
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
      candidateCount: candidates.length,
      confidence: selected.confidence
    }
  }

  throw new Error(`OCR failed. ${errors.join('; ') || 'No requested OCR provider is available.'}`)
}
