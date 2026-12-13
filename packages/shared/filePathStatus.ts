export type FilePathStatus = 'available' | 'missing' | 'unavailable'

export type FilePathCheck = { path: string; status: FilePathStatus; size?: number; modifiedAt?: number }
export const MAX_DELIVERABLE_IMAGE_BYTES = 20 * 1024 * 1024
