import { describe, expect, test } from 'bun:test'
import { frameGlance } from './frames'

describe('a thesis document at a glance', () => {
  test('takes the first sentences and the levels of the first table', () => {
    const g = frameGlance('## Bias\n\n**Read.** Bitcoin is in its range.\n\n- A close above opens more.\n\n| Level | Price | Why |\n| --- | --- | --- |\n| Range high | 51,100 | Three rejections |\n| Note | soon | not a price |\n| Range low | 47400 | Three bounces |\n')
    expect(g).toEqual({ read: 'Bitcoin is in its range.', levels: [{ name: 'Range high', price: '51,100' }, { name: 'Range low', price: '47,400' }] })
  })
  test('a document with only a list gives its first item, and an empty one gives nothing', () => {
    expect(frameGlance('- Long from the low.\n- Nothing to short.')).toEqual({ read: 'Long from the low.', levels: [] })
    expect(frameGlance('')).toEqual({ read: '', levels: [] })
  })
})
