import { describe, expect, it } from 'vitest'

import { isVideoEndpointModel } from '../videoGeneration'

describe('video model fallback', () => {
  it.each(['wan3.0-video', 'wan3.0-video-prime', 'minimax-h3', 'MiniMax-H3-max'])('includes %s', (id) => {
    expect(isVideoEndpointModel({ id })).toBe(true)
  })

  it.each(['wan2.6-image', 'wan2.7-image', 'MiniMax-M2.7', 'MiniMax-M3', 'MiniMax-M4'])('excludes %s', (id) => {
    expect(isVideoEndpointModel({ id })).toBe(false)
  })
})
