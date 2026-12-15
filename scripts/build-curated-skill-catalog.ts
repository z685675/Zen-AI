import { createHash } from 'node:crypto'
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import AdmZip from 'adm-zip'
import * as z from 'zod'

import packs from '../packages/shared/config/skill-packs.lock.json'
import { curatedCatalogSchema } from '../src/main/services/agents/skills/skillCatalogSchema'
import { readSkillFrontmatter } from '../src/main/services/agents/skills/skillFrontmatter'
import { DEFAULT_CURATED_CATALOG_URL, validSegment } from '../src/main/services/agents/skills/skillSource'

const root = fileURLToPath(new URL('../', import.meta.url))
const manifest = z
  .object({
    name: z
      .string()
      .max(64)
      .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
    description: z.string().trim().min(1).max(500),
    tags: z.array(z.string().trim().min(1).max(64)).min(1).max(16)
  })
  .strict()

const ALLOWED_CURATED_EXTENSIONS = new Set(['.md', '.py', '.json', '.txt'])

export async function buildCuratedSkillCatalog(directory = path.join(root, 'resources/curated-skills')) {
  const entries = (await readdir(directory)).sort()
  const artifacts: Array<{
    listing: z.infer<typeof manifest> & { install_source: string; archive_url: string; sha256: string }
    bytes: Buffer
  }> = []
  for (const name of entries) {
    if (packs.some((pack) => pack.name === name)) throw new Error('Duplicate built-in skill ' + name)
    const folder = path.join(directory, name)
    const { data, content } = readSkillFrontmatter(await readFile(path.join(folder, 'SKILL.md'), 'utf8'))
    const metadata = manifest.parse(data)
    if (metadata.name !== name || !content.trim()) throw new Error('Invalid skill content ' + name)
    const zip = new AdmZip()
    let totalBytes = 0
    const add = async (relative = '') => {
      const children = await readdir(path.join(folder, relative), { withFileTypes: true })
      for (const child of children.sort((left, right) =>
        left.name < right.name ? -1 : left.name > right.name ? 1 : 0
      )) {
        if (child.name === '__pycache__' || child.name === '.DS_Store') continue
        if (!validSegment(child.name)) throw new Error('Unsafe curated skill path ' + child.name)
        const target = relative ? relative + '/' + child.name : child.name
        if (child.isDirectory()) {
          await add(target)
        } else {
          const ext = path.extname(target).toLowerCase()
          if (!child.isFile() || !ALLOWED_CURATED_EXTENSIONS.has(ext))
            throw new Error('Unsupported curated skill file type: ' + target)
          // Normalize source line endings so CRLF and LF checkouts produce identical archives.
          const bytes = Buffer.from((await readFile(path.join(folder, target), 'utf8')).replaceAll('\r\n', '\n'))
          totalBytes += bytes.length
          if (totalBytes > 64 * 1024 * 1024 || zip.getEntries().length >= 1000)
            throw new Error('Curated skill archive is too large')
          const filename = name + '/' + target
          zip.addFile(filename, bytes)
          const entry = zip.getEntry(filename)
          if (!entry) throw new Error('Could not add ' + filename)
          entry.header.time = new Date(2000, 0, 1)
        }
      }
    }
    await add()
    const bytes = zip.toBuffer()
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    const archive_url = 'skills/' + name + '-' + sha256 + '.zip'
    const listing = {
      ...metadata,
      install_source: 'curated-archive:' + name + '@sha256:' + sha256,
      archive_url,
      sha256
    }
    artifacts.push({ listing, bytes })
  }
  if (artifacts.length < 5) throw new Error('Expected at least five curated skill bundles')
  const catalog = { version: 1, skills: artifacts.map(({ listing }) => listing) }
  curatedCatalogSchema(new URL(DEFAULT_CURATED_CATALOG_URL)).parse(catalog)
  return { catalog, artifacts }
}

async function main() {
  const flags = process.argv.slice(2)
  if (flags.some((flag) => flag !== '--check'))
    throw new Error('Usage: tsx scripts/build-curated-skill-catalog.ts [--check]')
  const { artifacts, catalog } = await buildCuratedSkillCatalog()
  if (!flags.includes('--check')) {
    const destination = path.join(root, 'out/curated-skills')
    await mkdir(path.join(destination, 'skills'), { recursive: true })
    for (const { listing, bytes } of artifacts) await writeFile(path.join(destination, listing.archive_url), bytes)
    await writeFile(path.join(destination, 'skill-catalog.json'), JSON.stringify(catalog, null, 2) + '\n')
  }
  for (const { listing, bytes } of artifacts)
    process.stdout.write([listing.name, listing.tags.join(','), bytes.length, listing.sha256].join('\t') + '\n')
  process.stdout.write('Validated ' + artifacts.length + ' curated skill bundles.\n')
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  void main().catch((error: unknown) => {
    process.stderr.write(String(error) + '\n')
    process.exitCode = 1
  })
}
