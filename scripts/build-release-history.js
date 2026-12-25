const fs = require('node:fs')
const path = require('node:path')
const semver = require('semver')

const PUBLIC_RELEASE_HISTORY_MIN_VERSION = '1.2.3'
const PUBLIC_RELEASE_HISTORY_MAX_ENTRIES = 5

// Only GitHub's published stable releases enter the public/offline archive.
// Tags and draft Markdown files are not evidence of publication.
function buildReleaseHistory(pages, now = new Date().toISOString(), options = {}) {
  if (!Array.isArray(pages)) throw new Error('Expected GitHub release pages')
  const minVersion =
    typeof options.minVersion === 'string' && semver.valid(options.minVersion) ? options.minVersion : null
  const maxEntries =
    typeof options.maxEntries === 'number' && Number.isInteger(options.maxEntries) && options.maxEntries > 0
      ? options.maxEntries
      : null
  const entries = new Map()
  for (const release of pages.flat()) {
    if (!release || typeof release !== 'object') continue
    const version = (release.tag_name ?? release.tagName ?? '').replace(/^v/, '')
    const date = release.published_at ?? release.publishedAt
    if (
      release.draft === true ||
      release.isDraft === true ||
      release.prerelease === true ||
      release.isPrerelease === true ||
      !/^\d+\.\d+\.\d+$/.test(version) ||
      !semver.valid(version) ||
      typeof date !== 'string' ||
      !Number.isFinite(Date.parse(date))
    )
      continue
    if (minVersion && !semver.gte(version, minVersion)) continue
    entries.set(version, {
      version,
      releaseDate: new Date(date).toISOString(),
      notes: typeof release.body === 'string' ? release.body.trim() : ''
    })
  }
  const sorted = [...entries.values()].sort((a, b) => semver.rcompare(a.version, b.version))
  return {
    schemaVersion: 1,
    updatedAt: now,
    entries: maxEntries ? sorted.slice(0, maxEntries) : sorted
  }
}

if (require.main === module) {
  const args = process.argv.slice(2)
  const input = args[args.indexOf('--input') + 1]
  const output = args[args.indexOf('--output') + 1]
  if (!args.includes('--input') || !args.includes('--output') || !input || !output)
    throw new Error('Usage: build-release-history.js --input releases.json --output history.json')
  const history = buildReleaseHistory(JSON.parse(fs.readFileSync(input, 'utf8')), undefined, {
    minVersion: PUBLIC_RELEASE_HISTORY_MIN_VERSION,
    maxEntries: PUBLIC_RELEASE_HISTORY_MAX_ENTRIES
  })
  fs.mkdirSync(path.dirname(output), { recursive: true })
  fs.writeFileSync(output, `${JSON.stringify(history, null, 2)}\n`)
  console.log(
    `[release-history] Archived ${history.entries.length} published versions (>= ${PUBLIC_RELEASE_HISTORY_MIN_VERSION}, max ${PUBLIC_RELEASE_HISTORY_MAX_ENTRIES})`
  )
}

module.exports = {
  buildReleaseHistory,
  PUBLIC_RELEASE_HISTORY_MIN_VERSION,
  PUBLIC_RELEASE_HISTORY_MAX_ENTRIES
}
