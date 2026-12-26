import { expect, test } from 'bun:test'
import { fits } from './edges'

test('an edge stops while both panels are still of use', () => {
  const page = { width: 1400, height: 800 }
  expect(fits('side', 400, page)).toBe(400)
  expect(fits('side', 10, page)).toBe(260)
  expect(fits('side', 5000, page)).toBe(560)
  expect(fits('dock', 0, page)).toBe(96)
  expect(fits('dock', 5000, page)).toBe(480)
})
