import { describe, expect, it } from 'vitest'

import { redactHistoricalAgentAttachmentPaths, stripLegacyAgentAttachmentPaths } from './attachmentPaths'

describe('legacy Agent attachment paths', () => {
  it('removes generated upload paths and preserves the user text and workspace references', () => {
    const text = [
      'Compare these files.',
      '',
      'Attached files:',
      'C:\\Zen AI\\Data\\Files\\photo.jpg',
      '/home/me/Zen AI/data/files/document.pdf',
      '/workspace/.zen-ai/attachments/report.pdf',
      '',
      'Then summarize the result.'
    ].join('\r\n')
    expect(stripLegacyAgentAttachmentPaths(text)).toBe(
      'Compare these files.\r\n\r\nAttached files:\r\n/workspace/.zen-ai/attachments/report.pdf\r\n\r\nThen summarize the result.'
    )
  })

  it('also hides upload paths echoed in history or serialized in tool results', () => {
    const windows = String.raw`C:\Zen AI\Data\Files\private.jpg`
    const posix = '/home/me/Zen AI/Data/Files/report.pdf'
    expect(redactHistoricalAgentAttachmentPaths(`Read ${windows} and ${posix}; then /workspace/report.pdf.`)).toBe(
      'Read [Historical attachment path unavailable] and [Historical attachment path unavailable]; then /workspace/report.pdf.'
    )
    expect(JSON.parse(redactHistoricalAgentAttachmentPaths(JSON.stringify({ path: windows })))).toEqual({
      path: '[Historical attachment path unavailable]'
    })
  })

  it.each([
    ['/workspace/report.pdf', '/home/me/Zen AI/Data/Files/Old Layout.pdf'],
    ['C:/workspace/report.pdf', 'C:/Users/me/Zen AI/Data/Files/Old Layout.pdf'],
    [String.raw`C:\workspace\report.pdf`, String.raw`C:\Users\me\Zen AI\Data\Files\Old Layout.pdf`]
  ])('keeps the preceding workspace path %s', (workspace, old) => {
    expect(redactHistoricalAgentAttachmentPaths('Compare ' + workspace + ' with ' + old + '.')).toBe(
      'Compare ' + workspace + ' with [Historical attachment path unavailable].'
    )
  })
})
