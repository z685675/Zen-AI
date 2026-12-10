const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const AdmZip = require('adm-zip')
const { VERSION, TARGETS, sha256, cuaDriverCacheDirectory, verifyCuaDriverFiles } = require('./cua-driver-packaging')

function download(platform, arch) {
  const target = TARGETS[`${platform}-${arch}`]
  if (!target)
    throw new Error(`Unsupported Cua Driver target ${platform}/${arch}. Use win32 x64, darwin arm64, or darwin x64.`)
  const destination = cuaDriverCacheDirectory(target)
  if (fs.existsSync(destination)) {
    verifyCuaDriverFiles(destination, target)
    return destination
  }

  fs.mkdirSync(path.dirname(destination), { recursive: true })
  const temporary = fs.mkdtempSync(path.join(path.dirname(destination), '.download-'))
  try {
    const archive = path.join(temporary, target.archive)
    const url = `https://github.com/trycua/cua/releases/download/cua-driver-rs-v${VERSION}/${target.archive}`
    execFileSync(
      'curl',
      [
        '--fail',
        '--silent',
        '--show-error',
        '--location',
        '--retry',
        '3',
        '--max-time',
        '180',
        '--output',
        archive,
        url
      ],
      {
        stdio: 'inherit'
      }
    )
    if (sha256(fs.readFileSync(archive)) !== target.sha256)
      throw new Error(`Cua Driver archive SHA256 mismatch: ${target.archive}`)
    const extracted = path.join(temporary, 'runtime')
    fs.mkdirSync(extracted)
    const names = Object.keys(target.files)
    if (platform === 'win32') {
      const zip = new AdmZip(archive)
      for (const name of names) {
        const bytes = zip.readFile(name)
        if (!bytes) throw new Error(`Cua Driver archive is missing ${name}`)
        fs.writeFileSync(path.join(extracted, name), bytes)
      }
    } else {
      execFileSync('tar', ['-xzf', archive, '-C', extracted, ...names], { stdio: 'inherit' })
      for (const name of names) fs.chmodSync(path.join(extracted, name), 0o755)
    }
    verifyCuaDriverFiles(extracted, target)
    try {
      fs.renameSync(extracted, destination)
    } catch (error) {
      // A concurrent download may have installed the same verified target.
      if (!fs.existsSync(destination)) throw error
      verifyCuaDriverFiles(destination, target)
    }
    return destination
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true })
  }
}

try {
  const [platform = process.platform, arch = process.arch] = process.argv.slice(2)
  const output = download(platform, arch)
  console.log(`[cua-driver] Verified v${VERSION} ${platform}/${arch} in ${output}`)
} catch (error) {
  console.error(`[cua-driver] ${error.message}`)
  process.exitCode = 1
}
