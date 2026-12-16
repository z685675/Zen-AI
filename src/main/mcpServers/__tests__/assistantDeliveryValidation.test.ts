import fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import AdmZip from 'adm-zip'
import { PDFDocument, rgb } from 'pdf-lib'
import PptxGenJS from 'pptxgenjs'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.unmock('node:fs')
vi.unmock('node:fs/promises')
vi.unmock('node:os')
vi.unmock('node:path')

import { MAX_DELIVERY_VALIDATION_BYTES, verifyPresentedOutput } from '../assistantDeliveryValidation'
import { createDocxBuffer } from '../assistantDocx'
import * as office from '../assistantOfficeRender'
import { verifyGeneratedOutput } from '../assistantOutputValidation'
import { createXlsxBuffer } from '../assistantXlsx'

const directories: string[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(directories.splice(0).map((directory) => fs.rm(directory, { recursive: true, force: true })))
})

async function check(name: string, buffer: Buffer) {
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'zen-delivery-check-'))
  directories.push(directory)
  const file = path.join(directory, name)
  await fs.writeFile(file, buffer)
  return verifyPresentedOutput(file, buffer.length)
}

describe('script-generated deliverable validation', () => {
  it.each(['txt', 'md', 'csv'])('validates real %s content', async (format) => {
    expect(await check(`output.${format}`, Buffer.from('Actual result'))).toMatchObject({
      verified: true,
      verification_scope: 'structure-and-content',
      verification: { passed: true }
    })
  })

  it.each(['txt', 'md', 'csv'])('rejects empty %s instead of equating existence with success', async (format) => {
    await expect(check(`output.${format}`, Buffer.from('  \n'))).rejects.toThrow('no visible content')
  })

  it('rejects malformed Markdown', async () => {
    await expect(check('broken.md', Buffer.from('# Report\n```\nunfinished'))).rejects.toThrow('unclosed code fence')
  })

  it.each(['docx', 'xlsx', 'pptx', 'pdf'])('rejects text renamed as %s', async (format) => {
    await expect(check(`fake.${format}`, Buffer.from('Plain text, not this format'))).rejects.toThrow()
  })

  it('checks DOCX body content without launching a renderer', async () => {
    const result = await check('report.DOCX', await createDocxBuffer('Report', 'Actual content', []))
    expect(result.verification?.checks).toContain('docx-body-content')
    expect(result.verification?.details.body_text_characters).toBeGreaterThan(0)
    expect(result.verification?.details.render_verification).not.toBe('passed')
    expect(result.warnings.join(' ')).toContain('visual layout')
  })

  it('rejects a structurally valid but empty Word body', async () => {
    const zip = new AdmZip(await createDocxBuffer('Report', 'Actual content', []))
    zip.updateFile(
      'word/document.xml',
      Buffer.from(
        '<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p/></w:body></w:document>'
      )
    )
    await expect(check('empty.docx', zip.toBuffer())).rejects.toThrow('no visible text')
  })

  it('reports workbook sheets, actual data and formulas', async () => {
    const buffer = createXlsxBuffer(
      {
        sheets: [
          {
            name: '收入',
            rows: [
              ['月份', '金额'],
              ['一月', 10],
              ['合计', { formula: 'SUM(B2:B2)', result: 10 }]
            ]
          },
          { name: '备注', rows: [['来源', '用户上传文件']] }
        ]
      },
      [],
      'Report'
    )
    const result = await check('report.xlsx', buffer)
    expect(result.verification?.details).toMatchObject({ sheets: 2, formula_cells: 1, uncached_formula_cells: 0 })
    expect(result.verification?.details.sheet_names).toContain('收入')
    expect(result.verification?.details.static_summary_without_formulas).toBeUndefined()
  })

  it('rejects missing workbook-to-sheet bindings', async () => {
    const zip = new AdmZip(createXlsxBuffer(undefined, [['Value'], ['1']], 'Report'))
    zip.updateFile(
      'xl/workbook.xml',
      Buffer.from(zip.readAsText('xl/workbook.xml').replace('r:id="rId1"', 'r:id="missing"'))
    )
    await expect(check('unbound.xlsx', zip.toBuffer())).rejects.toThrow('has no workbook relationship')
  })

  it('rejects an Excel error instead of presenting it as a correct total', async () => {
    const zip = new AdmZip(createXlsxBuffer(undefined, [['Value'], ['1']], 'Report'))
    zip.updateFile(
      'xl/worksheets/sheet1.xml',
      Buffer.from(
        '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="e"><f>1/0</f><v>#DIV/0!</v></c></row></sheetData></worksheet>'
      )
    )
    await expect(check('error.xlsx', zip.toBuffer())).rejects.toThrow('Excel error')
  })

  it('rejects missing shared strings instead of counting their indexes as source data', async () => {
    const zip = new AdmZip(createXlsxBuffer(undefined, [['Value'], ['1']], 'Report'))
    zip.deleteFile('xl/sharedStrings.xml')
    zip.updateFile(
      'xl/worksheets/sheet1.xml',
      Buffer.from(
        '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c></row></sheetData></worksheet>'
      )
    )
    await expect(check('missing-strings.xlsx', zip.toBuffer())).rejects.toThrow()
  })

  it('discloses unavailable cached formula results rather than pretending recalculation was checked', async () => {
    const zip = new AdmZip(createXlsxBuffer(undefined, [['Value'], ['1']], 'Report'))
    zip.updateFile(
      'xl/worksheets/sheet1.xml',
      Buffer.from(
        '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1"><f>1+1</f><v/></c></row></sheetData></worksheet>'
      )
    )
    const result = await check('uncached.xlsx', zip.toBuffer())
    expect(result).toMatchObject({ verified: false, verification_scope: 'structure-only' })
    expect(result.verification?.details.uncached_formula_cells).toBe(1)
    expect(result.warnings.join(' ')).toContain('recalculation is not verified')
  })

  it('rejects a workbook with no actual data cells', async () => {
    const zip = new AdmZip(createXlsxBuffer(undefined, [['Value'], ['1']], 'Report'))
    zip.updateFile(
      'xl/worksheets/sheet1.xml',
      Buffer.from(
        '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData/></worksheet>'
      )
    )
    await expect(check('empty.xlsx', zip.toBuffer())).rejects.toThrow('no data or formula cells')
  })

  it('checks PDF structure and page counts without rendering', async () => {
    const pdf = await PDFDocument.create()
    pdf.addPage().drawText('Actual report', { x: 40, y: 100, color: rgb(0, 0, 0) })
    const result = await check('report.pdf', Buffer.from(await pdf.save()))
    expect(result.verification?.details).toMatchObject({ pages: 1, render_verification: 'skipped' })
  })

  it('rejects a PDF with pages but no content', async () => {
    const pdf = await PDFDocument.create()
    pdf.addPage()
    await expect(check('empty.pdf', Buffer.from(await pdf.save()))).rejects.toThrow('no page content')
  })

  it('checks actual linked PPT pages rather than only counting package filenames', async () => {
    const deck = new PptxGenJS()
    deck.addSlide().addText('Actual report', { x: 1, y: 1, w: 5, h: 1 })
    const result = await check('report.pptx', (await deck.write({ outputType: 'nodebuffer' })) as Buffer)
    expect(result.verification?.details).toMatchObject({ slides: 1, presentation_slides: 1 })
    expect(result.verification?.checks).toContain('pptx-linked-slides')
  })

  it('does not relax package checks for script output with dangling content-type references', async () => {
    const deck = new PptxGenJS()
    deck.addSlide().addText('Report', { x: 1, y: 1, w: 5, h: 1 })
    const zip = new AdmZip((await deck.write({ outputType: 'nodebuffer' })) as Buffer)
    zip.updateFile(
      '[Content_Types].xml',
      Buffer.from(
        zip
          .readAsText('[Content_Types].xml')
          .replace(
            '</Types>',
            '<Override PartName="/ppt/slideMasters/missing.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/></Types>'
          )
      )
    )
    await expect(check('dangling.pptx', zip.toBuffer())).rejects.toThrow('targets missing part')
  })

  it('rejects a PPT package whose apparent page is not linked into the presentation', async () => {
    const deck = new PptxGenJS()
    deck.addSlide().addText('Report', { x: 1, y: 1, w: 5, h: 1 })
    const zip = new AdmZip((await deck.write({ outputType: 'nodebuffer' })) as Buffer)
    zip.updateFile(
      'ppt/presentation.xml',
      Buffer.from(zip.readAsText('ppt/presentation.xml').replace(/(<p:sldId\b[^>]*\br:id=")[^"]+/, '$1missing'))
    )
    await expect(check('unbound.pptx', zip.toBuffer())).rejects.toThrow('no valid presentation relationship')
  })

  it('detects a file changing during delivery and closes the handle', async () => {
    const stat = vi
      .fn()
      .mockResolvedValueOnce({ isFile: () => true, size: 3, mtimeMs: 1 })
      .mockResolvedValueOnce({ isFile: () => true, size: 3, mtimeMs: 2 })
    const close = vi.fn()
    vi.spyOn(fs, 'open').mockResolvedValueOnce({
      stat,
      close,
      read: vi
        .fn()
        .mockImplementationOnce(async (buffer: Buffer) => {
          buffer.write('abc')
          return { bytesRead: 3 }
        })
        .mockResolvedValueOnce({ bytesRead: 0 })
    } as any)
    await expect(verifyPresentedOutput('changing.txt', 3)).rejects.toThrow('changed during validation')
    expect(close).toHaveBeenCalledOnce()
  })

  it('caps a file that grows after the presentation stat without reading it', async () => {
    const read = vi.fn()
    const close = vi.fn()
    vi.spyOn(fs, 'open').mockResolvedValueOnce({
      read,
      close,
      stat: vi.fn().mockResolvedValue({
        isFile: () => true,
        size: MAX_DELIVERY_VALIDATION_BYTES + 1
      })
    } as any)
    expect(await verifyPresentedOutput('growing.xlsx', 1)).toMatchObject({
      verified: false,
      verification_scope: 'existence-only'
    })
    expect(read).not.toHaveBeenCalled()
    expect(close).toHaveBeenCalledOnce()
  })

  it('bounds reads for oversized files and does not claim content validation', async () => {
    const result = await verifyPresentedOutput('large.xlsx', MAX_DELIVERY_VALIDATION_BYTES + 1)
    expect(result).toMatchObject({ verified: false, verification_scope: 'existence-only' })
    expect(result.warnings.join(' ')).toContain('limit')
  })

  it('bounds expanded Office packages before XML parsing', async () => {
    const zip = new AdmZip(await createDocxBuffer('Report', 'Actual content', []))
    zip.addFile('word/oversized.xml', Buffer.alloc(65 * 1024 * 1024, 32))
    await expect(check('oversized.docx', zip.toBuffer())).rejects.toThrow('safety limits')
  })
})

