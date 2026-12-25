import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { LOOK_KEY, lookOf, schemeOf } from './look'

describe('look', () => {
  test('the old themes, junk and nothing follow the device', () => {
    for (const v of ['hyperdash', 'tradexyz', 'desk', 'x', '', null, undefined]) expect(lookOf(v)).toBe('device')
    expect(lookOf('dark')).toBe('dark')
    expect(lookOf('light')).toBe('light')
  })
  test('only Device asks the device', () => {
    expect(schemeOf('device', true)).toBe('dark')
    expect(schemeOf('device', false)).toBe('light')
    expect(schemeOf('dark', false)).toBe('dark')
    expect(schemeOf('light', true)).toBe('light')
  })
  test('the page reads the same key before it paints', () => {
    expect(readFileSync(join(import.meta.dir, '../../index.html'), 'utf8')).toContain(`localStorage.getItem('${LOOK_KEY}')`)
  })
})
