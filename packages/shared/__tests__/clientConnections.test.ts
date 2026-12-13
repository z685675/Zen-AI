import { describe, expect, it } from 'vitest'

import { isPublicIPv4Origin, isRoutableApiRequest, isTrustedDirectOrigin } from '../clientConnections'

describe('client connection trust boundaries', () => {
  it.each(['https://47.103.91.113', 'https://8.8.4.4', 'https://47.103.91.113:36843'])(
    'accepts public IP origin %s',
    (origin) => expect(isPublicIPv4Origin(origin)).toBe(true)
  )
  it.each([
    'https://47.103.91.113',
    'https://47.103.91.113:36843',
    'https://direct.925636.xyz',
    'https://direct.925636.xyz:36843',
    'https://nas-1.home.925636.xyz:8443'
  ])('accepts trusted direct origin %s', (origin) => expect(isTrustedDirectOrigin(origin)).toBe(true))
  it.each([
    'http://47.103.91.113',
    'http://direct.925636.xyz:36843',
    'https://47.103.91.113/path',
    'https://direct.925636.xyz:36843/path',
    'https://direct.925636.xyz:443',
    'https://direct.925636.xyz:0',
    'https://direct.925636.xyz:70000',
    'https://127.0.0.1',
    'https://127.0.0.1:36843',
    'https://10.0.0.1',
    'https://100.100.100.200',
    'https://192.168.0.1',
    'https://192.168.124.15:8443',
    'https://198.18.0.1',
    'https://[::1]',
    'https://example.com',
    'https://example.com:36843',
    'https://zenai.925636.xyz',
    'https://zenai.925636.xyz:36843',
    'https://download.925636.xyz',
    'https://direct.925636.xyz.evil.com:36843',
    'https://user@47.103.91.113',
    'https://user@direct.925636.xyz:36843'
  ])('rejects unsafe origin %s', (origin) => expect(isTrustedDirectOrigin(origin)).toBe(false))
  it('includes reference upload, persisted jobs, existing assets and quota but excludes arbitrary URLs', () => {
    for (const path of [
      '/api/image-studio/bootstrap',
      '/api/image-studio/assets',
      '/api/image-studio/jobs',
      '/api/image-studio/jobs/by-submission/123-abc',
      '/api/usage/token/model-daily/turn/state',
      '/v1/web-search',
      '/v1/videos',
      '/v1/videos/vid_123',
      '/v1/videos/vid_123/content'
    ])
      expect(isRoutableApiRequest('https://zenai.925636.xyz' + path, 'POST')).toBe(true)
    expect(isRoutableApiRequest('https://zenai.925636.xyz.evil.com/v1/models')).toBe(false)
    expect(isRoutableApiRequest('https://download.925636.xyz/v1/models')).toBe(false)
    expect(isRoutableApiRequest('https://zenai.925636.xyz/api/option/')).toBe(false)
    expect(isRoutableApiRequest('https://zenai.925636.xyz/v1/web-search', 'GET')).toBe(false)
    expect(isRoutableApiRequest('https://example.org/v1/web-search', 'POST')).toBe(false)
  })
})
