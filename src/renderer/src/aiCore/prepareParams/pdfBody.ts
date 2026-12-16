// Match only isolated page labels and their page number. Short text and
// numeric rows must survive, and the original locators stay in the payload.
export function hasPdfBody(content: string): boolean {
  let page = '1'
  for (const raw of content.split(/\r?\n/)) {
    const line = raw.trim()
    const label =
      /^(?:\[page (\d+)\]|(?:=+\s*)?page\s+(\d+)(?:\s+of\s+\d+)?(?:\s*=+)?|--\s*(\d+)\s+of\s+\d+\s*--)$/i.exec(line)
    if (label) {
      page = label[1] ?? label[2] ?? label[3]
      continue
    }
    if (line === page || /^[-–—]\s*(\d+)\s*[-–—]$/u.exec(line)?.[1] === page) continue
    if (/[\p{L}\p{N}]/u.test(line) || line.includes('=>')) return true
  }
  return false
}
