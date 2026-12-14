export type AttachmentMentionQuery = { start: number; end: number; query: string }

export function getAttachmentMentionQuery(value: string, caret: number): AttachmentMentionQuery | undefined {
  const match = /(?:^|\s)@([^\s@]*)$/u.exec(value.slice(0, caret))
  if (match) return { start: caret - match[1].length - 1, end: caret, query: match[1] }
  return undefined
}

export function insertAttachmentMention(value: string, name: string, start: number, end = start) {
  const before = value.slice(0, start)
  const after = value.slice(end)
  const mention = '@' + name
  const remaining = before + ' ' + after
  let at = remaining.indexOf(mention)
  while (at !== -1) {
    const next = at + mention.length
    if (
      (at === 0 || /\s/u.test(remaining[at - 1])) &&
      (next === remaining.length || /[\s,;:!?，。！？、]/u.test(remaining[next]))
    ) {
      // A typed search token can be removed without adding a second reference.
      const text = before + (before.endsWith(' ') ? after.replace(/^[ \t]+/u, '') : after)
      return { text: start === end ? value : text, caret: start }
    }
    at = remaining.indexOf(mention, at + mention.length)
  }
  const prefix = before && !/\s$/u.test(before) ? before + ' ' : before
  const suffix = /^[ \t]/u.test(after) ? after : ' ' + after
  return { text: prefix + mention + suffix, caret: prefix.length + mention.length + 1 }
}
