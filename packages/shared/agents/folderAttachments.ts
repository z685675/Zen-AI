export type FolderAttachmentChange = { action: 'add' | 'remove'; paths: string[] }

export type FolderAttachmentResult = {
  status: 'updated' | 'unchanged' | 'busy' | 'unavailable'
  paths?: string[]
  changed: string[]
  rejected: Array<{ path: string; reason: 'blocked' | 'unavailable' }>
}
