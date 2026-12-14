import { describe, expect, it } from 'vitest'

import { getAttachmentMentionQuery, insertAttachmentMention } from '../attachmentMention'

describe('attachment mentions', () => {
  it('adds spacing, supports names with spaces and returns the caret before the untouched suffix', () => {
    expect(insertAttachmentMention('useReport', 'June budget.xlsx', 3)).toEqual({
      text: 'use @June budget.xlsx Report',
      caret: 'use @June budget.xlsx '.length
    })
    expect(insertAttachmentMention('use old next', 'grid.csv', 4, 7)).toEqual({
      text: 'use @grid.csv next',
      caret: 'use @grid.csv '.length
    })
    expect(insertAttachmentMention('', 'photo.png', 0)).toEqual({ text: '@photo.png ', caret: 11 })
  })

  it('does not duplicate an existing mention and can clear just the selected query', () => {
    expect(insertAttachmentMention('Use @grid.csv here', 'grid.csv', 0).text).toBe('Use @grid.csv here')
    expect(insertAttachmentMention('Use @grid.csv @gr next', 'grid.csv', 14, 17).text).toBe('Use @grid.csv next')
    expect(insertAttachmentMention('@grid.csv.bak', 'grid.csv', 0).text).toBe('@grid.csv @grid.csv.bak')
  })

  it('finds only a boundary-delimited query at the caret', () => {
    expect(getAttachmentMentionQuery('check @bu next', 9)).toEqual({ start: 6, end: 9, query: 'bu' })
    expect(getAttachmentMentionQuery('alice@example.org', 17)).toBeUndefined()
    expect(getAttachmentMentionQuery('@', 1)).toEqual({ start: 0, end: 1, query: '' })
  })
})
