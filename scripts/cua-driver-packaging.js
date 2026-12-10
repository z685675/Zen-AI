const { createHash } = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { Arch } = require('electron-builder')
const { verifyNativeAgentBinary } = require('./agent-runtime-packaging')

const VERSION = '0.73.0'
const ROOT = path.join(__dirname, '..')
const LICENSE_NAME = 'cua-driver-LICENSE.txt'
const LICENSE_SHA256 = 'c0779290c1d4783169aa3dbfb55feb505e563ef8a004bbf55298ceffcfbda8d9'
const mac = {
  cacheKey: 'darwin-universal',
  archive: `cua-driver-rs-${VERSION}-darwin-universal-binary.tar.gz`,
  sha256: '0997559cdde4679cfa2df7cca1f2aff5f4c8927e25d488d9447a027cc7232a81',
  files: { 'cua-driver': '5d26189a8326cef4ac4fc4b42638997273a02cd43893833a97c27e83bcfe9ce7' }
}
const TARGETS = {
  'darwin-arm64': mac,
  'darwin-x64': mac,
  'win32-x64': {
    cacheKey: 'win32-x64',
    archive: `cua-driver-rs-${VERSION}-windows-x86_64-binary.zip`,
    sha256: '39302a75c925a7ac842d9b9941f23415d50b8a3151d6d8f69997300902d41b37',
    files: {
      'cua-driver.exe': '3319d19e0f4b0278cd739850cd45c2992e59114c4b52cb792113921737a061ac',
      'cua-driver-uia.exe': '14baa2bf5e4ceedf4ad7134f9993001d313857c531f1517d2f8b567e942595d3'
    }
  }
}

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')

function cuaDriverCacheDirectory(target, root = ROOT) {
  return path.join(root, 'local', 'cua-driver', VERSION, target.cacheKey)
}

function verifyMacDriver(binaryPath) {
  const fd = fs.openSync(binaryPath, 'r')
  try {
    const header = Buffer.alloc(48)
    const length = fs.fstatSync(fd).size
    if (
      fs.readSync(fd, header, 0, header.length, 0) !== header.length ||
      header.readUInt32BE(0) !== 0xcafebabe ||
      header.readUInt32BE(4) !== 2
    ) {
      throw new Error(`Cua Driver must be a two-slice Mach-O executable: ${binaryPath}`)
    }
    const expected = new Set([0x01000007, 0x0100000c])
    for (const index of [8, 28]) {
      const cpu = header.readUInt32BE(index)
      const offset = header.readUInt32BE(index + 8)
      const bytes = header.readUInt32BE(index + 12)
      const slice = Buffer.alloc(8)
      if (
        !expected.delete(cpu) ||
        offset < header.length ||
        bytes < 32 ||
        offset + bytes > length ||
        fs.readSync(fd, slice, 0, slice.length, offset) !== slice.length ||
        slice.readUInt32LE(0) !== 0xfeedfacf ||
        slice.readUInt32LE(4) !== cpu
      ) {
        throw new Error(`Cua Driver has an invalid x64/arm64 Mach-O slice: ${binaryPath}`)
      }
    }
    if (process.platform !== 'win32' && (fs.fstatSync(fd).mode & 0o111) === 0)
      throw new Error(`Cua Driver has no execute permission: ${binaryPath}`)
  } finally {
    fs.closeSync(fd)
  }
}

function verifyCuaDriverFiles(directory, target, verifyDigest = true) {
  const entries = fs.readdirSync(directory).sort()
  const names = Object.keys(target.files).sort()
  if (entries.join('\0') !== names.join('\0')) throw new Error(`Unexpected Cua Driver files in ${directory}`)
  for (const name of names) {
    const file = path.join(directory, name)
    if (!fs.lstatSync(file).isFile()) throw new Error(`Cua Driver file is not a regular file: ${file}`)
    if (verifyDigest && sha256(fs.readFileSync(file)) !== target.files[name])
      throw new Error(`Cua Driver SHA256 mismatch: ${file}`)
    if (target === mac) verifyMacDriver(file)
    else verifyNativeAgentBinary(file, 'windows', 'x64')
  }
}

function readLicense(file) {
  const bytes = fs.readFileSync(file, 'utf8').replaceAll('\r\n', '\n')
  if (sha256(bytes) !== LICENSE_SHA256) throw new Error(`Cua Driver license SHA256 mismatch: ${file}`)
  return bytes
}

function copyCuaDriverRuntime(context, root = ROOT) {
  const { platform } = context.packager
  const arch = Arch[context.arch]
  const os = { mac: 'darwin', windows: 'win32' }[platform.name]
  const target = TARGETS[`${os}-${arch}`]
  if (!target) return
  const source = cuaDriverCacheDirectory(target, root)
  if (!fs.existsSync(source)) {
    const message = `[cua-driver] v${VERSION} cache missing. Run node scripts/download-cua-driver-binaries.js ${os} ${arch} before packaging.`
    if (process.env.ZEN_REQUIRE_CUA_DRIVER === '1') throw new Error(message)
    console.warn(`${message} Skipping Cua Driver for this offline build.`)
    return
  }
  verifyCuaDriverFiles(source, target)
  const license = readLicense(path.join(root, 'resources', 'licenses', LICENSE_NAME))
  const resources = context.packager.getResourcesDir(context.appOutDir)
  const destination = path.join(resources, 'cua-driver')
  fs.mkdirSync(destination, { recursive: true })
  for (const name of Object.keys(target.files)) {
    const file = path.join(destination, name)
    fs.copyFileSync(path.join(source, name), file)
    if (target === mac) fs.chmodSync(file, 0o755)
  }
  verifyCuaDriverFiles(destination, target)
  const licenses = path.join(resources, 'licenses')
  fs.mkdirSync(licenses, { recursive: true })
  fs.writeFileSync(path.join(licenses, LICENSE_NAME), license)
  return destination
}

function verifyPackagedCuaDriver(resources, platform, arch) {
  const target = TARGETS[`${{ mac: 'darwin', windows: 'win32' }[platform]}-${arch}`]
  const directory = path.join(resources, 'cua-driver')
  if (target && fs.existsSync(directory)) {
    // The staged upstream digest is checked before electron-builder signs the app.
    verifyCuaDriverFiles(directory, target, false)
    readLicense(path.join(resources, 'licenses', LICENSE_NAME))
    console.log(`[agent-runtimes] Verified Cua Driver ${VERSION} for ${platform}/${arch}.`)
  } else if (target && process.env.ZEN_REQUIRE_CUA_DRIVER === '1') {
    throw new Error(`Missing Cua Driver runtime for ${platform}/${arch}: ${directory}`)
  } else if (!target && fs.existsSync(directory)) {
    throw new Error(`Unexpected Cua Driver runtime for ${platform}/${arch}: ${directory}`)
  }
}

module.exports = {
  VERSION,
  TARGETS,
  sha256,
  cuaDriverCacheDirectory,
  verifyCuaDriverFiles,
  copyCuaDriverRuntime,
  verifyPackagedCuaDriver
}
