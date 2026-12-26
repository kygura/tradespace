import { expect, test } from 'bun:test'
import { plainName } from './address'

test('a plain name stands for a page and its settings', () => {
  expect(plainName('#today')).toBe('#/today')
  expect(plainName('#research-ideas--empty--muted--dark')).toBe('#/research/ideas?data=empty&theme=muted&look=dark')
  expect(plainName('#accounts-keys--light')).toBe('#/accounts/keys?look=light')
})
test('a route and a name that is no page are left alone', () => {
  expect(plainName('#/today')).toBeNull()
  expect(plainName('#nowhere')).toBeNull()
  expect(plainName('')).toBeNull()
})
