import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'

import { loggerService } from '@logger'
import { getDataPath, getResourcePath, toAsarUnpackedPath } from '@main/utils'
import { directoryExists } from '@main/utils/file'
import { deleteDirectoryRecursive } from '@main/utils/fileOperations'
import { findAllSkillDirectories, findSkillMdPath, parseSkillMetadata } from '@main/utils/markdownParser'
import { APP_TEMP_DIR_NAME } from '@shared/config/constant'
import packs from '@shared/config/skill-packs.lock.json'
import type {
  InstalledSkill,
  SkillFileNode,
  SkillInstallFromDirectoryOptions,
  SkillInstallFromZipOptions,
  SkillInstallOptions,
  SkillToggleOptions
} from '@types'
import { app } from 'electron'
import StreamZip from 'node-stream-zip'

import { assertSafeSkillArchiveEntry } from './skillArchive'
import { inspectSkillCompatibility } from './skillCompatibility'
import type { SkillDiscoveryService } from './SkillDiscoveryService'
import { SkillInstaller } from './SkillInstaller'
import { SkillRepository } from './SkillRepository'
import { downloadSkill, parseSkillSource, type SkillSource, validSegment } from './skillSource'
import { syncSkillsToWorkspace } from './skillWorkspaceSync'

class InvalidSkill extends Error {}
const logger = loggerService.withContext('SkillService')

// ZIP extraction limits
const MAX_EXTRACTED_SIZE = 100 * 1024 * 1024 // 100MB
const MAX_FILES_COUNT = 1000
const MAX_ARCHIVE_ENTRIES = 20_000
const MAX_FOLDER_NAME_LENGTH = 80
/**
 * Global skill management service.
 *
 * Skills are stored in {userData}/global-skills/{folderName}/ (inert storage).
 * When enabled, symlinks are created at both {userData}/.claude/skills and
 * {userData}/.agents/skills, pointing to global storage. Runtime workspaces
 * receive the same links on demand so both Claude Code and Codex can discover
 * the user's imported Skills.
 *
 * Metadata is tracked in the `skills` DB table.
 */
export class SkillService {
  private static instance: SkillService | null = null

  private readonly repository: SkillRepository
  private readonly installer: SkillInstaller

  private constructor() {
    this.repository = SkillRepository.getInstance()
    this.installer = new SkillInstaller()
    logger.info('SkillService initialized')
  }

  static getInstance(): SkillService {
    if (!SkillService.instance) {
      SkillService.instance = new SkillService()
    }
    return SkillService.instance
  }

  // ===========================================================================
  // Public API
  // ===========================================================================

  async list(): Promise<InstalledSkill[]> {
    return this.repository.list()
  }

  async inspect(skillId: string) {
    if (typeof skillId !== 'string' || !/^[\w.-]{1,128}$/.test(skillId)) throw new Error('Invalid Skill ID')
    const skill = await this.repository.getById(skillId)
    if (!skill) throw new Error('Skill not found')
    return inspectSkillCompatibility(
      skill,
      await this.repository.list(),
      getDataPath('Skills'),
      path.join(toAsarUnpackedPath(getResourcePath()), 'skills')
    )
  }

  async toggle(options: SkillToggleOptions): Promise<InstalledSkill | null> {
    const skill = await this.repository.getById(options.skillId)
    if (!skill) return null

    // Synchronize the runtime first. Do not claim that a Skill is enabled in
    // the database if the filesystem could not make it discoverable.
    if (options.isEnabled) {
      await this.linkSkill(skill.folderName)
    } else {
      await this.unlinkSkill(skill.folderName)
    }

    const result = await this.repository.toggleEnabled(options.skillId, options.isEnabled)
    await this.notifyNewAssistantSkillsChanged()
    return result
  }

  async readFile(skillId: string, filename: string): Promise<string | null> {
    const skill = await this.repository.getById(skillId)
    if (!skill) return null

    const skillRoot = this.getSkillStoragePath(skill.folderName)
    const filePath = path.resolve(skillRoot, filename)

    // Prevent path traversal
    if (!filePath.startsWith(skillRoot + path.sep) && filePath !== skillRoot) return null

    try {
      return await fs.promises.readFile(filePath, 'utf-8')
    } catch {
      return null
    }
  }

