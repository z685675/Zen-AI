import path from 'node:path'

import AdmZip from 'adm-zip'
import { XMLParser } from 'fast-xml-parser'

import { recalculateWorkbook, type RenderValidationMode } from './assistantOfficeRender'
import type { GeneratedOutputVerification } from './assistantOutputValidation'

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  removeNSPrefix: true,
  // openpyxl writes CJK inline strings as decimal XML character references.
  htmlEntities: true,
  parseTagValue: false
})
const excelError = /#(?:VALUE!|REF!|NAME\?|DIV\/0!|N\/A\b|NUM!|NULL!|SPILL!|CALC!)/i

const summaryLabel =
  /汇总|彙總|合计|合計|总计|總計|小计|小計|应收|應收|应退|應退|核对|核對|对账|對帳|對賬|预算|預算|报表|報表|(?:^|[^a-z])(?:summary|subtotals?|totals?|budgets?|reconcil[a-z]*)(?![a-z])/i

export const staticSummaryWarning =
  'static_summary_without_formulas: This numeric workbook has no formulas. Link summaries to source rows with SUM, SUMIF or SUMIFS instead of fixed totals. Set static_details_only=true only if the user explicitly requested static detail rows.'

export class WorkbookError extends Error {
  constructor(readonly issues: { sheet: string; cell: string; formula: string; error: string }[]) {
    super(
      'XLSX contains an Excel error: ' +
        issues.map((i) => i.sheet + '!' + i.cell + ' ' + i.formula + ' ' + i.error).join('; ')
    )
  }
}

export async function validateWorkbook(
  zip: AdmZip,
  buffer: Buffer,
  result: GeneratedOutputVerification,
  mode: RenderValidationMode
) {
  const original = inspectWorkbook(zip, result)
  if (!result.details.formula_cells) {
    result.details.recalculation = 'not-needed'
    return
  }
  const converted = await recalculateWorkbook(buffer, mode)
  if (converted.workbook && converted.status === 'rendered') {
    const actual: GeneratedOutputVerification = { passed: true, details: {}, checks: [], warnings: [] }
    const recalculated = inspectWorkbook(new AdmZip(converted.workbook), actual)
    for (const [key, cell] of original) {
      const next = recalculated.get(key)
      const a = cell.value,
        b = next?.value
      if (
        !next ||
        (a !== undefined &&
          (b === undefined ||
            (typeof a === 'number' && typeof b === 'number'
              ? Math.abs(a - b) > 1e-9 + 1e-12 * Math.max(Math.abs(a), Math.abs(b))
              : a !== b)))
      ) {
        throw new WorkbookError([
          {
            sheet: cell.sheet,
            cell: cell.position,
            formula: cell.formula,
            error: 'formula_cache_mismatch: original result does not match recalculation'
          }
        ])
      }
    }
    if (original.size !== recalculated.size) throw new Error('Recalculation changed formula coordinates')
    if (!actual.details.uncached_formula_cells && actual.details.formula_cells === result.details.formula_cells) {
      result.details.recalculation = 'passed'
      result.details.recalculation_engine = converted.renderer ?? 'unknown'
      result.checks.push('xlsx-recalculated')
      return
    }
  }
  result.details.recalculation = 'unavailable'
  if (converted.diagnostics) {
    const { stage, stageMs, hresult } = converted.diagnostics
    if (stage) result.details.recalculation_stage = stage
    if (stageMs !== undefined) result.details.recalculation_stage_ms = stageMs
    if (hresult) result.details.recalculation_hresult = hresult
  }
  const warning =
    'Formula recalculation is not verified. ' + (converted.reason || 'Recalculated cells missing or inconsistent.')
  if (mode === 'required') throw Object.assign(new Error(warning), { diagnostics: converted.diagnostics })
  result.warnings.push(warning)
}

type AmountColumn = { count: number; fixed: number; first?: string }
const unitPrice = /^(?:(?:含税|未税|不含税|预算|实际|报价)?单价|單價|时薪|工时费率|unit\s*(?:price|cost)|hourly rate)$/i
const quantity = /^(?:数量|數量|面积|面積|工时|工時|工程量|用量|qty|quantity|area|hours?)$/i
const amount =
  /^(?:(?:实际|實際|含税|不含税|预计|预算|结算|应付|应收)?(?:金额|金額|支出|小计|小計|总价|總價|总额|费用|成本)|amount|subtotal|total(?:\s+(?:amount|price|cost))?)$/i
const totalRow =
  /^(?:(?:本月|本期|本页|本表|本组|项目|费用|预算|部门|支出|金额|全月|年度|总)?(?:合计|总计|小计|汇总|合計|總計|小計|彙總)|(?:grand\s+)?(?:total|subtotal|summary))[:：]?$/i
function columnLabel(value: string) {
  return value
    .trim()
    .replace(/[(（][^()（）]*[)）]\s*$/u, '')
    .trim()
}

