import type { crc32, inflateRawSync } from 'node:zlib'

import type { OfficeDomParser } from './officePackageXml'

/** Also executed inside the bounded Office worker. Never inflate unselected entries. */
export function readOfficeZipDirectory(data: Buffer) {
  const decode = new TextDecoder('utf-8', { fatal: true })
  const invalid = (message: string): never => {
    throw new Error('Unsafe Office ZIP: ' + message)
  }
  const extra = (from: number, to: number) => {
    while (from < to) {
      if (from + 4 > to || data.readUInt16LE(from) === 1) invalid('invalid extra field or ZIP64')
      from += 4 + data.readUInt16LE(from + 2)
    }
    if (from !== to) invalid('invalid extra length')
  }
  let end = -1
  for (let i = data.length - 22; i >= Math.max(0, data.length - 65557); i--) {
    if (data.readUInt32LE(i) === 0x06054b50 && i + 22 + data.readUInt16LE(i + 20) === data.length) {
      end = i
      break
    }
  }
  if (end < 0) invalid('missing end record')
  const count = data.readUInt16LE(end + 10)
  const length = data.readUInt32LE(end + 12)
  const directory = data.readUInt32LE(end + 16)
  if (
    data.readUInt32LE(end + 4) !== 0 ||
    data.readUInt16LE(end + 8) !== count ||
    count > 4096 ||
    length > 4 * 1024 * 1024 ||
    directory + length !== end
  )
    invalid('directory limits (4096 entries, 4 MiB), ZIP64 or multidisk')
  const entries = new Map<
    string,
    { method: number; crc: number; compressedSize: number; size: number; start: number }
  >()
  const names = new Map<string, boolean>()
  const ranges: { start: number; end: number }[] = []
  let at = directory
  for (let i = 0; i < count; i++) {
    if (at + 46 > end || data.readUInt32LE(at) !== 0x02014b50) invalid('central header')
    const flags = data.readUInt16LE(at + 8)
    const method = data.readUInt16LE(at + 10)
    const crc = data.readUInt32LE(at + 16)
    const compressedSize = data.readUInt32LE(at + 20)
    const size = data.readUInt32LE(at + 24)
    const nameLength = data.readUInt16LE(at + 28)
    const nameStart = at + 46
    const extraStart = nameStart + nameLength
    const extraEnd = extraStart + data.readUInt16LE(at + 30)
    const next = extraEnd + data.readUInt16LE(at + 32)
    const offset = data.readUInt32LE(at + 42)
    if (
      nameLength === 0 ||
      nameLength > 256 ||
      next > end ||
      data.readUInt16LE(at + 34) !== 0 ||
      data.readUInt16LE(at + 6) >= 45 ||
      flags & ~0x080e ||
      ![0, 8].includes(method) ||
      compressedSize === 0xffffffff ||
      size === 0xffffffff ||
      (method === 0 && size !== compressedSize)
    )
      invalid('unsupported entry flags, size, disk or compression')
    extra(extraStart, extraEnd)
    const rawName = data.subarray(nameStart, extraStart)
    const name = decode.decode(rawName)
    const canonical = name.normalize('NFC').replace(/\/$/, '').toLowerCase()
    if (
      // oxlint-disable-next-line no-control-regex -- ZIP names must not contain control characters.
      /[\u0000-\u001f\\:%]/.test(name) ||
      name
        .replace(/\/$/, '')
        .split('/')
        .some((p) => !p || p === '.' || p === '..') ||
      names.has(canonical)
    )
      invalid('duplicate or unsafe entry name')
    names.set(canonical, name.endsWith('/'))
    at = next
    if (
      offset + 30 > directory ||
      data.readUInt32LE(offset) !== 0x04034b50 ||
      data.readUInt16LE(offset + 4) >= 45 ||
      data.readUInt16LE(offset + 6) !== flags ||
      data.readUInt16LE(offset + 8) !== method ||
      data.readUInt16LE(offset + 26) !== nameLength
    )
      invalid('local header mismatch')
    const localName = offset + 30
    const localExtra = localName + nameLength
    const start = localExtra + data.readUInt16LE(offset + 28)
    let finish = start + compressedSize
    if (finish > directory || !rawName.equals(data.subarray(localName, localExtra)))
      invalid('local name or range mismatch')
    extra(localExtra, start)
    const matches = (pos: number, zeros: boolean) =>
      [crc, compressedSize, size].every((value, index) => {
        const found = data.readUInt32LE(pos + 4 * index)
        return found === value || (zeros && found === 0)
      })
    if (!matches(offset + 14, Boolean(flags & 8))) invalid('local CRC or size mismatch')
    if (flags & 8) {
      if (finish + 16 <= directory && data.readUInt32LE(finish) === 0x08074b50 && matches(finish + 4, false))
        finish += 16
      else if (finish + 12 <= directory && matches(finish, false)) finish += 12
      else invalid('invalid data descriptor')
    }
    ranges.push({ start: offset, end: finish })
    entries.set(name, { method, crc, compressedSize, size, start })
  }
  if (at !== end) invalid('directory length')
  for (const name of names.keys()) {
    for (let slash = name.indexOf('/'); slash >= 0; slash = name.indexOf('/', slash + 1)) {
      if (names.get(name.slice(0, slash)) === false) invalid('file and directory name conflict')
    }
  }
  ranges.sort((a, b) => a.start - b.start)
  if (ranges.some((range, index) => index > 0 && ranges[index - 1].end > range.start))
    invalid('overlapping local entries')
  return entries
}

