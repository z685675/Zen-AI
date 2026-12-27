import type * as NodePath from 'node:path'

import type { StructuredFileSection } from '@types'

import type { createOfficePackageXml } from './officePackageXml'

export type OfficeZip = {
  getEntry(name: string): { getData(): { toString(encoding: 'utf8'): string } } | null
  getEntries(): Array<{ entryName: string; getData(): { toString(encoding: 'utf8'): string } }>
}

/** Existing FileStorage XML readers, shared by stored files and isolated MCP reads.
 * Keep all runtime helpers inside this factory: its compiled function is also
 * executed in the worker, so it needs no application/bundler module imports.
 */
export function createStructuredOfficeReaders(
  path: Pick<typeof NodePath, 'posix'>,
  { parse, children, relationships, relationId }: ReturnType<typeof createOfficePackageXml>
) {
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

  const parseXmlAttributes = (value: string): Record<string, string> =>
    Object.fromEntries(
      Array.from(value.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)).map((match) => [
        match[1],
        decodeXmlText(match[2] ?? match[3] ?? '')
      ])
    )

  const numericSuffix = (value: string): number => Number(value.match(/(\d+)(?:\.[^.]+)?$/)?.[1] ?? 0)

  const columnNameToNumber = (value: string): number =>
    value
      .toUpperCase()
      .split('')
      .reduce((total, character) => total * 26 + character.charCodeAt(0) - 64, 0)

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

  const parseCellReference = (reference: string): { column: number; row: number } => {
    const match = reference.match(/^([A-Z]+)(\d+)$/i)
    return {
      column: match ? columnNameToNumber(match[1]) : 1,
      row: match ? Number(match[2]) : 1
    }
  }

  const wordAttr = (node: Element | undefined, name: string) => node?.getAttribute('w:' + name) || ''
  const wordEsc = (text: string) => text.replace(/\|/g, '\\|').replace(/\r?\n/g, '<br>')
  function paragraph(node: Element) {
    const result: string[] = []
    const visit = (part: Element, depth: number) => {
      if (depth > 64) throw Error('Word nesting exceeds safe limits')
      if (part.localName === 't') result.push(part.textContent ?? '')
      else if (part.localName === 'tab') result.push('\t')
      else if (part.localName === 'br' && wordAttr(part, 'type') !== 'page') result.push('\n')
      else for (const child of children(part)) visit(child, depth + 1)
    }
    visit(node, 0)
    return result.join('')
  }
  function wordTable(table: Element, depth = 0): string {
    if (depth > 12) throw Error('Word table nesting exceeds safe limits')
    const count = (node: Element | undefined) => Math.max(1, Math.min(128, Number(wordAttr(node, 'val')) || 1))
    return children(table, 'tr')
      .map((row) => {
        const before = children(children(row, 'trPr')[0], 'gridBefore')[0]
        const cells: string[] = Array(before ? count(before) : 0).fill('')
        for (const cell of children(row, 'tc')) {
          const props = children(cell, 'tcPr')[0]
          const span = count(children(props, 'gridSpan')[0])
          const merge = children(props, 'vMerge')[0]
          const horizontal = children(props, 'hMerge')[0]
          const continuation = [merge, horizontal].some((el) => el && wordAttr(el, 'val') !== 'restart')
          const content = children(cell).flatMap((block) =>
            block.localName === 'p'
              ? [wordEsc(paragraph(block))]
              : block.localName === 'tbl'
                ? ['[嵌套表] ' + wordTable(block, depth + 1).replace(/\n/g, '<br>')]
                : []
          )
          if (cells.length + span > 512) throw Error('Word table exceeds safe column limits')
          cells.push(continuation ? '' : content.join('<br>'), ...Array(span - 1).fill(''))
        }
        const after = children(children(row, 'trPr')[0], 'gridAfter')[0]
        if (after) cells.push(...Array(count(after)).fill(''))
        return cells.join(' | ')
      })
      .join('\n')
  }

  const readStructuredDocx = (zip: OfficeZip): StructuredFileSection[] => {
    const document = parse(getZipEntryText(zip, 'word/document.xml'))
    const body = children(document, 'body')[0] ?? document
    if (!body) return []
    const styles = new Map(
      children(parse(getZipEntryText(zip, 'word/styles.xml')), 'style')
        .filter((style) => wordAttr(style, 'type') === 'paragraph')
        .map((style) => [wordAttr(style, 'styleId'), style])
    )
    const heading = (p: Element) => {
      const props = children(p, 'pPr')[0]
      const level = (n: Element | undefined) =>
        wordAttr(children(n, 'outlineLvl')[0], 'val') || wordAttr(children(n, 'outlineLevel')[0], 'val')
      const explicit = level(props)
      if (explicit) return /^[0-8]$/.test(explicit)
      let id = wordAttr(children(props, 'pStyle')[0], 'val')
      const seen = new Set<string>()
      while (id && seen.size < 32 && !seen.has(id)) {
        seen.add(id)
        if (/^title$/i.test(id)) return false
        const style = styles.get(id)
        if (!style) return /^(?:heading|标题)[1-9]$/i.test(id)
        const depth = level(children(style, 'pPr')[0])
        if (depth) return /^[0-8]$/.test(depth)
        id = wordAttr(children(style, 'basedOn')[0], 'val')
      }
      return false
    }
    const sections: StructuredFileSection[] = []
    let page = 1,
      table = 0,
      section = ''
    let lines: string[] = []
    const location = () => ({ page, ...(section ? { section } : {}) })
    const flush = () => {
      const text = lines.join('\n').trim()
      if (text) sections.push({ text, metadata: location() })
      lines = []
    }
    for (const node of children(body)) {
      if (node.localName === 'tbl') {
        flush()
        const text = wordTable(node)
        if (text) sections.push({ text, metadata: { ...location(), table: ++table } })
      } else if (node.localName === 'p') {
        const text = paragraph(node)
        if (text && heading(node)) {
          flush()
          section = text
        }
        if (text) lines.push(text)
        const pageBreak = Array.from(node.getElementsByTagName('*')).some(
          (n) => n.localName === 'lastRenderedPageBreak' || (n.localName === 'br' && wordAttr(n, 'type') === 'page')
        )
        if (pageBreak) {
          flush()
          page++
        }
      }
    }
    flush()
    return sections
  }

  const embeddedId = (node: Element) =>
    node.getAttribute('r:embed') ||
    node.getAttributeNS('http://schemas.openxmlformats.org/officeDocument/2006/relationships', 'embed') ||
    node.getAttributeNS('http://purl.oclc.org/ooxml/officeDocument/relationships', 'embed')

  function pptxSlides(zip: OfficeZip) {
    const read = (name: string) => getZipEntryText(zip, name)
    const part = 'ppt/presentation.xml'
    const main = parse(read(part))
    const slides = children(children(main, 'sldIdLst')[0], 'sldId')
    const rels = relationships(read, part)
    // Older metadata-less imports can still list their isolated slide text.
    const ordered = slides.length
      ? slides.map((slide) => {
          const rel = rels.get(relationId(slide))
          if (!rel || rel.kind !== 'slide' || !/^ppt\/slides\/[^/]+\.xml$/.test(rel.target) || !read(rel.target))
            throw Error('Invalid PPT slide relationship')
          return rel.target
        })
      : rels.size || children(main, 'sldIdLst').length
        ? []
        : zip
            .getEntries()
            .map((e) => e.entryName)
            .filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name))
            .sort((a, b) => numericSuffix(a) - numericSuffix(b))
    if (new Set(ordered).size !== ordered.length) throw Error('Duplicate PPT slide relationship')
    return ordered.map((slide, index) => {
      const xml = read(slide)
      const rels = relationships(read, slide)
      const referenced = new Set<string>()
      const root = parse(xml)
      if (root)
        for (const element of Array.from(root.getElementsByTagName('*'))) {
          if (element.localName === 'blip') {
            const id = embeddedId(element)
            if (id) referenced.add(id)
          }
        }
      const media = [...referenced]
        .map((id) => rels.get(id))
        .filter(
          (rel) =>
            rel?.kind === 'image' &&
            /^ppt\/media\/[^/]+\.(?:png|jpe?g|gif|webp|bmp|tiff?|emf|wmf|svg)$/i.test(rel.target) &&
            zip.getEntry(rel.target)
        )
        .map((rel) => rel!.target)
      const noteRels = [...rels.values()].filter((rel) => rel.kind === 'notesSlide')
      const notes =
        noteRels.length === 1 && /^ppt\/notesSlides\/[^/]+\.xml$/.test(noteRels[0].target)
          ? read(noteRels[0].target)
          : ''
      return { slide: index + 1, xml, notes, media }
    })
  }
  function docxMedia(zip: OfficeZip) {
    const read = (name: string) => getZipEntryText(zip, name)
    const part = 'word/document.xml'
    const rels = relationships(read, part)
    const locations = new Map<string, string[]>()
    const root = parse(read(part))
    let page = 1
    if (root)
      for (const node of Array.from(root.getElementsByTagName('*'))) {
        if (
          node.localName === 'lastRenderedPageBreak' ||
          (node.localName === 'br' && wordAttr(node, 'type') === 'page')
        )
          page++
        if (node.localName !== 'blip') continue
        const id = embeddedId(node)
        const rel = id && rels.get(id)
        if (!rel || rel.kind !== 'image' || !/^word\/media\/[^/]+$/.test(rel.target) || !zip.getEntry(rel.target))
          continue
        const pages = locations.get(rel.target) ?? []
        const name = '第 ' + page + ' 页'
        if (!pages.includes(name)) pages.push(name)
        locations.set(rel.target, pages)
      }
    return locations
  }

  const readStructuredPptx = (zip: OfficeZip): StructuredFileSection[] => {
    const pages = pptxSlides(zip)
    const slideSections = pages
      .map(({ slide, xml, notes, media }) => {
        const text = extractXmlTagText(xml, 'a:t').filter(Boolean)
        const notesText = extractXmlTagText(notes, 'a:t').filter(Boolean)
        return {
          text: [
            ...text,
            ...(notesText.length ? ['[备注]\n' + notesText.join('\n')] : []),
            ...(media.length ? ['[嵌入图片/媒体]\n' + media.map((name) => path.posix.basename(name)).join(', ')] : [])
          ].join('\n'),
          metadata: { slide, ...(text[0] ? { section: text[0] } : {}) }
        }
      })
      .filter((section) => section.text.trim())
    return [...slideSections, ...readCharts(zip, 'ppt')]
  }

  const readCharts = (zip: OfficeZip, kind: 'ppt' | 'xl'): StructuredFileSection[] => {
    const chartSections = zip
      .getEntries()
      .filter((entry) => entry.entryName.startsWith(kind + '/charts/') && /\/chart[^/]*\.xml$/i.test(entry.entryName))
      .map((entry) => {
        const xml = entry.getData().toString('utf8')
        const titles = extractXmlTagText(xml, 'c:t').filter(Boolean)
        const formulas = extractXmlTagText(xml, 'c:f').filter(Boolean)
        const values = extractXmlTagText(xml, 'c:v').filter(Boolean)
        return {
          text: [
            `图表：${path.posix.basename(entry.entryName)}`,
            ...(titles.length > 0 ? [`标题：${titles.join(' / ')}`] : []),
            ...(formulas.length > 0 ? [`数据范围：${formulas.join('；')}`] : []),
            ...(values.length > 0 ? [`缓存数据：${values.join('、')}`] : [])
          ].join('\n'),
          metadata: { section: 'chart' }
        }
      })
      .filter((section) => section.text.trim())

    return chartSections
  }

  const readStructuredXlsxXml = (zip: OfficeZip): StructuredFileSection[] => {
    const sharedStringsXml = getZipEntryText(zip, 'xl/sharedStrings.xml')
    const sharedStrings = (sharedStringsXml.match(/<si(?:\s[^>]*)?>[\s\S]*?<\/si>/g) ?? []).map((item) =>
      extractXmlTagText(item, 't').join('')
    )
    const workbookXml = getZipEntryText(zip, 'xl/workbook.xml')
    const workbookRels = getZipEntryText(zip, 'xl/_rels/workbook.xml.rels')
    const relationTargets = new Map(
      Array.from(workbookRels.matchAll(/<Relationship\b([^>]*)\/?>/g))
        .map((match) => parseXmlAttributes(match[1]))
        .filter((attributes) => attributes.Id && attributes.Target)
        .map((attributes) => [attributes.Id, attributes.Target])
    )
    const sheets = Array.from(workbookXml.matchAll(/<sheet\b([^>]*)\/?>/g))
      .map((match) => parseXmlAttributes(match[1]))
      .filter((attributes) => attributes.name)
      .map((attributes, index) => ({
        name: attributes.name,
        relationId: attributes['r:id'] ?? attributes.id ?? '',
        fallbackTarget: `worksheets/sheet${index + 1}.xml`
      }))
    const sections: StructuredFileSection[] = []

    for (const sheet of sheets) {
      const target = relationTargets.get(sheet.relationId) ?? sheet.fallbackTarget
      const normalizedTarget = target.startsWith('/xl/')
        ? target.slice(1)
        : target.startsWith('xl/')
          ? target
          : path.posix.normalize(path.posix.join('xl', target))
      const sheetXml = getZipEntryText(zip, normalizedTarget)
      if (!sheetXml) continue

      const rows = new Map<number, Array<{ reference: string; column: number; value: string }>>()
      for (const match of sheetXml.matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/g)) {
        const attributes = match[1]
        const body = match[2]
        const reference = attributes.match(/\br="([^"]+)"/)?.[1] ?? 'A1'
        const type = attributes.match(/\bt="([^"]+)"/)?.[1] ?? ''
        const formula = extractXmlTagText(body, 'f')[0]
        const rawValue = extractXmlTagText(body, type === 'inlineStr' ? 't' : 'v')[0] ?? ''
        const value = type === 's' ? (sharedStrings[Number(rawValue)] ?? rawValue) : rawValue
        const displayValue = formula ? `=${formula}${value ? ` -> ${value}` : ''}` : value
        if (!displayValue) continue
        const position = parseCellReference(reference)
        const cells = rows.get(position.row) ?? []
        cells.push({ reference, column: position.column, value: displayValue })
        rows.set(position.row, cells)
      }

      const sortedRows = [...rows.entries()].sort(([left], [right]) => left - right)
      let table = 0
      let tableRows: typeof sortedRows = []
      let previousRow = -2

      const flushTable = () => {
        if (tableRows.length === 0) return
        table += 1
        for (let offset = 0; offset < tableRows.length; offset += 100) {
          const batch = tableRows.slice(offset, offset + 100)
          const firstRow = batch[0][0]
          const lastRow = batch.at(-1)?.[0] ?? firstRow
          let maxColumn = 1
          for (const [, cells] of batch) {
            for (const cell of cells) maxColumn = Math.max(maxColumn, cell.column)
          }
          sections.push({
            text: batch
              .map(([, cells]) =>
                cells
                  .sort((left, right) => left.column - right.column)
                  .map((cell) => `${cell.reference}: ${cell.value}`)
                  .join(' | ')
              )
              .join('\n'),
            metadata: {
              sheet: sheet.name,
              table,
              cellRange: `A${firstRow}:${numberToColumnName(maxColumn)}${lastRow}`
            }
          })
        }
        tableRows = []
      }

      for (const row of sortedRows) {
        if (tableRows.length > 0 && row[0] - previousRow > 1) {
          flushTable()
        }
        tableRows.push(row)
        previousRow = row[0]
      }
      flushTable()
    }

    return sections
  }

  return {
    docx: readStructuredDocx,
    pptx: readStructuredPptx,
    xlsx: readStructuredXlsxXml,
    charts: readCharts,
    pptxSlides,
    docxMedia
  }
}
