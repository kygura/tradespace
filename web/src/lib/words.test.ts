import { describe, expect, test } from 'bun:test'
import { plainWords, sizeWords } from './words'

describe('the desk’s shorthand in plain words', () => {
  test('a side', () => {
    expect(plainWords('BIAS flat. Wait for the edges.')).toBe('No side. Wait for the edges.')
    expect(plainWords('Bias: long above 47,400.')).toBe('Long above 47,400.')
  })
  test('a size', () => {
    expect(plainWords('Risk ×0.56 until the close')).toBe('Size at 56% of normal until the close')
    expect(sizeWords(0.5)).toBe('Size at 50% of normal')
    expect(sizeWords(1)).toBe('Normal size')
  })
  test('where it is wrong', () => {
    expect(plainWords('Invalidation below 47,400')).toBe('Wrong below 47,400')
    expect(plainWords('BIAS short, invalidation 51,100')).toBe('Short, wrong above 51,100')
    expect(plainWords('Invalidation', 'long')).toBe('Wrong below')
    expect(plainWords('Invalidation', null)).toBe('Wrong past')
  })
  test('leaves ordinary words alone', () => {
    const s = 'Longs carry the risk here; a daily close decides.'
    expect(plainWords(s)).toBe(s)
  })
})
