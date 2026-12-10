import type { ToolPermissionEntry } from '@renderer/store/toolPermissions'

type Translate = (key: string, options?: Record<string, unknown>) => string

export interface PermissionCopy {
  title: string
  description: string
  target?: string
  confirmLabel: string
  cancelLabel: string
}

const DESKTOP_TOOLS = new Set(['bring_to_front', 'run_script', 'kill_app', 'clipboard_read', 'clipboard_write'])
const DELETE_COMMAND_PATTERN = /(?:^|[\s;&|/\\])(rm|rmdir|del|erase|rd|remove-item)(?:$|[\s;&|])/i

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function getStringField(source: Record<string, unknown> | undefined, keys: string[]): string | undefined {
  if (!source) return undefined
  for (const key of keys) {
    const value = source[key]
    if (typeof value === 'string' && value.trim()) {
      return value.trim()
    }
  }
  return undefined
}

function getNestedPayload(input: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!input) return undefined
  if (isRecord(input.input)) {
    if (isRecord(input.input.input)) return input.input.input
    return input.input
  }
  return input
}

function getPatterns(input: Record<string, unknown> | undefined): string[] {
  if (!input || !Array.isArray(input.patterns)) return []
  return input.patterns
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim())
    .filter((item) => item.length > 0 && item !== '*')
}

function truncateLine(text: string, maxLength = 88): string {
  const singleLine = text.replace(/\s+/g, ' ').trim()
  if (singleLine.length <= maxLength) return singleLine
  return `${singleLine.slice(0, maxLength - 1)}…`
}

function cleanPathPattern(raw: string): string {
  return raw.replace(/[\\/]+\*\*$/u, '').replace(/[\\/]+\*$/u, '')
}

function extractDesktopTool(toolName: string): string | undefined {
  if (toolName.startsWith('mcp__desktop__')) {
    return toolName.slice('mcp__desktop__'.length)
  }
  if (DESKTOP_TOOLS.has(toolName)) {
    return toolName
  }
  return undefined
}

function extractExternalToolName(toolName: string): string | undefined {
  if (toolName.startsWith('zen_external_')) {
    const idx = toolName.indexOf('__')
    return idx >= 0 ? toolName.slice(idx + 2) : toolName
  }
  if (toolName.startsWith('mcp__')) {
    const parts = toolName.split('__').filter(Boolean)
    return parts.length >= 3 ? parts.slice(2).join(' / ') : toolName
  }
  return undefined
}

