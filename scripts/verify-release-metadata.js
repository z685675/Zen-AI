const { createHash } = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const YAML = require('yaml')

async function verifyReleaseMetadata(directory) {
  const files = new Map()
  const digests = new Map()
  async function check(url, size, sha512) {
    if (typeof url !== 'string' || typeof sha512 !== 'string' || !sha512.trim()) {
      throw new Error('Invalid release asset name or size')
    }
    const name = decodeURIComponent(url)
    const hasSize = size !== undefined && size !== null
    if (
      !/^[a-zA-Z0-9][a-zA-Z0-9._ +()-]*$/.test(name) ||
      (hasSize && (!Number.isSafeInteger(size) || size <= 0))
    ) {
      throw new Error('Invalid release asset name or size')
    }
    const local = name.replace(/^Zen[ .]AI-(.+-macos-.+\.dmg)$/, 'Zen-AI-$1')
    const file = path.join(directory, local)
    const stat = fs.lstatSync(file)
    if (!stat.isFile() || stat.size <= 0 || (hasSize && stat.size !== size)) {
      throw new Error('Size mismatch for ' + name)
    }
    if (!digests.has(local)) {
      const hash = createHash('sha512')
      for await (const chunk of fs.createReadStream(file)) hash.update(chunk)
      digests.set(local, hash.digest())
    }
    const actual = digests.get(local)
    if (actual.toString('base64') !== sha512) throw new Error('SHA-512 mismatch for ' + name)
    files.set(name, actual.toString('hex'))
  }
  for (const filename of fs.readdirSync(directory).filter((name) => /^latest.*\.yml$/.test(name))) {
    const data = YAML.parse(fs.readFileSync(path.join(directory, filename), 'utf8'))
    if (!Array.isArray(data?.files) || !data.files.length) throw new Error('Missing files in ' + filename)
    for (const file of data.files) await check(file.url, file.size, file.sha512)
    if (data.path != null || data.sha512 != null) {
      if (typeof data.path !== 'string') throw new Error('Unlisted update path in ' + filename)
      const target = data.files.find(
        (file) => typeof file?.url === 'string' && decodeURIComponent(file.url) === decodeURIComponent(data.path)
      )
      if (!target) throw new Error('Unlisted update path in ' + filename)
      await check(data.path, data.size ?? target.size, data.sha512)
    }
  }
  if (!files.size) throw new Error('Missing latest*.yml')
  return Array.from(files, ([name, hex]) => hex + '  ' + name).join('\n')
}

if (require.main === module) {
  verifyReleaseMetadata(process.argv[2])
    .then((checksums) => process.stdout.write(checksums + '\n'))
    .catch((err) => {
      process.stderr.write(err.message + '\n')
      process.exitCode = 1
    })
}
module.exports = { verifyReleaseMetadata }
