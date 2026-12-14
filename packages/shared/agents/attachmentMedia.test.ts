import { describe, expect, it } from 'vitest'

import { AGENT_MEDIA_MAX_BYTES, agentMediaExts, getAgentMediaIssue, isSpatialModelExtension } from './attachmentMedia'
import { getAgentProtocolBridgeTarget } from './modelProtocol'

describe('assistant attachments', () => {
  it.each(['.mp3', '.wav', '.m4a', '.aac', '.ogg', '.flac', '.mp4', '.mov', '.webm'])(
    'admits %s to the chooser and through the native Gemini route',
    (ext) => {
      expect(agentMediaExts).toContain(ext)
      const route = getAgentProtocolBridgeTarget({ type: 'new-api' }, { endpoint_type: 'gemini' })
      expect(getAgentMediaIssue([{ ext, size: AGENT_MEDIA_MAX_BYTES }], route)).toBeUndefined()
      expect(getAgentMediaIssue([{ ext, size: AGENT_MEDIA_MAX_BYTES + 1 }], route)?.kind).toBe('size')
      expect(getAgentMediaIssue([{ ext, size: 100 }], 'openai-chat')?.kind).toBe('model')
    }
  )
  it('honors an explicit list and considers both format and modality', () => {
    expect(getAgentMediaIssue([{ ext: '.MKV', size: 32 }], 'gemini')?.kind).toBe('format')
    expect(getAgentMediaIssue([{ ext: 'WebM', size: 32 }], 'gemini', ['text', 'audio'])?.kind).toBe('model')
    expect(getAgentMediaIssue([{ ext: '.mp3', size: 32 }], 'gemini', [])?.kind).toBe('model')
  })
  it.each(['.glb', 'GLTF'])('treats %s as a spatial attachment without requiring a media model', (ext) => {
    expect(isSpatialModelExtension(ext)).toBe(true)
    expect(getAgentMediaIssue([{ ext, size: 100 }], 'openai-chat')).toBeUndefined()
  })
  it('allows audio on non-Gemini models when gateway ASR is enabled, while keeping video Gemini-only', () => {
    expect(
      getAgentMediaIssue([{ ext: '.mp3', size: 100 }], 'openai-chat', undefined, { allowGatewayAudio: true })
    ).toBeUndefined()
    expect(
      getAgentMediaIssue([{ ext: '.wav', size: 100 }], 'anthropic', undefined, { allowGatewayAudio: true })
    ).toBeUndefined()
    expect(
      getAgentMediaIssue([{ ext: '.mp4', size: 100 }], 'openai-chat', undefined, { allowGatewayAudio: true })
    ).toMatchObject({
      kind: 'model',
      modality: 'video'
    })
  })
})
