import { describe, expect, test } from 'bun:test'
import { keyAction } from './keys'

const page = { typing: false, dialog: false }

describe('keys', () => {
  test('open Find, the pages, a plan, the last coin and the list', () => {
    expect(keyAction({ key: 'k', ctrlKey: true }, page)).toEqual({ do: 'find' })
    expect(keyAction({ key: 'K', metaKey: true }, page)).toEqual({ do: 'find' })
    expect(keyAction({ key: '3' }, page)).toEqual({ do: 'page', n: 3 })
    expect(keyAction({ key: 'n' }, page)).toEqual({ do: 'plan' })
    expect(keyAction({ key: '?' }, page)).toEqual({ do: 'help' })
    expect(keyAction({ key: 'º', code: 'Backquote' }, page)).toEqual({ do: 'last-coin' })
  })
  test('do nothing while typing, but Ctrl K still opens Find', () => {
    const typing = { typing: true, dialog: false }
    for (const key of ['1', 'n', '?', '`']) expect(keyAction({ key }, typing)).toBeNull()
    expect(keyAction({ key: 'k', ctrlKey: true }, typing)).toEqual({ do: 'find' })
  })
  test('do nothing under a dialog, while held down, or with the browser’s own keys', () => {
    expect(keyAction({ key: 'k', ctrlKey: true }, { typing: false, dialog: true })).toBeNull()
    expect(keyAction({ key: 'n', repeat: true }, page)).toBeNull()
    expect(keyAction({ key: 'n', ctrlKey: true }, page)).toBeNull()
    expect(keyAction({ key: '1', altKey: true }, page)).toBeNull()
    expect(keyAction({ key: '6' }, page)).toBeNull()
  })
})
