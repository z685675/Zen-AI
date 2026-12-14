import { describe, expect, it, vi } from 'vitest'

import { isBlockedFolderPath, planFolderAttachmentChange, validateFolderAttachmentChange } from '../folderAttachments'

const windows = {
  platform: 'win32' as const,
  home: 'C:\\Users\\Example',
  systemRoot: 'D:\\SystemWindows',
  realpath: vi.fn(async (value: string) => (value.toLowerCase().includes('invoice') ? 'D:\\Invoices' : value)),
  isDirectory: vi.fn(async () => true)
}
const posix = {
  ...windows,
  platform: 'linux' as const,
  home: '/home/reviewer'
}

describe('assistant folder authorization', () => {
  it.each([
    'C:\\',
    'C:\\Windows',
    'C:\\windows\\system32',
    'd:/systemwindows',
    'C:\\Users\\Example',
    'C:\\Users',
    '\\\\server\\share',
    'D:relative',
    'D:\\docs\\file?.xml'
  ])('blocks Windows high-risk path %s', (value) => {
    expect(isBlockedFolderPath(value, windows)).toBe(true)
  })

  it.each(['/', '/etc', '/etc/ssh', '/System', '/home/reviewer', '/home'])(
    'blocks POSIX high-risk path %s',
    (value) => {
      expect(isBlockedFolderPath(value, posix)).toBe(true)
    }
  )

  it('keeps the primary workspace, canonicalizes a drop and adds each physical folder only once', async () => {
    const paths = ['D:\\Primary']
    const result = await planFolderAttachmentChange(
      paths,
      {
        action: 'add',
        paths: ['D:\\Invoices\\', 'd:\\invoices', 'D:\\InvoicesAlias']
      },
      windows
    )
    expect(result).toMatchObject({
      status: 'updated',
      paths: ['D:\\Primary', 'D:\\Invoices'],
      changed: ['D:\\Invoices'],
      rejected: []
    })
    expect(paths).toEqual(['D:\\Primary'])
    await expect(
      planFolderAttachmentChange(
        result.paths ?? [],
        {
          action: 'remove',
          paths: ['d:/primary/', 'd:/invoices']
        },
        windows
      )
    ).resolves.toMatchObject({ paths, changed: ['D:\\Invoices'] })
  })

  it('rejects high-risk paths before probing them and rechecks symlinks against canonical home and system paths', async () => {
    const realpath = vi.fn(
      async (value: string) =>
        ({
          '/home/reviewer': '/users/real-reviewer',
          '/home/reviewer/system-alias': '/etc',
          '/home/reviewer/home-alias': '/users/real-reviewer'
        })[value] ?? value
    )
    const isDirectory = vi.fn(async () => true)
    const inputs = ['/etc', '/home/reviewer/system-alias', '/home/reviewer/home-alias']
    const result = await planFolderAttachmentChange(
      ['/safe'],
      { action: 'add', paths: inputs },
      {
        ...posix,
        realpath,
        isDirectory
      }
    )
    expect(result.changed).toEqual([])
    expect(result.rejected).toEqual(inputs.map((path) => ({ path, reason: 'blocked' })))
    expect(isDirectory).not.toHaveBeenCalled()
    expect(realpath).not.toHaveBeenCalledWith('/etc')
  })

  it('rejects malformed IPC payloads and does not add files', async () => {
    expect(validateFolderAttachmentChange({ action: 'add', paths: [10] })).toBeUndefined()
    expect(validateFolderAttachmentChange({ action: 'remove', paths: [] })).toBeUndefined()
    const result = await planFolderAttachmentChange(
      ['/safe'],
      { action: 'add', paths: ['/tmp/file.pdf'] },
      {
        ...posix,
        isDirectory: async () => false
      }
    )
    expect(result.rejected).toEqual([{ path: '/tmp/file.pdf', reason: 'unavailable' }])
  })
})
