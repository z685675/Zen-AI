import { expect, it } from 'vitest'

import * as access from './access'
it('permanently denies the retired workspace and exposes no unlock operation', () => {
  expect(Object.keys(access)).toEqual(['assertDshPreviewUnlocked'])
  expect(access.assertDshPreviewUnlocked).toThrow('Internal testing is locked')
})
