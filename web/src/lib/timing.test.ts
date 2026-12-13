// The desk's timing helpers (web/src/lib/timing.ts, docs/timing-spec.md section 5).
import { describe, expect, test } from 'bun:test'
import { calLabel, calibrationRows, forcedRows, pressureLine, timedSetups, topPressure, unbackedLine, verdictCalls, verdictOutcome, type ForcedFlow, type ManualSetup, type VerdictRow } from './timing'

const flow = (coin: string, over: Partial<ForcedFlow> = {}): ForcedFlow => ({ coin, trappedSide: 'none', crowding: 0, pressure: [], breaking: false, evidence: [], window: '1h', at: '2026-12-08T00:00:00.000Z', crowdingSrc: [], proof: [], ...over })

describe('trapped side', () => {
  test('the three nearest pressure items by ATR, then the ones without a distance', () => {
    const f = flow('BTC', {
      pressure: [
        { kind: 'funding_cost', side: 'long', note: '', src: [] },
        { kind: 'liq_cluster', side: 'long', level: 101, distanceAtr: -2.4, note: '', src: [] },
        { kind: 'stop_pool', side: 'long', level: 105.2, distanceAtr: 0.8, note: '', src: [] },
        { kind: 'oi_build_at_level', side: 'long', level: 103, distanceAtr: 1.1, note: '', src: [] },
      ],
    })
    expect(topPressure(f).map((p) => p.kind)).toEqual(['stop_pool', 'oi_build_at_level', 'liq_cluster'])
    expect(pressureLine(f.pressure[2]!)).toBe('stop pool 105.2 (0.8 ATR), longs out')
    expect(pressureLine(f.pressure[0]!)).toBe('funding cost, longs out')
  })
  test('trapped and breaking coins first', () => {
    const v = { at: null, coins: { ETH: flow('ETH'), BTC: flow('BTC', { trappedSide: 'long', crowding: 0.4 }), SOL: flow('SOL', { trappedSide: 'short', crowding: 0.2, breaking: true }) } }
    expect(forcedRows(v).map((f) => f.coin)).toEqual(['SOL', 'BTC', 'ETH'])
    expect(forcedRows(null)).toEqual([])
  })
})

describe('setups and verdicts', () => {
  test('only setups with timing, live first', () => {
    const s = (id: string, state: string, timing: ManualSetup['timing'], createdAt: string) => ({ id, state, timing, createdAt }) as ManualSetup
    const rows = timedSetups([
      s('a', 'fired', { checks: [], forced: true }, '2026-12-08T10:00:00Z'),
      s('b', 'armed', { checks: [], forced: true }, '2026-12-07T10:00:00Z'),
      s('c', 'armed', null, '2026-12-08T11:00:00Z'),
    ])
    expect(rows.map((x) => x.id)).toEqual(['b', 'a'])
  })
  test('the read names the lines whose numbers had no source', () => {
    const r = (unbacked: unknown) => ({ read: unbacked === undefined ? null : { unbacked } }) as unknown as ManualSetup
    expect(unbackedLine(r(undefined))).toBeNull()
    expect(unbackedLine(r([]))).toBeNull()
    expect(unbackedLine(r([{ line: 'evidence 2', numbers: ['$1.2B', '14%'] }]))).toBe('No source for: evidence 2 ($1.2B, 14%)')
  })
  test('outcome as calibration counts it; passes left out of the calls', () => {
    const v = (id: string, verdict: string, first: string | null, kill: number | null = 90) =>
      ({ id, verdict, at: `2026-12-0${id}T00:00:00Z`, kill, grade: first ? { touch: { first } } : null }) as unknown as VerdictRow
    expect(verdictOutcome(v('1', 'take', 'target'))).toBe('target')
    expect(verdictOutcome(v('1', 'take', 'none'))).toBe('neither')
    expect(verdictOutcome(v('1', 'take', null))).toBe('not graded')
    expect(verdictOutcome(v('1', 'pass', null, null))).toBe('no kill')
    expect(verdictCalls([v('1', 'take', 'kill'), v('2', 'pass', null), v('3', 'watch', 'open')]).map((x) => x.id)).toEqual(['3', '1'])
  })
  test('calibration rows: setup and side first, empty groups dropped', () => {
    const g = (by: string, group: string, n: number) => ({ by, group, n }) as never
    const r = { windows: [{ days: 90, groups: [g('side', 'long', 30), g('setup_side', 'level_sweep long', 30), g('forced', 'forced', 0)] }] } as never
    expect(calibrationRows(r).map((x) => calLabel(x))).toEqual(['level sweep long', 'side: long'])
    expect(calLabel({ by: 'against_consensus', group: 'true' })).toBe('against the crowd: yes')
  })
})
