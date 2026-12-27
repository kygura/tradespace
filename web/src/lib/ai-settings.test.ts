import { expect, test } from 'bun:test'
import { aiNow } from './ai-settings'

test('says who answers with what the server has', () => {
  expect(aiNow({ choice: 'auto', api: true, routine: true })).toBe('The API answers, and the routine when its credits run out.')
  expect(aiNow({ choice: 'auto', api: true, routine: false })).toContain('no fallback')
  expect(aiNow({ choice: 'auto', api: false, routine: true })).toContain('no API key, so the routine answers')
  expect(aiNow({ choice: 'auto', api: false, routine: false })).toContain('are off')
  expect(aiNow({ choice: 'api', api: false, routine: true })).toContain('are off')
  expect(aiNow({ choice: 'routine', api: true, routine: false })).toContain('are off')
  expect(aiNow({ choice: 'routine', api: true, routine: true })).toStartWith('The routine answers')
})
