import { expect, test } from 'bun:test'
import { say, saidNow } from './said'

test('one quiet notice at a time, and it goes by itself', async () => {
  say('Copied', 5)
  say('Plan deleted', 15)
  await new Promise((r) => setTimeout(r, 9))
  expect(saidNow()).toBe('Plan deleted')
  await new Promise((r) => setTimeout(r, 15))
  expect(saidNow()).toBe('')
})
