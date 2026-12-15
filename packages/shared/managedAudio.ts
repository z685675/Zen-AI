export type ManagedAudioTranscribeRequest = Readonly<{
  baseURL: string
  apiKey: string
  audioBase64: string
  mimeType: string
  filename?: string
  language?: string
}>

export type ManagedAudioTranscribeResponse =
  | Readonly<{
      status: 'ok'
      text: string
      model?: string
      duration?: number
      language?: string
    }>
  | Readonly<{
      status: 'disabled' | 'not_configured' | 'too_large' | 'invalid' | 'unavailable'
      message?: string
    }>

export type MicrophonePermissionStatus = 'granted' | 'denied' | 'restricted' | 'not-determined'