function inspectWorkbook(zip: AdmZip, result: GeneratedOutputVerification) {
  const caches = new Map<
    string,
    { sheet: string; position: string; formula: string; value?: number | string | boolean }
  >()
  const sheets = asArray(xmlParser.parse(zip.readAsText('xl/workbook.xml'))?.workbook?.sheets?.sheet)
  const names = sheets.map((sheet) => String(sheet['@_name'] ?? ''))
  if (!sheets.length || names.some((name) => !name.trim())) throw new Error('XLSX has no named sheets')
  if (new Set(names.map((name) => name.toLowerCase())).size !== names.length)
    throw new Error('XLSX has duplicate sheet names')
  const relationships = asArray(
    xmlParser.parse(zip.readAsText('xl/_rels/workbook.xml.rels'))?.Relationships?.Relationship
  )
  const issues: WorkbookError['issues'] = []
  const map: Array<{ sheet: string; count: number; positions: string[] }> = []
  let cells = 0
  let hasNumbers = false
  let hasSummaryLabel = false
  let formulas = 0
  let uncached = 0
  const strings = asArray(xmlParser.parse(zip.readAsText('xl/sharedStrings.xml') || '<sst/>')?.sst?.si)
  for (const sheet of sheets) {
    const relationship = relationships.find((item) => item['@_Id'] === sheet['@_id'])
    if (!relationship) throw new Error(`XLSX sheet '${sheet['@_name']}' has no workbook relationship`)
    if (!String(relationship['@_Type']).endsWith('/worksheet')) continue
    const target = decodeURIComponent(String(relationship['@_Target'] ?? '')).replaceAll('\\', '/')
    const part = path.posix.normalize(target.startsWith('/') ? target.slice(1) : `xl/${target}`)
    const worksheet = xmlParser.parse(zip.readAsText(part))?.worksheet
    if (!worksheet) throw new Error(`XLSX sheet '${sheet['@_name']}' has no readable worksheet`)
    const summary = { sheet: String(sheet['@_name']), count: 0, positions: [] as string[] }
    map.push(summary)
    hasSummaryLabel ||= summaryLabel.test(summary.sheet)
    let header = true
    const aggregate = new Set<string>()
    let price = ''
    let units = ''
    const amounts = new Map<string, AmountColumn>()
    const checkAmounts = () => {
      for (const col of amounts.values()) {
        if (col.count && col.fixed / col.count >= 0.8 && issues.length < 20)
          issues.push({
            sheet: summary.sheet,
            cell: col.first ?? '?',
            formula: '',
            error:
              'static_amount_column: link amounts to the unit price and quantity, area or hours in each row (e.g. =C2*D2).'
          })
      }
    }
    for (const row of asArray(worksheet.sheetData?.row)) {
      let populated = false
      let total = false
      let linked = false
      const labels = new Map<string, string>()
      const numbers = new Map<string, { position: string; fixed: boolean }>()
      for (const cell of asArray(row.c)) {
        const coordinate = String(cell['@_r'] ?? '?')
        const value = cell['@_t'] === 's' ? textValue(strings[Number(cell.v)]) : textValue(cell.is ?? cell.v)
        const col = coordinate.replace(/\d+$/, '').toUpperCase()
        const numeric = (cell['@_t'] ?? 'n') === 'n' && value.trim() !== '' && Number.isFinite(Number(cell.v))
        if (numeric || cell.f !== undefined) numbers.set(col, { position: coordinate, fixed: cell.f === undefined })
        else if (value.trim()) labels.set(col, columnLabel(value))
        total ||= /(?:合计|汇总|余额|小计|总计|合計|彙總|餘額|小計|總計)|\b(?:total|subtotal|balance)\b/i.test(
          value.trim()
        )
        if (value.trim()) {
          populated = true
          if (header || /^A\d+$/i.test(coordinate)) hasSummaryLabel ||= summaryLabel.test(value)
          // A shared-string index, boolean or numeric-looking text is not an Excel number.
          if ((cell['@_t'] ?? 'n') === 'n' && cell.v !== undefined && Number.isFinite(Number(cell.v))) hasNumbers = true
        }
        const formula = textValue(cell.f)
        const expression = formula.replace(/"(?:[^"]|"")*"/g, '')
        const token = value.trim().match(excelError)?.[0]
        let error = expression.match(excelError)?.[0] ?? (token === value.trim() ? token : undefined)
        if (!error && cell['@_t'] === 'e') error = value || 'error cell'
        if (!error && expression) {
          for (const ref of expression.matchAll(
            /(?:^|[=,;+\-*/(\s])(?:'((?:[^']|'')+)'|([\p{L}\d_.]+))!\$?[A-Z]{1,3}\$?\d+/giu
          )) {
            const source = (ref[1] ?? ref[2]).replaceAll("''", "'")
            if (!source.includes('[') && !names.some((n) => n.toLowerCase() === source.toLowerCase()))
              error = '#REF! missing sheet ' + source
          }
          if (/(?:^|[=,;+\-*/(!:\s])\$?[A-Z]{1,3}\$?0\b/i.test(expression)) error = '#REF! invalid row'
        }
        if (error && issues.length < 20)
          issues.push({ sheet: summary.sheet, cell: coordinate, formula: formula.slice(0, 512), error })

        if (cell.f !== undefined) {
          const key = JSON.stringify([summary.sheet, coordinate])
          if (caches.has(key)) throw new Error('Duplicate formula cell ' + coordinate)
          const cached =
            cell.v === undefined || cell.v === ''
              ? undefined
              : numeric
                ? Number(cell.v)
                : cell['@_t'] === 'b'
                  ? value === '1'
                  : value
          caches.set(key, { sheet: summary.sheet, position: coordinate, formula: formula.slice(0, 512), value: cached })
          formulas++
          linked = true
          summary.count++
          if (summary.positions.length < 100) summary.positions.push(coordinate)
          if (cell.v === undefined || cell.v === '') uncached++
        }
        if (cell['@_t'] === 's') {
          const index = Number(cell.v)
          if (!Number.isInteger(index) || index < 0 || index >= strings.length) {
            throw new Error(`XLSX cell '${sheet['@_name']}'!${cell['@_r']} references a missing shared string`)
          }
          if (textValue(strings[index]).trim()) cells++
          continue
        }
        if (cell.f !== undefined || (cell.v !== undefined && cell.v !== '') || textValue(cell.is).trim()) cells++
      }
      const columns = [...labels]
      const priceHeader = columns.find(([, label]) => unitPrice.test(label))
      const unitsHeader = columns.find(([, label]) => quantity.test(label))
      if (!numbers.size && columns.length) {
        if (columns.length > 1 || columns.some(([, label]) => amount.test(label) || quantity.test(label)))
          aggregate.clear()
        for (const [col, label] of columns) if (amount.test(label) || quantity.test(label)) aggregate.add(col)
      }
      if (priceHeader && unitsHeader) {
        checkAmounts()
        amounts.clear()
        price = priceHeader[0]
        units = unitsHeader[0]
        for (const [col, label] of columns) if (amount.test(label)) amounts.set(col, { count: 0, fixed: 0 })
      } else if (columns.some(([, label]) => totalRow.test(label)) && numbers.size) {
        // A linked percentage must not hide a fixed aggregate in the same row.
        for (const [col, cell] of numbers) {
          if (!aggregate.has(col)) {
            if (cell.fixed && result.warnings.length < 30)
              result.warnings.push(
                'Unconfirmed non-aggregate value in total row: ' + summary.sheet + '!' + cell.position
              )
            continue
          }
          if (cell.fixed && issues.length < 20)
            issues.push({
              sheet: summary.sheet,
              cell: cell.position,
              formula: '',
              error: 'static_total: use SUM, SUMIF or SUBTOTAL over the detail rows instead of a fixed total.'
            })
        }
      } else if (numbers.has(price) && numbers.has(units)) {
        for (const [col, stats] of amounts) {
          const cell = numbers.get(col)
          if (!cell) continue
          stats.count++
          if (cell.fixed) {
            stats.fixed++
            stats.first ??= cell.position
          }
        }
      }
      if (populated) header = false
      if (total && !linked && result.warnings.length < 30)
        result.warnings.push(
          'Static total without a formula: ' + summary.sheet + '!' + (row['@_r'] ?? row.c?.[0]?.['@_r'] ?? '?')
        )
    }
    checkAmounts()
  }
  for (const defined of asArray(
    xmlParser.parse(zip.readAsText('xl/workbook.xml'))?.workbook?.definedNames?.definedName
  )) {
    const formula = textValue(defined)
    const error = formula.match(excelError)?.[0]
    if (error && issues.length < 20) issues.push({ sheet: 'workbook', cell: defined['@_name'], formula, error })
  }
  if (issues.length) throw new WorkbookError(issues)
  result.details.formula_map = JSON.stringify(map)
  if (!cells) throw new Error('XLSX has no data or formula cells')
  result.checks.push('xlsx-sheets', 'xlsx-data', 'xlsx-formula-caches')
  result.details.sheets = sheets.length
  result.details.sheet_names = names.join(', ')
  result.details.data_cells = cells
  if (!formulas && hasNumbers && (map.length > 1 || hasSummaryLabel)) {
    result.details.static_summary_without_formulas = true
    result.warnings.unshift(staticSummaryWarning)
  }
  result.details.formula_cells = formulas
  result.details.uncached_formula_cells = uncached
  return caches
}

function asArray(value: any): any[] {
  return Array.isArray(value) ? value : value === undefined ? [] : [value]
}

function textValue(value: unknown): string {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'object') return String(value)
  if (Array.isArray(value)) return value.map(textValue).join('')
  return Object.entries(value)
    .filter(([key]) => !key.startsWith('@_'))
    .map(([, child]) => textValue(child))
    .join('')
}
