import { describe, expect, test } from 'bun:test'
import { inputText, signedNum, SIGNS, spans, stateRule } from './cycle-board'
import { ON_MAX } from '../../../src/cycle/vector.ts'

const D = 86_400_000
const at = (d: string) => Date.parse(d)

describe('regime board words', () => {
  test('signs and units', () => {
    expect(signedNum(-2724)).toBe('−2,724')
    expect(signedNum(-0.04, 1)).toBe('0')
    expect(inputText(4.53, 'pct')).toBe('+4.5%')
    expect(inputText(-0.15, 'pp')).toBe('−0.15 points')
    expect(inputText(null, 'btc')).toBe('–')
    expect(inputText(15, 'index')).toBe('15')
  })

  test('the rule in words is the rule in the model: one sign of six is allowed, two are not', () => {
    expect(1 / 6).toBeLessThanOrEqual(ON_MAX)
    expect(2 / 6).toBeGreaterThan(ON_MAX)
    expect(stateRule('mild_risk_off')).toContain('at most one stress sign')
    expect(stateRule('strong_risk_on')).toContain('second stress sign')
    expect(Object.keys(SIGNS).length).toBe(6)
  })

  test('spans end where the next begins, and stay in the window', () => {
    const runs = [['2020-01-01', 'a'], ['2020-01-05', 'b'], ['2020-01-09', 'a']] as const
    expect(spans(runs, at('2020-01-03'), at('2020-01-10'))).toEqual([
      { key: 'a', from: at('2020-01-03'), to: at('2020-01-05') },
      { key: 'b', from: at('2020-01-05'), to: at('2020-01-05') + 4 * D },
      { key: 'a', from: at('2020-01-09'), to: at('2020-01-10') },
    ])
  })
})
