import fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

vi.unmock('node:os')
vi.unmock('node:fs/promises')

import { transcribeAssistantAudio } from '../assistantAudioTranscription'

const tempDirs: string[] = []

async function makeTempDir() {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'zen-asr-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })))
})

describe('transcribeAssistantAudio', () => {
  it('uploads an authorized audio file to /v1/audio/transcribe and returns structured text', async () => {
    const ws = await makeTempDir()
    const audioPath = path.join(ws, 'meeting.mp3')
    await fs.writeFile(audioPath, Buffer.from('ID3-fake-mp3-bytes'))

    const fetcher = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          text: '本次会议确认下周五发版',
          language: 'zh',
          duration: 12.4,
          model: 'FunAudioLLM/SenseVoiceSmall',
          segments: [{ start: 0, end: 12.4, text: '本次会议确认下周五发版' }]
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    )

    const result = await transcribeAssistantAudio(
      { file_path: 'meeting.mp3', language: 'zh' },
      [ws],
      { baseURL: 'https://api.example.com/v1', apiKey: 'sk-test-token' },
      undefined,
      fetcher
    )

    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(fetcher.mock.calls[0]?.[0]).toBe('https://api.example.com/v1/audio/transcribe')
    expect(result).toMatchObject({
      status: 'ok',
      file: 'meeting.mp3',
      model: 'FunAudioLLM/SenseVoiceSmall',
      text: '本次会议确认下周五发版'
    })
  })

  it('rejects paths outside authorized roots and unsupported formats', async () => {
    const ws = await makeTempDir()
    const outside = await makeTempDir()
    const outsideFile = path.join(outside, 'secret.mp3')
    await fs.writeFile(outsideFile, Buffer.from('abc'))

    await expect(
      transcribeAssistantAudio({ file_path: outsideFile }, [ws], { baseURL: 'https://api.example.com', apiKey: 'sk-1' })
    ).rejects.toThrow('outside authorized folders')

    const txtFile = path.join(ws, 'note.txt')
    await fs.writeFile(txtFile, 'hello')
    await expect(
      transcribeAssistantAudio({ file_path: txtFile }, [ws], { baseURL: 'https://api.example.com', apiKey: 'sk-1' })
    ).rejects.toThrow('Unsupported audio format')
  })

  it('surfaces a clear message when gateway ASR is not configured', async () => {
    const ws = await makeTempDir()
    const wav = path.join(ws, 'clip.wav')
    await fs.writeFile(wav, Buffer.from('RIFFxxxx'))
    const fetcher = vi
      .fn()
      .mockResolvedValue(
        new Response(JSON.stringify({ error: { code: 'audio_transcription_disabled' } }), { status: 503 })
      )

    await expect(
      transcribeAssistantAudio(
        { file_path: wav },
        [ws],
        { baseURL: 'https://api.example.com', apiKey: 'sk-1' },
        undefined,
        fetcher
      )
    ).rejects.toThrow('Voice Transcription')
  })
})