export function readOfficeXml(
  data: Buffer,
  entries: ReturnType<typeof readOfficeZipDirectory>,
  relevant: RegExp,
  inflate: typeof inflateRawSync,
  crc: typeof crc32,
  DOMParser: OfficeDomParser
) {
  const xml = new Map<string, string>()
  const decode = new TextDecoder('utf-8', { fatal: true })
  const fail = (message: string): never => {
    throw new Error('Corrupt Office XML: ' + message.slice(0, 200))
  }
  const parser = new DOMParser({ errorHandler: { warning: fail, error: fail, fatalError: fail } })
  let total = 0
  for (const [name, record] of entries) {
    if (!relevant.test(name)) continue
    const { size, compressedSize, method, start } = record
    total += size
    if (
      size > 8 * 1024 * 1024 ||
      total > 24 * 1024 * 1024 ||
      (size && (!compressedSize || size / compressedSize > 1000))
    )
      fail('unsafe XML entry size/compression')
    const compressed = data.subarray(start, start + compressedSize)
    const plain = method === 8 ? inflate(compressed, { maxOutputLength: Math.max(1, size) }) : compressed
    if (plain.length !== size || crc(plain) !== record.crc) fail('CRC or length mismatch')
    const text = decode.decode(plain)
    if (/<!DOCTYPE|<!ENTITY/i.test(text)) fail('DTD/entities are prohibited')
    if (!parser.parseFromString(text, 'text/xml').documentElement) fail('missing root')
    xml.set(name, text)
  }
  return xml
}

export function assertStoredOnly(
  clean: Buffer,
  expected: Map<string, Buffer>,
  entries: ReturnType<typeof readOfficeZipDirectory>,
  crc: typeof crc32
) {
  if (entries.size !== expected.size) throw Error('Unexpected STORE entry count')
  let total = 0
  for (const [name, { method, size, start, crc: checksum }] of entries) {
    const content = expected.get(name)
    const bytes = clean.subarray(start, start + size)
    total += size
    if (
      method !== 0 ||
      !content ||
      content.length !== size ||
      !content.equals(bytes) ||
      crc(bytes) !== checksum ||
      total > 24 * 1024 * 1024
    )
      throw Error('Unexpected STORE part')
  }
}
