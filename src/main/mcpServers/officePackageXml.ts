import type * as NodePath from 'node:path'

import type * as XLSX from '@e965/xlsx'
export type OfficeDomParser = new (options?: {
  errorHandler?: Record<'warning' | 'error' | 'fatalError', (message: string) => void>
}) => { parseFromString(text: string, mime: 'text/xml'): Document }

export function createOfficePackageXml(path: Pick<typeof NodePath, 'posix'>, DOMParser: OfficeDomParser) {
  const relBase = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/'
  const strictBase = 'http://purl.oclc.org/ooxml/officeDocument/relationships/'
  const opc = 'http://schemas.openxmlformats.org/package/2006/'
  const parser = new DOMParser()
  const parse = (text: string) => (text ? parser.parseFromString(text, 'text/xml').documentElement : undefined)
  const children = (node: Element | undefined | null, localName?: string): Element[] =>
    node
      ? Array.from(node.childNodes).filter(
          (n): n is Element => n.nodeType === 1 && (!localName || (n as Element).localName === localName)
        )
      : []
  const relationId = (node: Element) =>
    node.getAttributeNS(relBase.slice(0, -1), 'id') ||
    node.getAttributeNS(strictBase.slice(0, -1), 'id') ||
    node.getAttribute('r:id') ||
    ''
  const escape = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;')

  function relationships(read: (name: string) => string, part: string) {
    const dir = part ? path.posix.dirname(part) : ''
    const file = part ? path.posix.join(dir, '_rels', path.posix.basename(part) + '.rels') : '_rels/.rels'
    const root = parse(read(file))
    const map = new Map<string, { id: string; kind: string; type: string; target: string }>()
    const seen = new Set<string>()
    if (!root) return map
    if (root.localName !== 'Relationships' || root.namespaceURI !== opc + 'relationships')
      throw Error('Invalid relationship part')
    for (const child of children(root, 'Relationship')) {
      const id = child.getAttribute('Id'),
        type = child.getAttribute('Type'),
        target = child.getAttribute('Target')
      if (!id || !type || seen.has(id)) throw Error('Duplicate or missing relationship ID')
      seen.add(id)
      if (child.getAttribute('TargetMode') === 'External') continue
      const kind = type.startsWith(relBase)
        ? type.slice(relBase.length)
        : type.startsWith(strictBase)
          ? type.slice(strictBase.length)
          : ''
      if (!kind || !target) continue
      // Resolve by segment to reject attempts to traverse above the package root.
      // oxlint-disable-next-line no-control-regex -- Reject control characters in package paths.
      if (/[:\\?#%\u0000-\u001f]/.test(target) || target.startsWith('//')) throw Error('Unsafe relationship target')
      const resolved = target.startsWith('/') ? [] : dir.split('/').filter((p) => p && p !== '.')
      for (const segment of target.replace(/^\//, '').split('/')) {
        if (!segment || segment === '.') continue
        if (segment === '..') {
          if (!resolved.length) throw Error('Relationship escapes the Office package')
          resolved.pop()
        } else resolved.push(segment)
      }
      map.set(id, { id, kind, type, target: resolved.join('/') })
    }
    return map
  }
  return { parse, children, relationships, relationId, escape, opc }
}

/** The input map contains only validated XML. This function never reads an archive. */
export function makeStoredWorkbook(
  xml: Map<string, string>,
  xlsx: typeof XLSX,
  api: ReturnType<typeof createOfficePackageXml>
) {
  const { parse, children, relationships, relationId, escape, opc } = api
  const read = (name: string) => xml.get(name) ?? ''
  if (parse(read('[Content_Types].xml'))?.localName !== 'Types') throw Error('Missing Excel content types')
  const roots = [...relationships(read, '').values()].filter((rel) => rel.kind === 'officeDocument')
  if (roots.length !== 1 || roots[0].target !== 'xl/workbook.xml') throw Error('Invalid Excel workbook relationship')
  const workbook = 'xl/workbook.xml'
  const book = parse(read(workbook))
  if (book?.localName !== 'workbook') throw Error('Missing Excel workbook')
  const sheets = children(children(book, 'sheets')[0], 'sheet')
  if (!sheets.length || sheets.length > 2048) throw Error('Invalid Excel worksheet count')
  const rels = relationships(read, workbook)
  const parts = new Map<string, Buffer>()
  const contentTypes = new Map<string, string>()
  const contentPrefix = 'application/vnd.openxmlformats-officedocument.'
  const sheetPrefix = contentPrefix + 'spreadsheetml.'
  const add = (name: string, text: string, type?: string) => {
    if (!text || parts.has(name)) throw Error('Missing or duplicate Excel part: ' + name)
    parts.set(name, Buffer.from(text, 'utf8'))
    if (type) contentTypes.set(name, type)
  }
  const relations = (items: { id: string; type: string; target: string }[]) =>
    '<Relationships xmlns="' +
    opc +
    'relationships">' +
    items
      .map(
        (rel) =>
          '<Relationship Id="' +
          escape(rel.id) +
          '" Type="' +
          escape(rel.type) +
          '" Target="/' +
          escape(rel.target) +
          '"/>'
      )
      .join('') +
    '</Relationships>'
  const address = (value: string) => {
    if (!/^[A-Z]{1,3}[1-9]\d{0,6}$/.test(value)) throw Error('Invalid Excel cell reference')
    const pos = xlsx.utils.decode_cell(value)
    if (pos.r >= 1048576 || pos.c >= 16384) throw Error('Excel address outside worksheet limits')
    return pos
  }
  const range = (value: string) => {
    const fields = value.split(':')
    if (fields.length > 2) throw Error('Invalid Excel range')
    const first = address(fields[0]),
      last = address(fields[1] ?? fields[0])
    if (last.r < first.r || last.c < first.c || (last.r - first.r + 1) * (last.c - first.c + 1) > 32_000_000)
      throw Error('Excel declared range exceeds safe limits')
  }
  const kept: { id: string; type: string; target: string }[] = []
  let cells = 0,
    merges = 0
  for (const sheet of sheets) {
    const rel = rels.get(relationId(sheet))
    if (!rel || rel.kind !== 'worksheet' || !/^xl\/worksheets\/[^/]+\.xml$/.test(rel.target))
      throw Error('Missing or invalid Excel worksheet relationship')
    const ws = parse(read(rel.target))
    if (ws?.localName !== 'worksheet') throw Error('Invalid Excel worksheet')
    for (const node of children(ws, 'dimension')) range(node.getAttribute('ref') ?? '')
    for (const data of children(ws, 'sheetData'))
      for (const row of children(data, 'row')) {
        for (const cell of children(row, 'c')) {
          if (++cells > 100_000) throw Error('Too many Excel cells')
          const id = cell.getAttribute('r')
          if (id) address(id)
          for (const formula of children(cell, 'f')) {
            const ref = formula.getAttribute('ref')
            if (ref) range(ref)
          }
        }
      }
    for (const group of children(ws, 'mergeCells'))
      for (const merge of children(group, 'mergeCell')) {
        if (++merges > 4096) throw Error('Too many Excel merged ranges')
        range(merge.getAttribute('ref') ?? '')
      }
    add(rel.target, read(rel.target), sheetPrefix + 'worksheet+xml')
    kept.push(rel)
  }
  for (const [kind, pattern, contentType] of [
    ['styles', /^xl\/styles\.xml$/, sheetPrefix + 'styles+xml'],
    ['sharedStrings', /^xl\/sharedStrings\.xml$/, sheetPrefix + 'sharedStrings+xml'],
    ['theme', /^xl\/theme\/[^/]+\.xml$/, contentPrefix + 'theme+xml']
  ] as const) {
    const bindings = [...rels.values()].filter((rel) => rel.kind === kind)
    if (bindings.length > 1) throw Error('Conflicting Excel ' + kind + ' relationships')
    const rel = bindings[0]
    if (!rel) continue
    if (!pattern.test(rel.target) || !read(rel.target)) throw Error('Missing or invalid Excel ' + kind + ' part')
    if (kind === 'styles') {
      const style = parse(read(rel.target))
      if (style?.localName !== 'styleSheet' || children(style).some((group) => children(group).length > 4096))
        throw Error('Too many Excel styles or invalid style sheet')
    }
    add(rel.target, read(rel.target), contentType)
    kept.push(rel)
  }
  add(workbook, read(workbook), sheetPrefix + 'sheet.main+xml')
  add('_rels/.rels', relations(roots))
  add('xl/_rels/workbook.xml.rels', relations(kept))
  add(
    '[Content_Types].xml',
    '<Types xmlns="' +
      opc +
      'content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      [...contentTypes]
        .map(([name, type]) => '<Override PartName="/' + escape(name) + '" ContentType="' + type + '"/>')
        .join('') +
      '</Types>'
  )
  const zip = xlsx.CFB.utils.cfb_new()
  for (const [name, value] of parts) xlsx.CFB.utils.cfb_add(zip, name, value)
  const clean: Buffer = xlsx.CFB.write(zip, { type: 'buffer', fileType: 'zip', compression: false })
  return { clean, parts }
}
