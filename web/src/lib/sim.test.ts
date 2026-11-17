import { describe, expect, test } from 'bun:test'
import { curveRows, fanRows, legsText, moveRows, pathsOf, returnPct, wireTurns, type BranchConfig, type SimBranch, type SimRun } from './sim'

const config: BranchConfig = {
  startDate: '2025-01-01',
  initialCapitalUsd: 1000,
  allocations: [{ coin: 'USDC', weightPct: 100 }],
  rebalance: 'none',
  schedule: [
    { date: '2025-03-01', until: '2025-04-30', note: 'buy the low', allocations: [{ coin: 'BTC', weightPct: 50, leverage: 3 }, { coin: 'USDC', weightPct: 50 }] },
    { date: '2025-09-15', allocations: [{ coin: 'ETH', weightPct: 100, side: 'short' }] },
  ],
}
const result = {
  equity: [{ ts: 1, value: 1000 }, { ts: 2, value: 1500 }],
  benchmarks: { btc: [{ ts: 1, value: 1000 }, { ts: 2, value: 1100 }], usdc: [{ ts: 1, value: 1000 }] },
  stats: { finalValue: 1500, cagrPct: 0, maxDrawdownPct: 0, vsBtcPct: 0, vsUsdcPct: 0, volPct: 0, sharpe: 0, sortino: 0, calmar: 0, longestDrawdownDays: 0 },
  monthly: [],
  moves: [{ step: 0, date: '2025-04-08', valueUsd: 1000 }],
  warnings: [],
}

describe('sim helpers', () => {
  test('legs and moves read as the server ran them', () => {
    expect(legsText(config.schedule![0]!.allocations)).toBe('50 BTC 3× / 50 USDC')
    expect(moveRows(config, result.moves)).toEqual([
      { when: '2025-04-08', filled: true, valueUsd: 1000, window: 'low of BTC, 2025-03-01 → 2025-04-30', note: 'buy the low', holdings: '50 BTC 3× / 50 USDC' },
      { when: '2025-09-15', filled: false, valueUsd: undefined, window: undefined, note: undefined, holdings: '100 ETH SHORT' },
    ])
  })

  test('curves share one row per day; return is against the starting capital', () => {
    expect(curveRows(result)).toEqual([
      { ts: 1, value: 1000, btc: 1000, usdc: 1000 },
      { ts: 2, value: 1500, btc: 1100, usdc: undefined },
    ])
    expect(returnPct({ name: 'a', config, result, warnings: [] })).toBe(50)
  })

  test('paths skip failed branches; the wire thread drops the drawn runs', () => {
    const ok: SimBranch = { name: 'ok', config, warnings: [] }
    const run: SimRun = { id: 'r', title: 't', assumptions: [], branches: [ok, { ...ok, name: 'bad', error: 'x' }] }
    expect(pathsOf([run])).toEqual([{ name: 'ok', config }])
    expect(wireTurns([{ role: 'user', text: 'a' }, { role: 'assistant', text: 'b', runs: [run], paths: pathsOf([run]) }])).toEqual([
      { role: 'user', text: 'a' },
      { role: 'assistant', text: 'b', paths: [{ name: 'ok', config }] },
    ])
  })
})

test('fan rows pair the bands per day, inner only when present', () => {
  const pt = (v: number) => [{ ts: 1, value: v }]
  expect(fanRows({ median: pt(5), p10: pt(1), p90: pt(9), p25: pt(3), p75: pt(7) })).toEqual([{ ts: 1, median: 5, outer: [1, 9], inner: [3, 7] }])
  expect(fanRows({ median: pt(5), p10: pt(1), p90: pt(9) })).toEqual([{ ts: 1, median: 5, outer: [1, 9] }])
})