  async listFiles(skillId: string): Promise<SkillFileNode[]> {
    const skill = await this.repository.getById(skillId)
    if (!skill) return []

    const skillRoot = this.getSkillStoragePath(skill.folderName)
    try {
      return await this.buildFileTree(skillRoot, skillRoot)
    } catch {
      return []
    }
  }

  async uninstallByFolderName(folderName: string): Promise<void> {
    const skill = await this.repository.getByFolderName(folderName)
    if (!skill) {
      throw new Error(`Skill not found by folder name: ${folderName}`)
    }
    await this.uninstall(skill.id)
  }

  async uninstall(skillId: string): Promise<void> {
    const { withOpenCodeSkillMutation } = await import('../services/opencode/process')
    await withOpenCodeSkillMutation(() => this.uninstallSkill(skillId))
  }

  private async uninstallSkill(skillId: string): Promise<void> {
    const skill = await this.repository.getById(skillId)
    if (!skill) {
      throw new Error(`Skill not found: ${skillId}`)
    }

    // Remove symlink first
    await this.unlinkSkill(skill.folderName)

    // Remove from global storage
    const skillPath = this.getSkillStoragePath(skill.folderName)
    await this.installer.uninstall(skillPath)
    await this.repository.delete(skillId)
    await this.notifyNewAssistantSkillsChanged()
    logger.info('Skill uninstalled', { skillId, folderName: skill.folderName })
  }

  async install(
    options: SkillInstallOptions & { enableImmediately?: boolean; signal?: AbortSignal },
    sessionDiscovery?: SkillDiscoveryService
  ) {
    const source = parseSkillSource(options.installSource)
    const discovery =
      source.tier === 'curated'
        ? (sessionDiscovery ?? (await import('./SkillDiscoveryService')).skillDiscovery)
        : undefined
    const listing = source.kind === 'curated-archive' ? discovery?.curatedArchive(source.id) : undefined
    if (source.kind === 'curated-archive' && !listing) throw new Error('Unverified curated listing')
    if (options.enableImmediately !== true) {
      // Settings and legacy marketplace callers never gain the interactive Build capability.
      const { confirmSkillInstall } = await import('../services/opencode/fileApproval')
      if (discovery && !discovery.isCurated(source.id)) throw new Error('Unverified curated listing')
      if (
        !(await confirmSkillInstall(
          { ...source, url: listing?.url ?? source.url },
          undefined,
          options.signal ?? new AbortController().signal
        ))
      )
        throw new Error('Skill installation declined or timed out')
    }
    const data = await downloadSkill(source, options.signal, listing)
    const temp = await this.createTempDir('marketplace')
    try {
      const archive = path.join(temp, '.source.zip')
      const root = path.join(temp, source.kind === 'clawhub' ? source.slug : 'content')
      await fs.promises.mkdir(root)
      await fs.promises.writeFile(archive, data, { flag: 'wx' })
      // skills.sh identifies a basename, not a repository-relative path.
      const subpath = source.kind === 'skills.sh' || source.kind === 'clawhub' ? '' : source.dir
      const connectors = await this.extractZip(archive, root, subpath)
      const skippedSkills: string[] = []
      const dirs = await this.resolveMarketplace(root, source, skippedSkills)
      const { withOpenCodeSkillMutation } = await import('../services/opencode/process')
      const hot = options.enableImmediately === true
      return await withOpenCodeSkillMutation(
        async () => {
          const shared = { root, files: 0, bytes: 0 }
          const installed: InstalledSkill[] = []
          const skippedMcpConnectors = new Set<string>()
          try {
            for (const dir of dirs) {
              options.signal?.throwIfAborted()
              try {
                const skill = await this.installSkillDirSafely(
                  dir,
                  'marketplace',
                  listing?.url ?? source.url,
                  hot,
                  shared
                )
                installed.push(skill)
                for (const [location, names] of connectors) {
                  if (location === dir || dir.startsWith(location + path.sep) || location.startsWith(dir + path.sep))
                    for (const name of names) skippedMcpConnectors.add(name)
                }
              } catch (error) {
                if (!(error instanceof InvalidSkill) || dirs.length === 1) throw error
                skippedSkills.push(path.basename(dir) + ': ' + error.message)
              }
            }
            options.signal?.throwIfAborted()
          } catch (error) {
            if (hot) {
              for (const skill of installed.reverse()) {
                await this.unlinkSkill(skill.folderName)
                await this.installer.uninstall(this.getSkillStoragePath(skill.folderName))
                await this.repository.delete(skill.id)
              }
              await this.notifyNewAssistantSkillsChanged()
            }
            throw error
          }
          if (!installed.length)
            throw new Error('No valid skills to install. ' + skippedSkills.join(', ').slice(0, 512))
          return {
            ...installed[0],
            installedSkills: installed,
            skippedSkills,
            skippedMcpConnectors: [...skippedMcpConnectors]
          }
        },
        hot ? 'add-only' : 'exclusive'
      )
    } finally {
      await this.safeRemoveDirectory(temp)
    }
  }

