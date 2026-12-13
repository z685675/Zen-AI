// Retired IDs must never fall through to the legacy or OpenCode workspace.
export function assertDshPreviewUnlocked(): void {
  throw Object.assign(new Error('Internal testing is locked'), { code: 'internal_testing_locked', status: 403 })
}