export function formatPermissionCopy(
  request: Pick<ToolPermissionEntry, 'toolName' | 'input' | 'inputPreview'>,
  t: Translate
): PermissionCopy {
  const toolName = request.toolName ?? ''
  const rawInput = isRecord(request.input) ? request.input : undefined
  const payload = getNestedPayload(rawInput)
  const patterns = getPatterns(rawInput)
  const deny = t('new_assistant.permission.deny')

  if (toolName === 'doom_loop') {
    return {
      title: t('new_assistant.permission.loopTitle'),
      description: t('new_assistant.permission.loopDescription'),
      confirmLabel: t('new_assistant.permission.loopAllow'),
      cancelLabel: t('new_assistant.permission.loopSkip')
    }
  }

  const desktopTool = extractDesktopTool(toolName)
  if (desktopTool) {
    const appOrWindow =
      getStringField(payload, ['window_title', 'title', 'app_name', 'app', 'process_name', 'name']) ??
      getStringField(rawInput, ['window_title', 'title', 'app_name', 'app', 'process_name', 'name'])

    switch (desktopTool) {
      case 'bring_to_front':
        return {
          title: t('new_assistant.permission.desktopTakeoverTitle'),
          description: t('new_assistant.permission.desktopTakeoverDescription'),
          target: appOrWindow ? truncateLine(appOrWindow, 72) : undefined,
          confirmLabel: t('new_assistant.permission.allowDesktop'),
          cancelLabel: deny
        }
      case 'run_script':
        return {
          title: t('new_assistant.permission.desktopScriptTitle'),
          description: t('new_assistant.permission.desktopScriptDescription'),
          confirmLabel: t('new_assistant.permission.allowExecute'),
          cancelLabel: deny
        }
      case 'kill_app':
        return {
          title: t('new_assistant.permission.desktopKillTitle'),
          description: t('new_assistant.permission.desktopKillDescription'),
          target: appOrWindow ? truncateLine(appOrWindow, 72) : undefined,
          confirmLabel: t('new_assistant.permission.allowClose'),
          cancelLabel: deny
        }
      case 'clipboard_read':
        return {
          title: t('new_assistant.permission.clipboardReadTitle'),
          description: t('new_assistant.permission.clipboardReadDescription'),
          confirmLabel: t('new_assistant.permission.allowRead'),
          cancelLabel: deny
        }
      case 'clipboard_write':
        return {
          title: t('new_assistant.permission.clipboardWriteTitle'),
          description: t('new_assistant.permission.clipboardWriteDescription'),
          confirmLabel: t('new_assistant.permission.allowWrite'),
          cancelLabel: deny
        }
    }
  }

  if (toolName === 'external_directory') {
    const cleaned = [...new Set(patterns.map(cleanPathPattern).filter(Boolean))]
    const target =
      cleaned.length > 1
        ? `${truncateLine(cleaned[0], 72)} (+${cleaned.length - 1})`
        : cleaned[0]
          ? truncateLine(cleaned[0], 84)
          : undefined
    return {
      title: t('new_assistant.permission.externalDirectoryTitle'),
      description: t('new_assistant.permission.externalDirectoryDescription'),
      target,
      confirmLabel: t('new_assistant.permission.allowAccess'),
      cancelLabel: deny
    }
  }

  if (toolName === 'bash' || toolName === 'shell') {
    const command =
      getStringField(rawInput, ['command', 'cmd']) ??
      getStringField(payload, ['command', 'cmd']) ??
      (patterns.length > 0 ? patterns.join(' ') : undefined)
    const isDelete = Boolean(command && DELETE_COMMAND_PATTERN.test(command))
    return {
      title: t(isDelete ? 'new_assistant.permission.shellDeleteTitle' : 'new_assistant.permission.shellTitle'),
      description: t(
        isDelete ? 'new_assistant.permission.shellDeleteDescription' : 'new_assistant.permission.shellDescription'
      ),
      target: command ? truncateLine(command, 84) : undefined,
      confirmLabel: t('new_assistant.permission.allowExecute'),
      cancelLabel: deny
    }
  }

  if (toolName === 'read') {
    const targetPath =
      getStringField(rawInput, ['filePath', 'path']) ??
      getStringField(payload, ['filePath', 'path']) ??
      (patterns[0] ? cleanPathPattern(patterns[0]) : undefined)
    return {
      title: t('new_assistant.permission.sensitiveReadTitle'),
      description: t('new_assistant.permission.sensitiveReadDescription'),
      target: targetPath ? truncateLine(targetPath, 84) : undefined,
      confirmLabel: t('new_assistant.permission.allowRead'),
      cancelLabel: deny
    }
  }

  if (toolName === 'subagent' || toolName === 'task') {
    const summary =
      getStringField(rawInput, ['description', 'prompt']) ?? getStringField(payload, ['description', 'prompt'])
    return {
      title: t('new_assistant.permission.subagentTitle'),
      description: t('new_assistant.permission.subagentDescription'),
      target: summary ? truncateLine(summary, 84) : undefined,
      confirmLabel: t('new_assistant.permission.allowSubagent'),
      cancelLabel: deny
    }
  }

  const externalTool = extractExternalToolName(toolName)
  if (externalTool) {
    return {
      title: t('new_assistant.permission.externalToolTitle'),
      description: t('new_assistant.permission.externalToolDescription'),
      target: truncateLine(externalTool, 72),
      confirmLabel: t('new_assistant.permission.allowCall'),
      cancelLabel: deny
    }
  }

  return {
    title: t('new_assistant.permission.title'),
    description: t('new_assistant.permission.description'),
    confirmLabel: t('new_assistant.permission.allowRun'),
    cancelLabel: deny
  }
}