  private async resolveMarketplace(root: string, source: SkillSource, skipped: string[]) {
    const children = await fs.promises.readdir(root, { withFileTypes: true })
    if (source.kind === 'clawhub') return [await this.locateSkillDir(root)]
    if (source.kind === 'curated-archive') {
      const target = path.join(root, source.slug)
      if (
        children.length !== 1 ||
        children[0].name !== source.slug ||
        !children[0].isDirectory() ||
        !(await findSkillMdPath(target))
      )
        throw new Error('Invalid curated ZIP root')
      const metadata = await parseSkillMetadata(target, source.slug, 'skills')
      if (metadata.name !== source.slug) throw new Error('Curated ZIP skill name does not match catalog')
      return [target]
    }
    if (children.length !== 1 || !children[0].isDirectory()) throw new Error('Invalid GitHub archive root')
    const repo = path.join(root, children[0].name)
    if (source.kind === 'skills.sh') {
      if (!source.dir && (await findSkillMdPath(repo))) return [repo]
      const all = await findAllSkillDirectories(repo, repo, 8)
      const matching = all.filter((c) => !source.dir || path.basename(c.folderPath) === source.dir)
      if (matching.length !== 1) throw new Error('Select an exact, unique skill name')
      return [matching[0].folderPath]
    }
    const target = path.join(repo, source.dir)
    const group = path.join(target, 'skills')
    const items = await fs.promises.readdir(group, { withFileTypes: true }).catch(() => [])
    if ((await findSkillMdPath(target)) && (!items.length || path.basename(path.dirname(target)) === 'skills'))
      return [target]
    const dirs: string[] = []
    for (const item of items) {
      const dir = path.join(group, item.name)
      if (!item.isDirectory() || !validSegment(item.name) || !(await findSkillMdPath(dir))) {
        skipped.push(item.name + ': invalid or missing SKILL.md')
        continue
      }
      dirs.push(dir)
    }
    if (!dirs.length) throw new Error('No skills at the requested path')
    return dirs
  }

  async installFromZip(options: SkillInstallFromZipOptions): Promise<InstalledSkill> {
    const { zipFilePath } = options
    logger.info('Installing skill from ZIP', { zipFilePath })

    await this.validateZipFile(zipFilePath)
    const tempDir = await this.createTempDir('zip-install')

    try {
      await this.extractZip(zipFilePath, tempDir)
      const skillDir = await this.locateSkillDir(tempDir)
      return await this.installSkillDir(skillDir, 'zip', null)
    } finally {
      await this.safeRemoveDirectory(tempDir)
    }
  }

  async installFromDirectory(options: SkillInstallFromDirectoryOptions): Promise<InstalledSkill> {
    const { directoryPath } = options
    logger.info('Installing skill from directory', { directoryPath })

    if (!(await directoryExists(directoryPath))) {
      throw new Error(`Directory not found: ${directoryPath}`)
    }

    return this.installSkillDir(directoryPath, 'local', null)
  }

  /** List local skills from both runtime conventions in an agent workdir. */
  async listLocal(workdir: string): Promise<Array<{ name: string; description?: string; filename: string }>> {
    const results: Array<{ name: string; description?: string; filename: string }> = []
    const seen = new Set<string>()

    for (const runtimeRoot of ['.claude', '.agents']) {
      const skillsDir = path.join(workdir, runtimeRoot, 'skills')
      try {
        const entries = await fs.promises.readdir(skillsDir, { withFileTypes: true })
        for (const entry of entries) {
          if ((!entry.isDirectory() && !entry.isSymbolicLink()) || seen.has(entry.name)) continue
          try {
            const skillPath = path.join(skillsDir, entry.name)
            const metadata = await parseSkillMetadata(skillPath, entry.name, 'skills')
            results.push({ name: metadata.name, description: metadata.description, filename: entry.name })
            seen.add(entry.name)
          } catch {
            // No SKILL.md or parse error, skip
          }
        }
      } catch {
        // This runtime's .skills directory does not exist.
      }
    }

    return results
  }

