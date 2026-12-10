export function isAgentUploadStoragePath(path: string): boolean {
  return /(?:^|[\\/])Data[\\/]+Files[\\/]+/i.test(path)
}

export const isAgentAttachmentId = (id: unknown): boolean => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,160}$/.test(id)

export function agentAttachmentFileName(name: string, index: number): string {
  const sanitized = name
    .replace(/[<>:"/\\|?*]/g, '_')
    .split('')
    .map((character) => (character.charCodeAt(0) <= 0x1f ? '_' : character))
    .join('')
    .trim()
  return `${String(index + 1).padStart(2, '0')}-${sanitized || `attachment-${index + 1}`}`
}

/** Old desktop messages appended plain storage paths under this exact heading. */
export function stripLegacyAgentAttachmentPaths(text: string): string {
  return text.replace(
    /(^|\r?\n\r?\n)Attached files:\r?\n([^\r\n]+(?:\r?\n[^\r\n]+)*)/g,
    (section: string, separator: string, body: string) => {
      const newline = body.includes('\r\n') ? '\r\n' : '\n'
      const lines = body.split(/\r?\n/)
      const remaining = lines.filter((line) => {
        const value = line.trim()
        return !/^(?:[a-z]:[\\/]|[\\/]|Data[\\/])/i.test(value) || !isAgentUploadStoragePath(value)
      })
      if (remaining.length === lines.length) return section
      return remaining.length ? `${separator}Attached files:${newline}${remaining.join(newline)}` : ''
    }
  )
}

// A new absolute path on the same line ends the previous candidate. Spaces inside
// directory names and JSON-escaped Windows separators are still valid.
const storedPathInHistory =
  /(?<![\w\\/])(?:file:\/\/\/)?(?:(?:[a-z]:[\\/]+|\\{2,}|\/)(?:(?:(?![ \t]+(?:[a-z]:[\\/]|[\\/]|file:))[^\r\n"'`<>|,;])*?[\\/]+)?)?\bData[\\/]+Files[\\/]+(?:[^\r\n\\/"'`<>|,;:()[\]{}]+?\.[a-z0-9]+(?![\w-]|\.[a-z0-9])|[^\s\\/"'`<>|,;:()[\]{}]+)/gi

export function redactHistoricalAgentAttachmentPaths(text: string): string {
  if (!/\bData[\\/]+Files[\\/]+/i.test(text)) return text
  return stripLegacyAgentAttachmentPaths(text).replace(storedPathInHistory, '[Historical attachment path unavailable]')
}
