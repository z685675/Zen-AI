export async function readAudioResponse(response: Response, limit: number) {
  if (!response.body) throw new Error('Empty transcription response')
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let bytes = 0
  let text = ''
  try {
    while (true) {
      const chunk = await reader.read()
      if (chunk.done) return text + decoder.decode()
      bytes += chunk.value.byteLength
      if (bytes > limit) {
        await reader.cancel()
        throw new Error('Transcription response exceeded size limit')
      }
      text += decoder.decode(chunk.value, { stream: true })
    }
  } finally {
    reader.releaseLock()
  }
}
