import { describe, expect, it } from 'vitest'

import {
  isClientConnectionPolicy,
  isPublicIPv4Origin,
  isRoutableApiRequest,
  isTrustedDirectOrigin,
  parseClientConnectionPolicy
} from '../clientConnections'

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
      '/v1/audio/transcribe',
      '/v1/audio/polish',
      '/v1/vision/elements',
      '/v1/videos',
      '/v1/videos/vid_123',
      '/v1/videos/vid_123/content'
    ])
      expect(isRoutableApiRequest('https://zenai.925636.xyz' + path, 'POST')).toBe(true)
    expect(isRoutableApiRequest('https://zenai.925636.xyz/v1/audio/stream', 'GET')).toBe(true)
    expect(isRoutableApiRequest('https://zenai.925636.xyz/v1/audio/stream', 'POST')).toBe(false)
    expect(isRoutableApiRequest('https://zenai.925636.xyz.evil.com/v1/models')).toBe(false)
    expect(isRoutableApiRequest('https://download.925636.xyz/v1/models')).toBe(false)
    expect(isRoutableApiRequest('https://zenai.925636.xyz/api/option/')).toBe(false)
    expect(isRoutableApiRequest('https://zenai.925636.xyz/v1/web-search', 'GET')).toBe(false)
    expect(isRoutableApiRequest('https://zenai.925636.xyz/v1/vision/elements', 'GET')).toBe(false)
    expect(isRoutableApiRequest('https://example.org/v1/web-search', 'POST')).toBe(false)
  })
})

it('preserves the v1.2.0 primary policy, discarding invalid secondary addresses independently', () => {
  const base = {
    schemaVersion: 1,
    version: 4,
    mode: 'auto',
    directOrigin: 'https://direct.925636.xyz:36843',
    fallbackOrigin: 'https://zenai.925636.xyz',
    deploymentId: '1'.repeat(32),
    updatedAt: '2026-12-01T00:00:00Z'
  }
  expect(parseClientConnectionPolicy(base)).toEqual(base)
  for (const secondaryDirectOrigin of ['https://47.103.91.113:36843', 'https://cloud.925636.xyz']) {
    const next = { ...base, secondaryDirectOrigin }
    expect(isClientConnectionPolicy(next)).toBe(true)
    expect(parseClientConnectionPolicy(next)).toEqual(next)
  }
  for (const secondaryDirectOrigin of [
    base.directOrigin,
    base.fallbackOrigin,
    'https://10.0.0.1',
    'https://cloud.925636.xyz:443',
    'https://cloud.925636.xyz/',
    false,
    42
  ]) {
    expect(parseClientConnectionPolicy({ ...base, secondaryDirectOrigin })).toEqual(base)
  }
})
it.each(['GET', 'HEAD'])('routes only single-segment asset IDs for %s', (method) => {
  const root = 'https://zenai.925636.xyz/api/image-studio/assets/'
  const uuid = '2f2c3350-9349-4188-8e36-a0564d46ec7f'
  for (const id of [uuid, 'a'.repeat(64)]) expect(isRoutableApiRequest(root + id, method)).toBe(true)
  for (const id of ['..', '../jobs', '%2e%2e/jobs', 'x/y', '---', uuid + '/x', uuid + '%2fa'])
    expect(isRoutableApiRequest(root + id, method)).toBe(false)
})

it('parses ordered L1 -> L2 -> L3 origins while preserving legacy fields', () => {
  const raw = {
    schemaVersion: 1,
    version: 8,
    mode: 'cloudflare' as const,
    directOrigin: '',
    fallbackOrigin: 'https://zenai.925636.xyz' as const,
    origins: ['https://zenai.925636.xyz', 'https://direct.925636.xyz:36843', 'https://backup.925636.xyz'],
    deploymentId: '1'.repeat(32),
    updatedAt: '2026-12-23T06:30:00Z'
  }
  const parsed = parseClientConnectionPolicy(raw)
  expect(parsed?.origins).toEqual(raw.origins)
  expect(
    parseClientConnectionPolicy({
      ...raw,
      origins: ['https://zenai.925636.xyz', 'https://evil.example.com']
    })?.origins
  ).toBeUndefined()
  expect(
    parseClientConnectionPolicy({
      ...raw,
      origins: ['https://zenai.925636.xyz', 'https://zenai.925636.xyz']
    })?.origins
  ).toBeUndefined()
})
