import { extractSpreadsheetSections } from '@main/utils/spreadsheetSections'
import type { StructuredFileSection } from '@types'

import { createStructuredOfficeReaders } from './assistantDocumentOfficeParsers'
import { runDocumentWorker } from './assistantDocumentWorker'
import { createOfficePackageXml, makeStoredWorkbook } from './officePackageXml'
import { assertStoredOnly, readOfficeXml, readOfficeZipDirectory } from './officeZipDirectory'

export function readAssistantOffice(
  data: Buffer,
  format: string,
  signal?: AbortSignal
): Promise<{ sections: StructuredFileSection[] }> {
  if (format === 'xls') return readLegacyExcel(data, signal)
  // xmldom is a production dependency of the existing Office parser. Resolve
  // from that package, not a dev-only root dependency absent from app.asar.
  const domPath = require.resolve('@xmldom/xmldom', { paths: [require.resolve('officeparser')] })
  return runDocumentWorker(
    String.raw`
    const { parentPort, workerData } = require('node:worker_threads')
    const { inflateRawSync, crc32 } = require('node:zlib')
    const { DOMParser } = require(workerData.domPath)
    const readDirectory = (${readOfficeZipDirectory.toString()})
    const readXml = (${readOfficeXml.toString()})
    const repack = (${makeStoredWorkbook.toString()})
    const assertStore = (${assertStoredOnly.toString()})
    const createPackageXml=(${createOfficePackageXml.toString()})
    const extract=(${extractSpreadsheetSections.toString()})
    const createReaders = (${createStructuredOfficeReaders.toString()})
    try {
      const data = Buffer.from(workerData.data.buffer, workerData.data.byteOffset, workerData.data.byteLength)
      const entries = readDirectory(data)
      const relevant = workerData.format === 'docx' ? /^word\/(?:document|styles)\.xml$/
        : workerData.format === 'pptx' ? /^ppt\/(?:presentation\.xml|_rels\/presentation\.xml\.rels|slides\/(?:[^/]+\.xml|_rels\/[^/]+\.xml\.rels)|notesSlides\/[^/]+\.xml|charts\/[^/]+\.xml)$/
        : /^(?:\[Content_Types\]\.xml|_rels\/\.rels|xl\/(?:workbook\.xml|_rels\/workbook\.xml\.rels|sharedStrings\.xml|styles\.xml|(?:worksheets|theme|charts)\/[^/]+\.xml))$/
      const validatedXml = readXml(data, entries, relevant, inflateRawSync, crc32, DOMParser)
      const required = { docx: 'word/document.xml', pptx: 'ppt/presentation.xml', xlsx: 'xl/workbook.xml' }[workerData.format]
      if (!validatedXml.has(required)) throw new Error('Corrupt Office document: missing ' + required)
      const paths = require('node:path')
      const packageXml = createPackageXml(paths,DOMParser)
      const zip = {
        getEntry: name => entries.has(name) ? { getData: () => ({ toString: () => validatedXml.get(name) ?? '' }) } : null,
        getEntries: () => [...entries.keys()].map(entryName => ({ entryName, getData: () => ({ toString: () => validatedXml.get(entryName) ?? '' }) }))
      }
      const readers = createReaders(paths,packageXml)
      let sections
      if(workerData.format==='xlsx'){
        const XLSX=require(workerData.xlsxPath)
        const {clean,parts}=repack(validatedXml,XLSX,packageXml)
        assertStore(clean, parts, readDirectory(clean), crc32)
        const workbook=XLSX.read(clean,{type:'buffer',cellNF:true,cellDates:false,cellText:true,cellFormula:true,sheetStubs:true})
        sections=extract(workbook,[],XLSX.utils,XLSX.SSF,Error)
        sections.push(...readers.charts(zip,'xl'))
      }else sections=readers[workerData.format](zip)
      if (sections.length > 2048 || sections.reduce((sum, section) => sum + section.text.length, 0) > 4000000) {
        throw new Error('Office extracted text exceeds safe parse limits (2048 sections/4 million characters); split the document')
      }
      parentPort.postMessage({ sections })
    } catch (error) { parentPort.postMessage({ error: String(error.message || error).slice(0, 1000) }) }
  `,
    { data, format, domPath, xlsxPath: format === 'xlsx' ? require.resolve('@e965/xlsx') : undefined },
    'Office',
    signal
  )
}

function readLegacyExcel(data: Buffer, signal?: AbortSignal): Promise<{ sections: StructuredFileSection[] }> {
  return runDocumentWorker(
    String.raw`
    const { parentPort, workerData } = require('node:worker_threads')
    const XLSX = require(workerData.xlsxPath)
    const extract = (${extractSpreadsheetSections.toString()})
    try {
      const data = Buffer.from(workerData.data.buffer, workerData.data.byteOffset, workerData.data.byteLength)
      const compound = data.subarray(0, 8).toString('hex') === 'd0cf11e0a1b11ae1'
      let biff = data
      if (compound) {
        const container = XLSX.CFB.read(data, { type: 'buffer' })
        if (XLSX.CFB.find(container, '/EncryptionInfo') || XLSX.CFB.find(container, '/encryption')) {
          throw new Error('Password-protected XLS is not supported; save an unlocked copy first')
        }
        const workbook = XLSX.CFB.find(container, '/Workbook') || XLSX.CFB.find(container, '/Book')
        if (!workbook?.content) throw new Error('Corrupt XLS: missing Workbook stream')
        biff = Buffer.isBuffer(workbook.content) ? workbook.content : Buffer.from(workbook.content)
      }
      // Accept binary BIFF only. SheetJS also sniffs HTML, text and ZIP, which use other read paths.
      if (biff.length < 8 || ![0x0009, 0x0209, 0x0409, 0x0809].includes(biff.readUInt16LE(0)) ||
          biff.readUInt16LE(2) < 4 || biff.readUInt16LE(2) + 4 > biff.length) {
        throw new Error('Invalid XLS: expected an Excel BIFF workbook')
      }
      const workbook = XLSX.read(biff, { type: 'buffer', cellFormula: true, cellText: true, cellNF:true, cellDates:false, sheetStubs:true })
      if (!workbook.SheetNames.length) throw new Error('Corrupt XLS: no worksheets found')
      if (workbook.SheetNames.length > 2048) throw new Error('Too many XLS worksheets; split the workbook first')
      const sections = extract(workbook, [], XLSX.utils, XLSX.SSF, Error)
      if (sections.length > 2048) throw new Error('Too many XLS sections; split the workbook first')
      parentPort.postMessage({ sections })
    } catch (error) { parentPort.postMessage({ error: String(error.message || error).slice(0, 1000) }) }
  `,
    { data, xlsxPath: require.resolve('@e965/xlsx') },
    'XLS workbook',
    signal
  )
}
