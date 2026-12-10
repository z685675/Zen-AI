import type { Tool } from '@modelcontextprotocol/sdk/types.js'

export const DESKTOP_APPROVAL_TOOLS = ['kill_app', 'clipboard_read', 'clipboard_write', 'bring_to_front', 'run_script']

const DESKTOP_TOOLS = new Set([
  'list_apps',
  'list_windows',
  'get_window_state',
  'get_desktop_state',
  'verify_state',
  'zoom',
  'get_screen_size',
  'get_cursor_position',
  'parse_visual_regions',
  'launch_app',
  'run_steps',
  'click',
  'double_click',
  'right_click',
  'drag',
  'scroll',
  'type_text',
  'press_key',
  'hotkey',
  'set_value',
  'invoke_menu',
  'set_window_frame',
  'move_cursor',
  ...DESKTOP_APPROVAL_TOOLS
])

const batchTools = new Set([
  'click',
  'double_click',
  'right_click',
  'set_value',
  'type_text',
  'press_key',
  'hotkey',
  'scroll',
  'drag',
  'move_cursor',
  'get_window_state',
  'zoom',
  'list_windows',
  'verify_state',
  'list_apps'
])

const desktopInputTools = new Set([
  'run_steps',
  'click',
  'double_click',
  'right_click',
  'drag',
  'scroll',
  'type_text',
  'press_key',
  'hotkey',
  'move_cursor'
])

const desktopMutationTools = new Set([
  ...desktopInputTools,
  'get_window_state',
  'set_value',
  'invoke_menu',
  'set_window_frame',
  'bring_to_front',
  'kill_app'
])

export function isDesktopTool(name: string) {
  return DESKTOP_TOOLS.has(name)
}

function isReserved(name: string) {
  return name.startsWith('_') || ['session', 'session_id', 'sessionId', 'constructor', 'prototype'].includes(name)
}

export function filterDesktopTools(tools: Tool[]): Tool[] {
  return tools
    .filter((tool) => isDesktopTool(tool.name))
    .map(({ name, title, description, inputSchema, annotations }) => ({
      name,
      title,
      description,
      inputSchema: {
        ...inputSchema,
        ...(inputSchema.properties && {
          properties: Object.fromEntries(Object.entries(inputSchema.properties).filter(([field]) => !isReserved(field)))
        }),
        ...(inputSchema.required && { required: inputSchema.required.filter((field) => !isReserved(field)) })
      },
      annotations
    }))
}

function sanitize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sanitize)
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !isReserved(key))
      .map(([key, entry]) => [key, sanitize(entry)])
  )
}

export function bindDesktopSession(input: Record<string, unknown>, contextId: string): Record<string, unknown> {
  return { ...(sanitize(input) as Record<string, unknown>), session: `zen-${contextId}` }
}

export function readNativeWindowId(handle: Buffer): number | undefined {
  if (!Buffer.isBuffer(handle)) return undefined
  if (handle.byteLength >= 8) {
    const value = handle.readBigUInt64LE(0)
    return value > 0n && value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : undefined
  }
  if (handle.byteLength >= 4) {
    const value = handle.readUInt32LE(0)
    return value > 0 ? value : undefined
  }
  return undefined
}

function isZenAppIdentifier(value: unknown): boolean {
  if (typeof value !== 'string') return false
  const normalized = value.trim().toLowerCase()
  return (
    normalized === 'zen ai' ||
    normalized === 'zen-ai' ||
    normalized === 'zen ai.exe' ||
    normalized === 'com.z685675.zenai'
  )
}

function matchesProcessId(value: unknown, pid: number): boolean {
  if (typeof value !== 'string') return value === pid

  // The driver trims Unicode White_Space before parsing decimal PID arguments.
  const decimal = /^\p{White_Space}*([+-]?[0-9]+)\p{White_Space}*$/u.exec(value)?.[1]
  return decimal !== undefined && Number(decimal) === pid
}

function parseWindowId(value: unknown): number {
  if (typeof value === 'number') return value
  if (typeof value !== 'string') return NaN

  // Trim Unicode White_Space before applying the gateway's existing numeric conversion.
  const trimmed = /\P{White_Space}(?:.*\P{White_Space})?/su.exec(value)?.[0].trim()
  return trimmed ? Number(trimmed) : NaN
}

