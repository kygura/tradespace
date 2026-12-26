import { expect, test } from 'bun:test'
import { connection } from './connection'

const at = new Date(2026, 0, 5, 14, 5).getTime()
const fine = { stateAt: at, stateError: null, stateSlow: false }

test('says one thing: the worst that is true', () => {
  expect(connection(fine)).toEqual({ tone: 'ok', text: 'Up to date' })
  expect(connection({ ...fine, stateSlow: true }, { down: true }).text).toBe('Slow to answer')
  expect(connection(fine, { down: true, slow: true }).text).toBe('Prices aren’t arriving')
  expect(connection(fine, { slow: true })).toEqual({ tone: 'slow', text: 'Slow' })
  expect(connection({ ...fine, stateError: 'database is locked', stateSlow: true })).toEqual({ tone: 'down', text: 'No answer since 14:05' })
})
test('never claims to be up to date before the first read', () => {
  expect(connection({ ...fine, stateAt: null }).text).toBe('Reading…')
  expect(connection({ ...fine, stateAt: null, stateError: 'x' }).text).toBe('No answer yet')
})
