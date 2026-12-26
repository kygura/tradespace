import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { LOOK_KEY, lookOf, schemeOf, THEME_KEY, themeOf, THEMES } from './look'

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
  test('a saved theme comes back, and anything else is HyperDash', () => {
    for (const t of THEMES) expect(themeOf(t.value)).toBe(t.value)
    for (const v of ['x', '', null, undefined]) expect(themeOf(v)).toBe('hyperdash')
  })
  test('a theme saved before the two choices were split still counts, and Desk is Muted', () => {
    expect(themeOf(null, 'tradexyz')).toBe('tradexyz')
    expect(themeOf(null, 'desk')).toBe('muted')
    expect(themeOf(null, 'light')).toBe('hyperdash')
    expect(themeOf('hyperdash', 'desk')).toBe('hyperdash')
  })
  test('the page reads the same keys and themes before it paints', () => {
    const html = readFileSync(join(import.meta.dir, '../../index.html'), 'utf8')
    expect(html).toContain(`localStorage.getItem('${LOOK_KEY}')`)
    expect(html).toContain(`localStorage.getItem('${THEME_KEY}')`)
    for (const t of THEMES.slice(1)) expect(html).toContain(`'${t.value}'`)
  })
})
