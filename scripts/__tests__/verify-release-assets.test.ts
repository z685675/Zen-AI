import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'

import { describe, expect, it } from 'vitest'

const { verifyReleaseAssets } = createRequire(import.meta.url)('../verify-release-assets.js')

function release() {
  const names = ['latest.yml', 'latest-mac.yml']
  for (const arch of ['x64', 'arm64']) {
    for (const kind of ['setup', 'portable']) names.push(`Zen-AI-1.1.76-windows-${arch}-${kind}.exe`)
    for (const ext of ['dmg', 'zip']) names.push(`Zen-AI-1.1.76-macos-${arch}.${ext}`)
  }
  for (const target of ['windows-x64', 'macos-x64', 'macos-arm64']) {
    const name = `Zen-AI-Python-Runtime-p2-${target}.zip`
    names.push(name, `${name}.sha256`)
  }
  return { tagName: 'v1.1.76', body: 'Reviewed release notes', assets: names.map((name) => ({ name, size: 100 })) }
}

describe('release publication gate', () => {
  it('requires all platforms and the current Python runtime profile', () => {
    expect(verifyReleaseAssets(release(), 'v1.1.76', '2')).toBe(16)
  })
  it.each([
    'Zen-AI-1.1.76-macos-arm64.zip',
    'Zen-AI-1.1.76-windows-arm64-setup.exe',
    'Zen-AI-Python-Runtime-p2-windows-x64.zip',
    'Zen-AI-Python-Runtime-p2-macos-x64.zip.sha256'
  ])('blocks a missing %s', (name) => {
    const incomplete = release()
    incomplete.assets = incomplete.assets.filter((asset) => asset.name !== name)
    expect(() => verifyReleaseAssets(incomplete, 'v1.1.76', '2')).toThrow('incomplete')
  })
  it('rejects empty assets, obsolete runtime profiles, wrong tags and missing release notes', () => {
    const empty = release()
    empty.assets[0].size = 0
    expect(() => verifyReleaseAssets(empty, 'v1.1.76', '2')).toThrow('incomplete')
    expect(() => verifyReleaseAssets(release(), 'v1.1.76', '1')).toThrow('incomplete')
    expect(() => verifyReleaseAssets(release(), 'v1.1.77', '2')).toThrow('mismatch')
    expect(() => verifyReleaseAssets({ ...release(), body: '' }, 'v1.1.76', '2')).toThrow('notes')
  })
})

it('checks release metadata against actual bytes, including same-size replacements', async () => {
  const { verifyReleaseMetadata } = createRequire(import.meta.url)('../verify-release-metadata.js')
  const dir = mkdtempSync(path.join(os.tmpdir(), 'zen-release-'))
  try {
    const url = 'Zen-AI-1.2.1-macos-x64.dmg'
    const sha512 = createHash('sha512').update('good').digest('base64')
    const file = path.join(dir, url)
    const manifest = (size: number, reference = url) =>
      writeFileSync(
        path.join(dir, 'latest-mac.yml'),
        JSON.stringify({ files: [{ url: reference, size, sha512 }], path: reference, sha512 })
      )
    manifest(4)
    await expect(verifyReleaseMetadata(dir)).rejects.toThrow('ENOENT')
    writeFileSync(file, 'evil')
    await expect(verifyReleaseMetadata(dir)).rejects.toThrow('SHA-512')
    writeFileSync(file, 'good')
    manifest(3)
    await expect(verifyReleaseMetadata(dir)).rejects.toThrow('Size')
    manifest(4, '../unsafe')
    await expect(verifyReleaseMetadata(dir)).rejects.toThrow('Invalid')
    manifest(4, url.replace('Zen-AI', 'Zen%20AI'))
    await expect(verifyReleaseMetadata(dir)).resolves.toContain('  Zen AI-1.2.1-macos-x64.dmg')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('accepts Windows NSIS latest.yml entries without a size field while still verifying sha512 and non-empty bytes', async () => {
  const { verifyReleaseMetadata } = createRequire(import.meta.url)('../verify-release-metadata.js')
  const dir = mkdtempSync(path.join(os.tmpdir(), 'zen-release-win-'))
  try {
    const x64Url = 'Zen-AI-1.2.3-windows-x64-setup.exe'
    const arm64Url = 'Zen-AI-1.2.3-windows-arm64-setup.exe'
    const x64Sha = createHash('sha512').update('win-x64-payload').digest('base64')
    const arm64Sha = createHash('sha512').update('win-arm64-payload').digest('base64')
    writeFileSync(path.join(dir, x64Url), 'win-x64-payload')
    writeFileSync(path.join(dir, arm64Url), 'win-arm64-payload')
    writeFileSync(
      path.join(dir, 'latest.yml'),
      [
        'version: 1.2.3',
        'files:',
        `  - url: ${x64Url}`,
        `    sha512: ${x64Sha}`,
        `  - url: ${arm64Url}`,
        `    sha512: ${arm64Sha}`,
        `path: ${x64Url}`,
        `sha512: ${x64Sha}`
      ].join('\n')
    )
    const checksums = await verifyReleaseMetadata(dir)
    expect(checksums).toContain(`  ${x64Url}`)
    expect(checksums).toContain(`  ${arm64Url}`)

    // Empty file must still be rejected even when size is omitted
    writeFileSync(path.join(dir, arm64Url), '')
    await expect(verifyReleaseMetadata(dir)).rejects.toThrow('Size mismatch')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
