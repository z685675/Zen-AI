import path from 'node:path'
import { crc32 } from 'node:zlib'

import * as XLSX from '@e965/xlsx'
import AdmZip from 'adm-zip'
import { expect, it, vi } from 'vitest'

import { readAssistantOffice } from '../assistantDocumentOffice'
import { createOfficePackageXml, makeStoredWorkbook } from '../officePackageXml'
import { assertStoredOnly, readOfficeZipDirectory } from '../officeZipDirectory'

vi.unmock('node:path')
const { DOMParser } = require(require.resolve('@xmldom/xmldom', { paths: [require.resolve('officeparser')] }))
function pack(entries: Record<string, string | Buffer>) {
  const zip = new AdmZip()
  for (const [k, v] of Object.entries(entries)) zip.addFile(k, Buffer.from(v))
  return zip.toBuffer()
}
const relHeader = '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
const relationship = (id: string, kind: string, dest: string, mode = '') =>
  '<Relationship Id="' +
  id +
  '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/' +
  kind +
  '" Target="' +
  dest +
  '" ' +
  mode +
  '/>'
const xmls = (bytes: Buffer) =>
  Object.fromEntries(
    new AdmZip(bytes)
      .getEntries()
      .filter((entry) => /\.(?:xml|rels)$/.test(entry.entryName))
      .map((entry) => [entry.entryName, entry.getData().toString('utf8')])
  )
function workbook(date1904 = false) {
  const book = XLSX.utils.book_new()
  book.Workbook = { WBProps: { date1904 } }
  XLSX.utils.book_append_sheet(
    book,
    {
      A1: { t: 'n', v: 60, z: 'yyyy-mm-dd' },
      B1: { t: 'n', v: 0.5, z: 'hh:mm:ss' },
      D1: { t: 'n', v: 0.35, z: '0%' },
      E1: { t: 'n', v: 42, z: '0000' },
      F1: { t: 'n', v: 7, f: '1+2' },
      G1: { t: 'n', v: 1.5, z: '[h]:mm' },
      XFD2: { t: 's', v: 'far' },
      '!ref': 'A1:XFD2'
    },
    'Data'
  )
  const bytes: Buffer = XLSX.write(book, { type: 'buffer', bookType: 'xlsx' })
  const parts = xmls(bytes)
  parts['xl/worksheets/sheet1.xml'] = parts['xl/worksheets/sheet1.xml'].replace(
    '<row r="2">',
    '<row r="2"><c r="B2"><f>1+2</f></c>'
  )
  return parts
}
it('accepts a consistent signed data descriptor without trusting local zero sizes', () => {
  const zipped = pack({ 'sample.xml': '<sample/>' })
  const central = zipped.readUInt32LE(zipped.length - 6)
  const local = Buffer.from(zipped.subarray(0, central))
  const remainder = Buffer.from(zipped.subarray(central))
  const descriptor = Buffer.alloc(16)
  descriptor.writeUInt32LE(0x08074b50)
  remainder.copy(descriptor, 4, 16, 28)
  local.writeUInt16LE(local.readUInt16LE(6) | 8, 6)
  local.fill(0, 14, 26)
  remainder.writeUInt16LE(remainder.readUInt16LE(8) | 8, 8)
  remainder.writeUInt32LE(central + 16, remainder.length - 6)
  const built = Buffer.concat([local, descriptor, remainder])
  expect(readOfficeZipDirectory(built).get('sample.xml')?.size).toBe(9)
})
it('keeps STORE XML closure only and rejects altered STORE bytes', () => {
  const parts = workbook()
  parts['xl/_rels/workbook.xml.rels'] = parts['xl/_rels/workbook.xml.rels'].replace(
    '</Relationships>',
    relationship('external', 'externalLink', 'https://unit.invalid/file', 'TargetMode="External"') +
      relationship('macro', 'vbaProject', 'vbaProject.bin') +
      relationship('object', 'oleObject', 'embeddings/object.bin') +
      '</Relationships>'
  )
  parts['xl/worksheets/_rels/sheet1.xml.rels'] =
    relHeader + relationship('external', 'hyperlink', 'https://unit.invalid') + '</Relationships>'
  const { clean, parts: kept } = makeStoredWorkbook(
    new Map(Object.entries(parts)),
    XLSX,
    createOfficePackageXml(path, DOMParser)
  )
  const entries = readOfficeZipDirectory(clean)
  expect([...entries.keys()]).not.toContain('xl/worksheets/_rels/sheet1.xml.rels')
  expect(kept.get('xl/_rels/workbook.xml.rels')!.toString()).not.toMatch(/https:\/\/unit|vbaProject|embeddings/)
  expect([...entries.values()].every((e) => e.method === 0)).toBe(true)
  assertStoredOnly(clean, kept, entries, crc32)
  clean[entries.get('xl/workbook.xml')!.start] ^= 1
  expect(() => assertStoredOnly(clean, kept, entries, crc32)).toThrow('STORE')
})