  // ===========================================================================
  // Symlink management
  // ===========================================================================

  /**
   * Create runtime links for a global Skill in both supported runtime roots.
   */
  async linkSkill(folderName: string): Promise<void> {
    const target = this.getSkillStoragePath(folderName)
    const linkPaths = this.getSkillLinkPaths(folderName)
    const createdPaths: string[] = []

    try {
      for (const linkPath of linkPaths) {
        await fs.promises.mkdir(path.dirname(linkPath), { recursive: true })
        await this.prepareLinkPath(linkPath)
        await fs.promises.symlink(target, linkPath, 'junction')
        createdPaths.push(linkPath)
      }
      logger.info('Skill linked for all runtimes', { folderName, target, linkPaths })
    } catch (error) {
      await Promise.all(createdPaths.map((linkPath) => fs.promises.rm(linkPath, { recursive: true, force: true })))
      logger.error('Failed to link skill', {
        folderName,
        linkPaths,
        error: error instanceof Error ? error.message : String(error)
      })
      throw error
    }
  }

  /**
   * Remove runtime links without deleting a real workspace Skill directory.
   */
  async unlinkSkill(folderName: string): Promise<void> {
    for (const linkPath of this.getSkillLinkPaths(folderName)) {
      try {
        const stat = await fs.promises.lstat(linkPath)
        if (stat.isSymbolicLink()) {
          await fs.promises.rm(linkPath, { recursive: true, force: true })
          logger.info('Skill unlinked', { folderName, linkPath })
        } else if (stat.isDirectory()) {
          logger.warn('Skipped removing a real Skill directory', { folderName, linkPath })
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw error
        }
      }
    }
  }

  /**
   * Make enabled global Skills available in a concrete agent workspace. The
   * built-in provisioner owns real directories; imported Skills are mounted
   * as links and never overwrite those directories.
   */
  async syncToWorkspace(workspacePath: string): Promise<void> {
    await syncSkillsToWorkspace(workspacePath)
  }

  // ===========================================================================
  // Core install logic
  // ===========================================================================

  /**
   * Install a skill from a directory containing SKILL.md into global-skills storage.
   * Built-in skills are auto-linked; other sources default to disabled.
   */
  private async installSkillDir(skillDir: string, source: string, sourceUrl: string | null): Promise<InstalledSkill> {
    const { withOpenCodeSkillMutation } = await import('../services/opencode/process')
    return withOpenCodeSkillMutation(() => this.installSkillDirSafely(skillDir, source, sourceUrl))
  }