function workbook(cell: string) {
  const zip = new AdmZip(createXlsxBuffer(undefined, [['Value'], ['1']], 'Report'))
  zip.updateFile(
    'xl/worksheets/sheet1.xml',
    Buffer.from(
      '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="3"><c r="A3" t="inlineStr"><is><t>合计</t></is></c><c r="B3">' +
        cell +
        '</c></row></sheetData></worksheet>'
    )
  )
  return zip.toBuffer()
}
it.each(['#VALUE!', '#REF!', '#NAME?', '#DIV/0!', '#N/A', '#NUM!'])(
  'rejects stale error cache %s even without an error type',
  async (error) => {
    await expect(check('report.xlsx', workbook('<f>SUM(B1:B2)</f><v>' + error + '</v>'))).rejects.toMatchObject({
      issues: [{ sheet: expect.any(String), cell: 'B3', formula: 'SUM(B1:B2)', error }]
    })
  }
)
it('detects a missing worksheet and a static total', async () => {
  await expect(check('report.xlsx', workbook('<f>missing!B1+1</f><v>1</v>'))).rejects.toThrow('missing sheet')
  expect((await check('report.xlsx', workbook('<v>10</v>'))).warnings.join(' ')).toContain('B3')
})
it('keeps sanitized COM diagnostics when formula verification is unavailable or required', async () => {
  const buffer = workbook('<f>1+2</f><v>3</v>')
  const diagnostics = { stage: 'recalc', stageMs: 917, hresult: '0x800AC472', timings: { recalc: 917 } }
  vi.spyOn(office, 'recalculateWorkbook').mockResolvedValue({ status: 'failed', diagnostics })
  const result = await verifyGeneratedOutput({ format: 'xlsx', buffer })
  expect(result.details).toMatchObject({
    recalculation: 'unavailable',
    recalculation_stage: 'recalc',
    recalculation_stage_ms: 917,
    recalculation_hresult: '0x800AC472'
  })
  await expect(verifyGeneratedOutput({ format: 'xlsx', buffer, renderValidation: 'required' })).rejects.toMatchObject({
    diagnostics
  })
})

