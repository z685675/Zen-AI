// Adapted from dsh-image-gen/src/client/browser-image-utils.ts at
// a961b7f476af651736afa6ab42b795c8e0aa9dc7. Copyright 2026 shanliuling.
// Apache-2.0 (see ../LICENSE-DSH). Modified: typed conversion for the Zen sandbox.
export function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(reader.error ?? new Error('image_read_failed'))
    reader.readAsDataURL(blob)
  })
}

export function extractClipboardImages(clipboardData: DataTransfer | null | undefined): File[] {
  if (!clipboardData) return []
  const direct = Array.from(clipboardData.files || []).filter((file) => file.type.startsWith('image/'))
  if (direct.length) return direct
  const fromItems: File[] = []
  for (const item of Array.from(clipboardData.items || [])) {
    if (item.kind === 'file' && item.type.startsWith('image/')) {
      const file = item.getAsFile()
      if (file) fromItems.push(file)
    }
  }
  return fromItems
}