  private async installSkillDirSafely(
    skillDir: string,
    source: string,
    sourceUrl: string | null,
    hot = false,
    shared?: { root: string; files: number; bytes: number }
  ): Promise<InstalledSkill> {
    const md = await findSkillMdPath(skillDir)
    if (!md || (await fs.promises.stat(md)).size > 1024 * 1024) throw new InvalidSkill('Invalid or oversized SKILL.md')
    const text = await fs.promises.readFile(md, 'utf8')
    if (
      !text.trim() ||
      text.includes('\0') ||
      (/^\uFEFF?---[^\r\n]/.test(text) && !/^\uFEFF?---[ \t]*(?:yaml|yml)?[ \t]*\r?\n/i.test(text))
    )
      throw new InvalidSkill('Only YAML skill metadata is allowed')
    const metadata = await parseSkillMetadata(skillDir, path.basename(skillDir), 'skills').catch(() => {
      throw new InvalidSkill('Invalid skill metadata')
    })
    const folderName = this.sanitizeFolderName(metadata.filename)

    // Check for existing skill with same folder name
    const existing = await this.repository.getByFolderName(folderName)
    const canonical = (s: string) => s.toLowerCase().replace(/^zen-/, '')
    const names = [canonical(folderName), canonical(metadata.name)]
    if (names.some((name) => ['opencode', 'customize-opencode', 'desktop-control'].includes(name)))
      throw new InvalidSkill('Reserved skill name')
    if (
      source !== 'builtin' &&
      (existing?.source === 'builtin' ||
        packs.some((pack) => names.includes(canonical(pack.name))) ||
        (await this.repository.list()).some(
          (skill) =>
            skill.source === 'builtin' &&
            (names.includes(canonical(skill.name)) || names.includes(canonical(skill.folderName)))
        ))
    ) {
      throw new InvalidSkill('Cannot replace a built-in skill')
    }
    if (!validSegment(folderName)) throw new InvalidSkill('Invalid folder name')

    const destPath = this.getSkillStoragePath(folderName)

    if (hot) {
      if (existing) throw new InvalidSkill('Already installed')
      for (const location of [destPath, ...this.getSkillLinkPaths(folderName)]) {
        const occupied = await fs.promises.lstat(location).catch((error) => {
          if (error.code !== 'ENOENT') throw error
          return null
        })
        if (occupied) throw new InvalidSkill('Occupied skill directory')
      }
    }
    await fs.promises.mkdir(path.dirname(destPath), { recursive: true })
    const plugin = path.dirname(path.dirname(skillDir))
    if (
      shared &&
      (plugin === shared.root || plugin.startsWith(shared.root + path.sep)) &&
      path.basename(path.dirname(skillDir)) === 'skills'
    ) {
      // Bound duplication across all installed siblings, independently of extraction.
      for (const name of ['templates', 'assets', 'references']) {
        const folder = path.join(plugin, name)
        if ((await fs.promises.stat(folder).catch(() => null))?.isDirectory()) {
          await fs.promises.mkdir(path.join(skillDir, 'plugin'), { recursive: true })
          if (!fs.existsSync(path.join(skillDir, 'plugin', name)))
            await fs.promises.cp(folder, path.join(skillDir, 'plugin', name), {
              recursive: true,
              force: false,
              errorOnExist: true,
              filter: async (src) => {
                const stat = await fs.promises.lstat(src)
                if (stat.isDirectory()) return true
                if (
                  !stat.isFile() ||
                  ++shared.files > MAX_FILES_COUNT ||
                  (shared.bytes += stat.size) > MAX_EXTRACTED_SIZE
                )
                  throw new Error('Invalid or oversized shared skill assets')
                return true
              }
            })
        }
      }
    }
    const contentHash = await this.installer.computeContentHash(skillDir)
    try {
      await this.installer.install(skillDir, destPath)

      const isBuiltin = source === 'builtin'
      const shouldEnable = hot || isBuiltin || existing?.isEnabled === true

      // Keep an already-enabled Skill enabled when the user imports an updated
      // copy. New third-party Skills remain disabled until explicitly reviewed.
      if (shouldEnable) await this.linkSkill(folderName)
      else await this.unlinkSkill(folderName)

      if (existing) {
        await this.repository.delete(existing.id)
      }

      const id = randomUUID()
      const now = Date.now()
      const tags = metadata.tags ? JSON.stringify(metadata.tags) : null

      const skill = await this.repository.insert({
        id,
        name: metadata.name,
        description: metadata.description ?? null,
        folder_name: folderName,
        source,
        source_url: sourceUrl,
        namespace: null,
        author: metadata.author ?? null,
        tags,
        content_hash: contentHash,
        is_enabled: shouldEnable,
        created_at: now,
        updated_at: now
      })

      logger.info('Skill installed', { id, name: metadata.name, folderName, source })
      await this.notifyNewAssistantSkillsChanged()
      return skill
    } catch (error) {
      if (hot) {
        await this.unlinkSkill(folderName)
        await this.safeRemoveDirectory(destPath)
      }
      throw error
    }
  }

  private async notifyNewAssistantSkillsChanged() {
    try {
      const { invalidateOpenCodeSkillInventory } = await import('../services/opencode/process')
      invalidateOpenCodeSkillInventory()
    } catch {
      logger.warn('Unable to invalidate new-assistant Skill inventory; restart the assistant to refresh it')
    }
  }

  // ===========================================================================
  // ZIP operations
  // ===========================================================================