it('rereads a separately recalculated workbook, never trusting the input cache', async () => {
  const buffer = workbook('<f>1+2</f><v>3</v>')
  const recalc = vi
    .spyOn(office, 'recalculateWorkbook')
    .mockResolvedValueOnce({ status: 'rendered', workbook: workbook('<f>1+2</f><v>#VALUE!</v>') })
    .mockResolvedValueOnce({ status: 'rendered', workbook: buffer })
  await expect(verifyGeneratedOutput({ format: 'xlsx', buffer })).rejects.toThrow('#VALUE!')
  const result = await verifyGeneratedOutput({ format: 'xlsx', buffer })
  expect(result.details.recalculation).toBe('passed')
  expect(result.details.formula_map).toContain('B3')
  expect(recalc).toHaveBeenCalledTimes(2)
})

it.each([
  {
    name: '应收应退',
    rows: [
      ['店名', '金额'],
      ['A', 0]
    ],
    flag: true
  },
  {
    name: 'Records',
    rows: [
      ['Store', 'Budget'],
      ['A', 100]
    ],
    flag: true
  },
  {
    name: 'Records',
    rows: [
      ['Store', '应收'],
      ['A', 100]
    ],
    flag: true
  },
  {
    name: 'Reconciliation',
    rows: [
      ['Store', 'Amount'],
      ['A', 100]
    ],
    flag: true
  },
  {
    name: 'Records',
    rows: [
      ['Store', 'Amount'],
      ['A', 100]
    ],
    flag: false
  },
  {
    name: 'Contacts',
    rows: [
      ['Name', 'Phone'],
      ['A', '00001']
    ],
    flag: false
  },
  {
    name: 'Summary',
    rows: [
      ['Name', 'Note'],
      ['A', '100']
    ],
    flag: false
  },
  {
    name: 'Summary',
    rows: [
      ['Store', 'Amount'],
      ['A', 100],
      ['Total', { formula: 'SUM(B2:B2)', result: 100 }]
    ],
    flag: false
  }
])('checks numeric summaries in $name without treating text as numbers', async ({ name, rows, flag }) => {
  const buffer = createXlsxBuffer({ sheets: [{ name, rows }] }, [], 'Test')
  const result = await verifyGeneratedOutput({ format: 'xlsx', buffer, renderValidation: 'skip' })
  expect(Boolean(result.details.static_summary_without_formulas)).toBe(flag)
  expect(result.warnings.some((w) => w.includes('static_summary_without_formulas'))).toBe(flag)
})