function containsZenTarget(input: unknown, pid: number, zenWindowIds: ReadonlySet<number>): boolean {
  if (!input || typeof input !== 'object') return false
  return Object.entries(input).some(([key, value]) => {
    if (key === 'pid' && matchesProcessId(value, pid)) return true
    if (key === 'window_id') {
      const numeric = parseWindowId(value)
      if (Number.isInteger(numeric) && zenWindowIds.has(numeric)) return true
    }
    if (
      (key === 'app' || key === 'bundle_id' || key === 'aumid' || key === 'process_name') &&
      isZenAppIdentifier(value)
    ) {
      return true
    }
    return containsZenTarget(value, pid, zenWindowIds)
  })
}

const readOnlyBatchTools = new Set(['list_windows', 'list_apps', 'verify_state', 'zoom'])
const batchMetaFields = new Set(['timeout_ms', 'wait_for', 'expect'])

function isUnambiguousReadOnlyBatchStep(step: Record<string, unknown>): boolean {
  const keys = Object.keys(step)
  const embeddedTools = keys.filter((key) => batchTools.has(key) || DESKTOP_TOOLS.has(key))

  if (step.tool !== undefined) {
    // Fail closed if `tool` is combined with another tool-named property.
    if (typeof step.tool !== 'string' || !readOnlyBatchTools.has(step.tool)) return false
    return embeddedTools.length === 0
  }

  // Shorthand form must name exactly one read-only tool and only known meta fields.
  if (embeddedTools.length !== 1 || !readOnlyBatchTools.has(embeddedTools[0])) return false
  return keys.every((key) => key === embeddedTools[0] || batchMetaFields.has(key))
}

export function targetsZenDesktop(
  name: string,
  input: Record<string, unknown>,
  zenWindowIds: ReadonlySet<number> = new Set()
): boolean {
  if (!desktopMutationTools.has(name)) return false
  if (name !== 'run_steps') return containsZenTarget(input, process.pid, zenWindowIds)

  const { steps, observe, ...defaults } = input
  const defaultsTargetZen = containsZenTarget(defaults, process.pid, zenWindowIds)
  if (observe !== undefined && (defaultsTargetZen || containsZenTarget(observe, process.pid, zenWindowIds))) return true
  if (!Array.isArray(steps)) return defaultsTargetZen
  return steps.some((step: unknown) => {
    if (!step || typeof step !== 'object' || Array.isArray(step)) return defaultsTargetZen
    const record = step as Record<string, unknown>
    if (isUnambiguousReadOnlyBatchStep(record)) return false
    return defaultsTargetZen || containsZenTarget(record, process.pid, zenWindowIds)
  })
}

function containsForeground(input: unknown, isInputTool: boolean): boolean {
  if (!input || typeof input !== 'object') return false
  return Object.entries(input).some(
    ([key, value]) =>
      (key === 'delivery_mode' && value === 'foreground') ||
      (key === 'foreground_fallback' && value === true) ||
      (isInputTool && ['scope', 'target'].includes(key) && value === 'desktop') ||
      (isInputTool &&
        key === 'target' &&
        value !== null &&
        typeof value === 'object' &&
        'kind' in value &&
        value.kind === 'desktop') ||
      containsForeground(value, isInputTool)
  )
}

export function needsDesktopForeground(name: string, input: Record<string, unknown>): boolean {
  if (name === 'bring_to_front' || name === 'run_script') return true
  if (name === 'launch_app' && Array.isArray(input.urls) && input.urls.length > 0) {
    // An unqualified URL launch can activate the system browser on Windows.
    if (
      !['name', 'bundle_id', 'aumid', 'path', 'launch_path'].some(
        (field) => typeof input[field] === 'string' && input[field].trim()
      )
    )
      return true
  }
  return containsForeground(input, desktopInputTools.has(name))
}

export function isAllowedDesktopBatch(steps: unknown): boolean {
  if (!Array.isArray(steps)) return false
  return steps.every((step: unknown) => {
    if (!step || typeof step !== 'object' || Array.isArray(step)) return false
    const { tool, ...fields } = step as Record<string, unknown>
    const keys = Object.keys(fields)
    const embeddedTools = keys.filter((key) => batchTools.has(key) || DESKTOP_TOOLS.has(key))
    if (tool !== undefined) {
      return typeof tool === 'string' && batchTools.has(tool) && embeddedTools.length === 0
    }
    return embeddedTools.length <= 1 && keys.every((key) => batchTools.has(key) || batchMetaFields.has(key))
  })
}
