import type { FileMetadata } from '@renderer/types'
import { fireEvent, render, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { expect, it, vi } from 'vitest'

import AttachmentPreview from '../AttachmentPreview'

const preview = vi.hoisted(() => vi.fn())
vi.mock('@renderer/hooks/useAttachment', () => ({ useAttachment: () => ({ preview }) }))
vi.mock('@renderer/services/FileManager', () => ({
  default: {
    formatFileName: ({ origin_name }: FileMetadata) => origin_name,
    getSafePath: ({ path }: FileMetadata) => path
  }
}))
vi.mock('@renderer/components/Tags/CustomTag', () => ({
  default: ({ children, onClose }: { children: ReactNode; onClose: () => void }) => (
    <div>
      {children}
      <button type="button" onClick={onClose}>
        Remove file
      </button>
    </div>
  )
}))

it('separates Alt-click from ordinary preview and removal', () => {
  const file = {
    id: 'pdf',
    path: 'plan.pdf',
    origin_name: 'plan.pdf',
    ext: '.pdf',
    type: 'document',
    size: 300
  } as FileMetadata
  const remove = vi.fn()
  const mention = vi.fn()
  render(<AttachmentPreview files={[file]} setFiles={remove} onMention={mention} />)
  fireEvent.click(screen.getByText('plan.pdf'), { altKey: true })
  expect(mention).toHaveBeenCalledExactlyOnceWith(file)
  expect(preview).not.toHaveBeenCalled()
  expect(remove).not.toHaveBeenCalled()
  fireEvent.click(screen.getByText('plan.pdf'))
  expect(preview).toHaveBeenCalledExactlyOnceWith(file.path, file.origin_name, file.type, file.ext)
  fireEvent.click(screen.getByRole('button', { name: 'Remove file' }))
  expect(remove).toHaveBeenCalledExactlyOnceWith([])
})