it.each([false, true])(
  'extracts date1904=%s, times, caches, duration and sparse addresses through the Worker',
  async (date1904) => {
    const { sections } = await readAssistantOffice(pack(workbook(date1904)), 'xlsx')
    const text = sections.map((s) => s.text).join('\n')
    expect(text).toContain(date1904 ? '1904-03-01' : '1900-02-29')
    for (const value of [
      'B1: 12:00:00',
      'D1: 35%',
      'E1: 0042',
      'F1: =1+2 [结果: 7]',
      'G1: 36:00',
      'B2: =1+2',
      'XFD2: far'
    ])
      expect(text).toContain(value)
    expect(text).not.toContain('F1: =1+2 [结果: 3]')
    expect(text.length).toBeLessThan(800)
  }
)
it('keeps an empty column in its own position on a narrow sheet', async () => {
  const book = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([['A', null, 'C']]), 'Data')
  const bytes: Buffer = XLSX.write(book, { type: 'buffer', bookType: 'xlsx' })
  expect((await readAssistantOffice(bytes, 'xlsx')).sections[0].text).toContain('| 1 | A |  | C |')
})
it.each([
  'zip64',
  'encrypted',
  'offset',
  'traversal',
  'duplicate',
  'local name',
  'DTD',
  'range',
  'missing relationship'
])('rejects malformed or oversized Office input (%s)', async (kind) => {
  const parts = workbook()
  if (kind === 'DTD')
    parts['xl/workbook.xml'] = parts['xl/workbook.xml'].replace(
      '<workbook',
      '<!DOCTYPE workbook [<!ENTITY demo "sample">]><workbook'
    )
  if (kind === 'range')
    parts['xl/worksheets/sheet1.xml'] = parts['xl/worksheets/sheet1.xml'].replace('A1:XFD2', 'A1:XFD1048576')
  if (kind === 'missing relationship') delete parts['xl/_rels/workbook.xml.rels']
  if (kind === 'duplicate') parts['XL/WORKBOOK.XML'] = parts['xl/workbook.xml']
  const data = pack(parts)
  const central = data.readUInt32LE(data.length - 6)
  const local = data.readUInt32LE(central + 42)
  if (kind === 'zip64') data.writeUInt16LE(45, central + 6)
  if (kind === 'encrypted') data.writeUInt16LE(1, central + 8)
  if (kind === 'offset') data.writeUInt32LE(central, central + 42)
  if (kind === 'local name') data[local + 30] ^= 1
  if (kind === 'traversal') {
    Buffer.from('../').copy(data, local + 30)
    Buffer.from('../').copy(data, central + 46)
  }
  await expect(readAssistantOffice(data, 'xlsx')).rejects.toThrow(/Unable to parse Office/)
})
it('uses inherited Word outline levels, keeps Title body text and preserves table slots', async () => {
  const { sections } = await readAssistantOffice(
    pack({
      'word/styles.xml':
        '<w:styles xmlns:w="w"><w:style w:type="paragraph" w:styleId="Base"><w:pPr><w:outlineLvl w:val="2"/></w:pPr></w:style><w:style w:type="paragraph" w:styleId="Custom"><w:basedOn w:val="Base"/></w:style></w:styles>',
      'word/document.xml':
        '<w:document xmlns:w="w"><w:body><w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr><w:r><w:t>Title</w:t></w:r></w:p><w:p><w:pPr><w:pStyle w:val="Custom"/></w:pPr><w:r><w:t>Heading</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:tcPr><w:gridSpan w:val="2"/><w:vMerge w:val="restart"/></w:tcPr><w:p><w:r><w:t>A|B</w:t><w:br/><w:t>C</w:t></w:r></w:p></w:tc><w:tc><w:tbl><w:tr><w:tc><w:p><w:r><w:t>Nested</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:tc></w:tr><w:tr><w:tc><w:tcPr><w:gridSpan w:val="2"/><w:vMerge/></w:tcPr></w:tc><w:tc><w:p><w:r><w:t>Last</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>'
    }),
    'docx'
  )
  expect(sections[0]).toEqual({ text: 'Title', metadata: { page: 1 } })
  expect(sections[1].metadata.section).toBe('Heading')
  expect(sections[2].text).toBe('A\\|B<br>C |  | [嵌套表] Nested\n |  | Last')
})
it('uses ordered slide relationships, local media and independently linked notes', async () => {
  const parts = {
    'ppt/presentation.xml':
      '<p:presentation xmlns:p="p" xmlns:r="r"><p:sldIdLst><p:sldId r:id="second"/></p:sldIdLst></p:presentation>',
    'ppt/_rels/presentation.xml.rels':
      relHeader + relationship('second', 'slide', 'slides/slide9.xml') + '</Relationships>',
    'ppt/slides/slide9.xml':
      '<p:sld xmlns:p="p" xmlns:a="a" xmlns:r="r"><a:t>First in deck</a:t><a:blip r:embed="image"/><a:blip r:embed="bad"/></p:sld>',
    'ppt/slides/_rels/slide9.xml.rels':
      relHeader +
      relationship('image', 'image', '../media/used.png') +
      relationship('bad', 'package', '../media/bad.png') +
      relationship('unused', 'image', '../media/unused.png') +
      relationship('notes', 'notesSlide', '../notesSlides/notesSlide2.xml') +
      '</Relationships>',
    'ppt/notesSlides/notesSlide2.xml': '<a:notes xmlns:a="a"><a:t>Right notes</a:t></a:notes>',
    'ppt/media/used.png': 'fixture',
    'ppt/media/bad.png': 'fixture',
    'ppt/media/unused.png': 'fixture'
  }
  const { sections } = await readAssistantOffice(pack(parts), 'pptx')
  expect(sections[0].metadata.slide).toBe(1)
  expect(sections[0].text).toMatch(/First in deck[\s\S]*Right notes[\s\S]*used.png/)
  expect(sections[0].text).not.toMatch(/unused\.png|bad\.png/)
  parts['ppt/slides/_rels/slide9.xml.rels'] = parts['ppt/slides/_rels/slide9.xml.rels'].replace(
    '../media/used.png',
    '../../../media/used.png'
  )
  await expect(readAssistantOffice(pack(parts), 'pptx')).rejects.toThrow('escapes')
})
