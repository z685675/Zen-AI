const fs = require('node:fs')
const { createRequire } = require('node:module')
const path = require('node:path')

const archives = process.argv.slice(2)
const packages = ['archiver', '@anthropic-ai/claude-agent-sdk', '@e965/xlsx']
// The XLS reader resolves the module path in main and requires it in a worker.
const workerPackages = new Set(['@e965/xlsx'])

if (archives.length === 0) {
  console.error('Usage: check-packaged-runtime-dependencies.js <app.asar> [...]')
  process.exit(1)
}

let failed = false

for (const archive of archives) {
  const archivePath = path.resolve(archive)

  if (!fs.existsSync(archivePath)) {
    console.error(`[runtime-deps] Packaged archive does not exist: ${archivePath}`)
    failed = true
    continue
  }

  const requireFromArchive = createRequire(path.join(archivePath, 'out', 'main', 'index.js'))
  const mainBundle = fs.readFileSync(path.join(archivePath, 'out', 'main', 'index.js'), 'utf8')

  for (const experiment of ['lab', 'lab-base']) {
    if (fs.existsSync(path.join(archivePath, 'out', experiment))) {
      console.error(`[runtime-deps] Unexpected experiment bundle out/${experiment} in ${archivePath}`)
      failed = true
    }
  }

  for (const packageName of packages) {
    const packageParts = packageName.split('/')
    const candidates = [
      path.join(archivePath, 'node_modules', ...packageParts, 'package.json'),
      path.join(`${archivePath}.unpacked`, 'node_modules', ...packageParts, 'package.json')
    ]

    const packageIsIncluded = candidates.some((candidate) => fs.existsSync(candidate))
    const unresolvedRequire = new RegExp(`require\\((['"])${packageName}\\1\\)`).test(mainBundle)

    if (!packageIsIncluded && (unresolvedRequire || workerPackages.has(packageName))) {
      console.error(`[runtime-deps] ${packageName} is required at runtime but missing from ${archivePath}`)
      failed = true
      continue
    }

    if (packageIsIncluded) {
      try {
        requireFromArchive(packageName)
      } catch (error) {
        console.error(`[runtime-deps] Cannot load ${packageName} from ${archivePath}: ${error.message}`)
        failed = true
      }
    }
  }
}

if (failed) process.exit(1)

console.log(`[runtime-deps] Verified ${packages.join(', ')} in ${archives.length} packaged archive(s).`)
