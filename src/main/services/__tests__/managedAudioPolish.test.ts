import { describe, expect, it, vi } from 'vitest'

import { polishManagedAudio } from '../managedAudioPolish'

describe('polishManagedAudio', () => {
  it('skips short utterances (< 10 non-whitespace chars) without network calls', async () => {
    const fetcher = vi.fn()
    const res = await polishManagedAudio(
      {
        baseURL: 'https://zenai.925636.xyz/v1',
        apiKey: 'sk-test-key',
        text: '好的，继续吧',
        language: 'zh'
      },
      { fetcher: fetcher as never }
    )
    expect(res).toEqual({
      status: 'ok',
      text: '好的，继续吧',
      polished: false,
      skipped: true
    })
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('rejects non-managed API hosts', async () => {
    const fetcher = vi.fn()
    const res = await polishManagedAudio(
      {
        baseURL: 'https://evil.example.com/v1',
        apiKey: 'sk-test-key',
        text: '那个就是明天不对后天三点开会讨论新功能方案',
        language: 'zh'
      },
      { fetcher: fetcher as never }
    )
    expect(res.status).toBe('invalid')
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('returns polished transcript from managed /v1/audio/polish', async () => {
    const fetcher = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          text: '后天三点开会讨论新功能方案。',
          original_text: '那个就是明天不对后天三点开会讨论新功能方案',
          polished: true,
          skipped: false,
          model: 'glm-4-flash-250414',
          duration_ms: 420
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    )
    const res = await polishManagedAudio(
      {
        baseURL: 'https://zenai.925636.xyz/v1',
        apiKey: 'sk-test-key',
        text: '那个就是明天不对后天三点开会讨论新功能方案',
        language: 'zh'
      },
      { fetcher: fetcher as never }
    )
    expect(res).toEqual({
      status: 'ok',
      text: '后天三点开会讨论新功能方案。',
      polished: true,
      skipped: false,
      model: 'glm-4-flash-250414',
      durationMs: 420
    })
    expect(fetcher).toHaveBeenCalledWith(
      'https://zenai.925636.xyz/v1/audio/polish',
      expect.objectContaining({
        method: 'POST',
        redirect: 'error',
        credentials: 'omit'
      })
    )
  })

  it('maps audio_polish_disabled to cacheUnavailable=true', async () => {
    const fetcher = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          error: { code: 'audio_polish_disabled', message: 'Gateway audio polish is disabled' }
        }),
        { status: 503, headers: { 'Content-Type': 'application/json' } }
      )
    )
    const res = await polishManagedAudio(
      {
        baseURL: 'https://zenai.925636.xyz/v1',
        apiKey: 'sk-test-key',
        text: '那个就是明天不对后天三点开会讨论新功能方案',
        language: 'zh'
      },
      { fetcher: fetcher as never }
    )
    expect(res).toMatchObject({
      status: 'disabled',
      cacheUnavailable: true
    })
  })
})