  private async validateZipFile(zipFilePath: string): Promise<void> {
    const stats = await fs.promises.stat(zipFilePath)
    if (!stats.isFile()) {
      throw new Error(`Not a file: ${zipFilePath}`)
    }
    if (!zipFilePath.toLowerCase().endsWith('.zip')) {
      throw new Error(`Not a ZIP file: ${zipFilePath}`)
    }
  }

  private async extractZip(zipFilePath: string, destDir: string, subpath = '') {
    const zip = new StreamZip.async({ file: zipFilePath })
    const connectors = new Map<string, string[]>()
    try {
      const count = await zip.entriesCount
      if (count > (subpath ? MAX_ARCHIVE_ENTRIES : MAX_FILES_COUNT))
        throw new Error('Too many or duplicate ZIP entries')
      const entries = Object.values(await zip.entries())
      if (count !== entries.length) throw new Error('Too many or duplicate ZIP entries')
      let size = 0
      const seen = new Set<string>()
      for (const entry of entries) {
        assertSafeSkillArchiveEntry(entry.name)
        const type = (entry.attr >>> 16) & 0xf000
        if (type !== 0 && type !== (entry.isDirectory ? 0x4000 : 0x8000))
          throw new Error('ZIP links or special files are not allowed')
        if ((size += entry.size) > MAX_EXTRACTED_SIZE) throw new Error('ZIP too large')
        const key = entry.name.replaceAll('\\', '/').normalize('NFC').toLowerCase()
        if (seen.has(key)) throw new Error('Duplicate ZIP entry')
        seen.add(key)
      }
      // Validate the entire archive before writing anything. Only the requested subtree
      // consumes the installation file count and gets streamed to disk.
      const rootName = entries[0]?.name.split(/[\\/]/)[0]
      const prefix = rootName + '/' + subpath + '/'
      const files = entries.filter((entry) => {
        const name = entry.name.replaceAll('\\', '/')
        if (subpath && !name.startsWith(rootName + '/')) throw new Error('Invalid GitHub archive root')
        return !entry.isDirectory && (!subpath || name.startsWith(prefix))
      })
      if (files.length > MAX_FILES_COUNT) throw new Error('Too many or duplicate ZIP entries')
      let emitted = 0
      for (const entry of files) {
        const target = path.join(destDir, entry.name.replaceAll('\\', '/'))
        const dir = path.dirname(target)
        await fs.promises.mkdir(dir, { recursive: true })
        const stream = await zip.stream(entry)
        let bytes = 0
        await pipeline(
          stream,
          new Transform({
            transform(chunk, _encoding, done) {
              bytes += chunk.length
              emitted += chunk.length
              if (bytes > entry.size || emitted > MAX_EXTRACTED_SIZE) return done(new Error('ZIP size mismatch'))
              done(null, chunk)
            },
            flush(done) {
              done(bytes !== entry.size ? new Error('Incomplete ZIP entry') : undefined)
            }
          }),
          fs.createWriteStream(target, { flags: 'wx' })
        )
        if (path.basename(target).toLowerCase() === '.mcp.json') {
          let names: string[] = []
          try {
            if (bytes <= 256 * 1024) {
              const data = JSON.parse(await fs.promises.readFile(target, 'utf8'))
              names = Object.keys(data.mcpServers ?? data)
                .filter(validSegment)
                .slice(0, 100)
            }
          } catch {
            /* Never load or execute malformed connector definitions. */
          }
          connectors.set(dir, names.length ? names : ['.mcp.json'])
          await fs.promises.unlink(target)
        }
      }
      return connectors
    } finally {
      await zip.close()
    }
  }

  // ===========================================================================
  // Directory resolution
  // ===========================================================================

  private async locateSkillDir(extractedDir: string): Promise<string> {
    return this.resolveSkillDirectory(extractedDir, null, null)
  }

