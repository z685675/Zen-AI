export type ModelImageProtocol = 'anthropic' | 'gemini' | 'generic'

export type ModelImage = {
  mime: string
  base64: string
  data: string
}