it('allows the empty PowerPoint embeddings directory but rejects real objects', async () => {
  const ppt = new PptxGenJS()
  ppt.addSlide().addText('Report')
  const original = (await ppt.write({ outputType: 'nodebuffer' })) as Buffer
  const zip = new AdmZip(original)
  expect(zip.getEntry('ppt/embeddings/')?.isDirectory).toBe(true)
  expect(office.passivePackage(original)).toBe(true)
  zip.addFile('ppt/embeddings/oleObject1.bin', Buffer.from('object'))
  expect(office.passivePackage(zip.toBuffer())).toBe(false)
})

describe('financial columns remain linked even alongside auxiliary formulas', () => {
  const header = ['项目', '单价（元）', '数量', '实际支出（元）', '占比']
  const ratio = { formula: 'D2/100', result: 0.2 }
  const linked = { formula: 'B2*C2', result: 20 }
  function check(rows: (string | number | typeof linked)[][]) {
    const buffer = createXlsxBuffer({ sheets: [{ name: 'Records', rows }] }, [], 'Records')
    return verifyGeneratedOutput({ format: 'xlsx', buffer, renderValidation: 'skip' })
  }
  it('detects XML character references emitted by Python spreadsheets', async () => {
    const buffer = createXlsxBuffer(
      { sheets: [{ name: 'Records', rows: [header, ['A', 10, 2, 20, ratio]] }] },
      [],
      'Records'
    )
    const zip = new AdmZip(buffer)
    for (const part of ['xl/worksheets/sheet1.xml', 'xl/sharedStrings.xml']) {
      if (!zip.getEntry(part)) continue
      zip.updateFile(
        part,
        Buffer.from(zip.readAsText(part).replace(/[\u0080-\u{10FFFF}]/gu, (char) => '&#' + char.codePointAt(0) + ';'))
      )
    }
    await expect(
      verifyGeneratedOutput({ format: 'xlsx', buffer: zip.toBuffer(), renderValidation: 'skip' })
    ).rejects.toThrow(/D2.*static_amount_column/)
  })
  it('blocks a mostly fixed amount column despite linked ratios', async () => {
    await expect(
      check([header, ['A', 10, 2, linked, ratio], ...Array.from({ length: 4 }, () => ['B', 10, 2, 20, ratio])])
    ).rejects.toThrow(/D3.*static_amount_column/)
  })
  it('blocks static numeric totals alongside linked percentages and without formulas', async () => {
    await expect(check([header, ['A', 10, 2, linked, ratio], ['合计', '', '', 20, ratio]])).rejects.toThrow(
      /D3.*static_total/
    )
    await expect(
      check([
        ['Store', 'Amount'],
        ['合计', 100]
      ])
    ).rejects.toThrow('static_total')
  })
  it('accepts linked amounts, linked totals and plain records', async () => {
    await expect(
      check([header, ['A', 10, 2, linked, ratio], ['合计', '', '', { formula: 'SUM(D2:D2)', result: 20 }]])
    ).resolves.toBeDefined()
    await expect(
      check([
        ['项目', '数量', '金额'],
        ['A', 2, 20]
      ])
    ).resolves.toBeDefined()
  })
})

it('does not mistake years or rates for static amounts', async () => {
  const buffer = createXlsxBuffer(
    {
      sheets: [
        {
          name: 'Records',
          rows: [
            ['类别', '年份', '金额', '税率', '编号'],
            ['A', 2026, 6, 0.1, 123],
            ...Array.from({ length: 6 }, () => ['B', 2026, 0, 0.1, 124]),
            ['合计', 2026, { formula: 'SUM(C2:C8)', result: 6 }, 0.1, 123]
          ]
        }
      ]
    },
    [],
    'Records'
  )
  await expect(verifyGeneratedOutput({ format: 'xlsx', buffer, renderValidation: 'skip' })).resolves.toBeDefined()
})
it('rejects stale formula caches before delivery and tolerates rounding', async () => {
  const calc = (value: number) => workbook('<f>2*3</f><v>' + value + '</v>')
  vi.spyOn(office, 'recalculateWorkbook').mockResolvedValue({ status: 'rendered', workbook: calc(6) })
  await expect(check('report.xlsx', calc(999))).rejects.toThrow(/B3.*formula_cache_mismatch/)
  expect((await check('report.xlsx', calc(6.00000000001))).verified).toBe(true)
})