  private async resolveSkillDirectory(
    repoDir: string,
    skillName: string | null,
    directoryPath: string | null
  ): Promise<string> {
    // 1. Check explicit directory path
    if (directoryPath) {
      const resolved = path.resolve(repoDir, directoryPath)
      const skillMdPath = await findSkillMdPath(resolved)
      if (skillMdPath) return resolved

      // directoryPath didn't resolve — fall through to search.
      // This handles cases where the identifier is a skill name rather than a repo path
      // (e.g. "react-best-practices" vs "skills/react-best-practices").
      logger.debug('SKILL.md not found at directoryPath, falling through to search', { directoryPath })
    }

    // 2. Search for skill directories (only when no explicit path given)
    const candidates = await findAllSkillDirectories(repoDir, repoDir, 8)

    if (skillName) {
      const matched = candidates.find((c) => path.basename(c.folderPath) === skillName)
      if (matched) return matched.folderPath
    }

    if (candidates.length === 1) {
      return candidates[0].folderPath
    }

    if (candidates.length > 1 && skillName) {
      // Bidirectional fuzzy match: registry name may contain or be contained by folder name
      // e.g. skillName="vercel-react-best-practices" vs folder="react-best-practices"
      const lowerName = skillName.toLowerCase()
      const fuzzy = candidates.find((c) => {
        const base = path.basename(c.folderPath).toLowerCase()
        return base.includes(lowerName) || lowerName.includes(base)
      })
      if (fuzzy) return fuzzy.folderPath
    }

    if (candidates.length > 0) {
      logger.warn('resolveSkillDirectory: fallback to first candidate', {
        directoryPath,
        skillName,
        candidateCount: candidates.length,
        selected: candidates[0].folderPath
      })
      return candidates[0].folderPath
    }

    // 3. Check if the directory itself has SKILL.md
    const rootSkill = await findSkillMdPath(repoDir)
    if (rootSkill) return repoDir

    throw new Error(`No skill directory found in ${repoDir}`)
  }

  // ===========================================================================
  // Path helpers
  // ===========================================================================

  /** Full path to a skill in global storage */
  private getSkillStoragePath(folderName: string): string {
    return path.join(getDataPath('Skills'), folderName)
  }

  private getSkillLinkPaths(folderName: string): string[] {
    return ['.claude', '.agents'].map((runtimeRoot) =>
      path.join(app.getPath('userData'), runtimeRoot, 'skills', folderName)
    )
  }

  private async prepareLinkPath(linkPath: string): Promise<void> {
    try {
      const stat = await fs.promises.lstat(linkPath)
      if (stat.isSymbolicLink()) {
        await fs.promises.rm(linkPath, { recursive: true, force: true })
        return
      }

      throw new Error(`Skill link path is occupied by a real directory: ${linkPath}`)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
  }

  private sanitizeFolderName(folderName: string): string {
    let sanitized = folderName.replace(/[/\\]/g, '_')
    sanitized = sanitized.replace(new RegExp(String.fromCharCode(0), 'g'), '')
    sanitized = sanitized.replace(/[^a-zA-Z0-9_-]/g, '_')

    if (sanitized.length > MAX_FOLDER_NAME_LENGTH) {
      sanitized = sanitized.slice(0, MAX_FOLDER_NAME_LENGTH)
    }

    return sanitized
  }

  private async createTempDir(prefix: string): Promise<string> {
    const tempDir = path.join(app.getPath('temp'), APP_TEMP_DIR_NAME, 'skill-install', `${prefix}-${randomUUID()}`)
    await fs.promises.mkdir(tempDir, { recursive: true })
    return tempDir
  }

  private async safeRemoveDirectory(dirPath: string): Promise<void> {
    try {
      await deleteDirectoryRecursive(dirPath)
    } catch (error) {
      logger.warn('Failed to clean up temp directory', {
        dirPath,
        error: error instanceof Error ? error.message : String(error)
      })
    }
  }

  private async buildFileTree(dir: string, root: string): Promise<SkillFileNode[]> {
    const entries = await fs.promises.readdir(dir, { withFileTypes: true })
    const nodes: SkillFileNode[] = []

    // Sort: directories first, then files, alphabetically
    const sorted = entries
      .filter((e) => !e.name.startsWith('.') && e.name !== 'node_modules')
      .sort((a, b) => {
        if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1
        return a.name.localeCompare(b.name)
      })

    for (const entry of sorted) {
      const fullPath = path.join(dir, entry.name)
      const relativePath = path.relative(root, fullPath)

      if (entry.isDirectory()) {
        const children = await this.buildFileTree(fullPath, root)
        nodes.push({ name: entry.name, path: relativePath, type: 'directory', children })
      } else {
        nodes.push({ name: entry.name, path: relativePath, type: 'file' })
      }
    }

    return nodes
  }
}

export const skillService = SkillService.getInstance()
