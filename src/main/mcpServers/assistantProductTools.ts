import path from 'node:path'

import type { PackageApproval } from '@main/services/python/ManagedPythonPackages'
import type { Tool } from '@modelcontextprotocol/sdk/types.js'
import { app } from 'electron'

import type { AssistantDelivery } from './assistantDelivery'
import { type AssistantFileWriteObserver, backupAssistantFile, prepareAssistantFileCopy } from './assistantFileSafety'
import { LITERATURE_TOOLS, readPaper, searchLiterature } from './assistantLiterature'
import type { AssistantStudio } from './assistantMediaTools'
import { READ_WEBPAGE_TOOL, readAssistantWebpage } from './assistantReadWebpage'
import { searchAssistantWeb } from './assistantWebSearch'

export type AssistantProductOptions = {
  workspace: string
  approvePackages?: PackageApproval
  imageStudio?: AssistantStudio
  temporaryDirectory?: string
  signal?: AbortSignal
  readOnly?: boolean
  vision?: boolean
  allowedTools?: readonly string[]
  onStage?: (name: string, input?: unknown) => void
  onTool?: (name: string, durationMs: number, failed: boolean) => void
  onFileWrite?: AssistantFileWriteObserver
  onDelivery?: (delivery: AssistantDelivery) => void
  onFileBackup?: (file: string, backup: string) => Promise<void>
  onFilesPresented?: (files: string[]) => Promise<void>
  readNativeSkills: (signal?: AbortSignal) => Promise<Array<{ name: string; description?: string; location?: string }>>
  approveOverwrite: (file: string) => Promise<boolean>
}

export const ASSISTANT_PRODUCT_TOOLS: Tool[] = [
  ...LITERATURE_TOOLS,
  READ_WEBPAGE_TOOL,
  {
    name: 'web_search',
    description:
      'Search public webpages for requested research or current facts. Start with 2–3 focused queries, review results, then search only remaining gaps; never submit dozens of speculative queries at once. Independent search capacity queues and paces calls; do not resubmit pending queries. status=unavailable means NOT searched: use existing results or public source pages, not a retry loop. Sends only query/count to Exa public MCP; never include private attachments, secrets or full conversation. Extracts are partial evidence; verify original pages/dates. Do not search for greetings or local tasks.',
    inputSchema: {
      type: 'object',
      properties: { query: { type: 'string', maxLength: 1500 }, count: { type: 'integer', minimum: 1, maximum: 8 } },
      required: ['query']
    }
  },
  {
    name: 'environment',
    description:
      'Read actual local date/time, timezone, platform, workspace, authorized folders and known system paths on demand. No network probes or commands. Returned system paths are NOT new access authorization. Do not call for greetings or every turn.',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'skill_status',
    description:
      'Read the current OpenCode native skill inventory on demand: actual discovered skill name, description and winning definition path. Discovery does NOT prove script/dependency compatibility or that a skill was used. Do not inspect before every task.',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'prepare_file_copy',
    description:
      'Prepare an independent, byte-verified working copy before editing an existing Office/PDF/image/text file with Python, a Skill or native tools. Use the returned working_path for edits, never the source. Defaults to workspace/outputs/<name>-edited.<ext>; existing names receive a number, never overwrite. Keeps the format and original unchanged. Max 128 MiB per call. This is preparation, not a completed deliverable; validate the edited result and call present_files afterward. Read-only analysis and creating a new file do not need this tool.',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Authorized existing source file.' },
        output_path: { type: 'string', description: 'Optional working-copy path, with the same extension.' }
      },
      required: ['file_path']
    }
  },
  {
    name: 'backup_file',
    description:
      'Back up one existing authorized regular file before native edit/shell/Python modification. Returns original and backup paths. Does not change/delete the original or restore automatically. Backups are retained in .zen-backups beside the original. Max 128 MiB. Do not back up every file for ordinary read-only questions.',
    inputSchema: { type: 'object', properties: { file_path: { type: 'string' } }, required: ['file_path'] }
  }
]

export async function callAssistantProductTool(
  name: string,
  args: Record<string, unknown>,
  roots: string[],
  options: AssistantProductOptions,
  requestSignal?: AbortSignal
) {
  const signal =
    options.signal && requestSignal
      ? AbortSignal.any([options.signal, requestSignal])
      : (options.signal ?? requestSignal)
  signal?.throwIfAborted()
  if (name === 'literature_search') return searchLiterature(args, signal)
  if (name === 'read_webpage')
    return readAssistantWebpage(args, options.temporaryDirectory ?? options.workspace, signal)
  if (name === 'read_paper') {
    if (!options.temporaryDirectory) throw new Error('Assistant temporary directory is unavailable')
    return readPaper(args, options.temporaryDirectory, signal)
  }
  if (options.readOnly && ['prepare_file_copy', 'backup_file'].includes(name))
    throw new Error('Plan mode does not permit mutating tools')
  if (name === 'web_search') return searchAssistantWeb(args.query, args.count, signal)
  if (name === 'environment')
    return {
      now: new Date().toISOString(),
      local_time: new Date().toLocaleString(),
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      platform: process.platform,
      arch: process.arch,
      workspace: options.workspace,
      ...(options.temporaryDirectory ? { temporary_directory: options.temporaryDirectory } : {}),
      authorized_folders: roots,
      system_paths: Object.fromEntries(
        (['desktop', 'documents', 'downloads', 'temp'] as const).map((key) => [key, app.getPath(key)])
      ),
      authorization: 'System paths are informational only. Only authorized_folders permit tool access.'
    }
  if (name === 'skill_status') {
    const inventory = await options.readNativeSkills(signal)
    return {
      state: 'native-discovered',
      skills: inventory.map(({ name, description, location }) => ({ name, description, location })),
      limitations:
        'This is the current native inventory, not a claim that all skills were applied. Same-name definitions are represented by the winning location. Declared dependencies and external services still need compatibility review.'
    }
  }
  if (name === 'backup_file') {
    if (typeof args.file_path !== 'string' || !args.file_path.trim()) throw new Error('A file_path is required')
    const file = path.resolve(options.workspace, args.file_path)
    const backup = await backupAssistantFile(file, roots, signal)
    await options.onFileBackup?.(file, backup.backup_path).catch(() => undefined)
    return { status: 'backup-created', ...backup }
  }
  if (name === 'prepare_file_copy') {
    if (typeof args.file_path !== 'string' || !args.file_path.trim()) throw new Error('A file_path is required')
    if (args.output_path !== undefined && (typeof args.output_path !== 'string' || !args.output_path.trim()))
      throw new Error('output_path must be a nonempty path')
    const file = path.resolve(options.workspace, args.file_path)
    const parsed = path.parse(file)
    const output = path.resolve(
      options.workspace,
      typeof args.output_path === 'string'
        ? args.output_path
        : path.join('outputs', `${parsed.name}-edited${parsed.ext}`)
    )
    return prepareAssistantFileCopy(file, output, roots, signal, options.onFileWrite)
  }
  throw new Error(`Unknown product tool: ${name}`)
}
