const fs = require('node:fs')
const path = require('node:path')

function releaseDownloadConfig(base, allowlist = '') {
  const url = new URL(base)
  const allowed = new Set([
    url.host,
    ...allowlist
      .split(/[\s,]+/)
      .filter(Boolean)
      .map((host) => host.toLowerCase())
  ])
  function validate(candidate) {
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(candidate.hostname)
    if (
      !allowed.has(candidate.host) ||
      candidate.username ||
      candidate.password ||
      candidate.hash ||
      (candidate.protocol !== 'https:' && !(loopback && candidate.protocol === 'http:'))
    )
      throw new Error('Candidate URL or redirect host is not permitted: ' + candidate.host)
  }
  validate(url)
  if (url.search) throw new Error('Candidate base URL must be a directory URL')
  return { base: url.href.replace(/\/?$/, '/'), validate }
}

async function checkReleaseDownload(url, expectedSize, prefix, validate, request = fetch) {
  const last = prefix.length - 1
  for (let hop = 0; hop <= 5; hop++) {
    validate(url)
    const res = await request(url, {
      redirect: 'manual',
      signal: AbortSignal.timeout(20_000),
      headers: { range: 'bytes=0-' + last, 'accept-encoding': 'identity' }
    })
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      await res.body?.cancel()
      const next = res.headers.get('location')
      if (!next || hop === 5) throw new Error('Invalid candidate redirect')
      url = new URL(next, url)
      continue
    }
    const reader = res.body?.getReader()
    try {
      const length = res.headers.get('content-length')
      const encoding = res.headers.get('content-encoding')
      if (
        !reader ||
        (encoding && encoding.toLowerCase() !== 'identity') ||
        /(?:html|xhtml)/i.test(res.headers.get('content-type') || '')
      )
        throw new Error('Candidate served HTML or an invalid body')
      if (res.status === 200) {
        if (length !== String(expectedSize)) throw new Error('HTTP 200 Content-Length mismatch')
      } else if (res.status === 206) {
        if (
          res.headers.get('content-range') !== 'bytes 0-' + last + '/' + expectedSize ||
          (length !== null && length !== String(last + 1))
        )
          throw new Error('Invalid HTTP 206 Content-Range or length')
      } else throw new Error('Candidate returned HTTP ' + res.status)
      let count = 0
      while (count < prefix.length) {
        const { done, value } = await reader.read()
        if (done) throw new Error('Incomplete candidate body')
        if (res.status === 206 && count + value.length > prefix.length) throw new Error('Unexpected range body length')
        const sample = Buffer.from(value.subarray(0, prefix.length - count))
        if (count === 0 && /^\s*(?:<!doctype\s+html\b|<html\b)/i.test(sample.toString('utf8')))
          throw new Error('Candidate served an HTML page')
        if (!sample.equals(prefix.subarray(count, count + sample.length)))
          throw new Error('Candidate body differs from installer')
        count += sample.length
      }
      if (res.status === 206 && !(await reader.read()).done) throw new Error('Unexpected extra range bytes')
      return
    } finally {
      await reader?.cancel().catch(() => {})
    }
  }
}

async function main(directory) {
  const { base, validate } = releaseDownloadConfig(
    process.env.RELEASE_DOWNLOAD_BASE_URL,
    process.env.RELEASE_DOWNLOAD_ALLOWED_HOSTS
  )
  if (directory === '--check-config') return
  const manifest = fs.readFileSync(0, 'utf8')
  for (const line of manifest.trimEnd().split('\n')) {
    const name = /^[a-f0-9]{128}  ([a-zA-Z0-9][a-zA-Z0-9._ +()-]*)$/.exec(line)?.[1]
    if (!name) throw new Error('Invalid verified checksum record')
    const local = name.replace(/^Zen[ .]AI-(.+-macos-.+\.dmg)$/, 'Zen-AI-$1')
    const file = fs.openSync(path.join(directory, local), 'r')
    try {
      const size = fs.fstatSync(file).size
      const prefix = Buffer.alloc(Math.min(4096, size))
      if (!prefix.length || fs.readSync(file, prefix) !== prefix.length) throw new Error('Cannot read candidate sample')
      await checkReleaseDownload(new URL(encodeURIComponent(name), base), size, prefix, validate)
      process.stdout.write('[download verified] ' + name + '\n')
    } finally {
      fs.closeSync(file)
    }
  }
}

if (require.main === module)
  main(process.argv[2]).catch((error) => {
    process.stderr.write(error.message + '\n')
    process.exitCode = 1
  })
module.exports = { checkReleaseDownload, releaseDownloadConfig }
