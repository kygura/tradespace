import { describe, expect, test } from 'bun:test'
import { sortBoard, type Board } from './board'

type Row = Record<string, unknown>
const step = (id: string, title: string, over: Row = {}) => ({ id, title, status: 'active', step: { do: {}, wait_days: 0 }, checks: [{ id: 'c1', text: 'raw' }], options: [], ...over })
const plan = (id: string, over: Row = {}, options: Row[] = []) => ({
  goal: { id }, plan: { coin: 'ETH', side: 'long', timeframe: '1d', state: 'running', startedAt: '2030-01-01', thesisNode: 'n1', positionId: null, ...over }, due: [],
  nodes: [{ id: 'n1', options, checks: [] }, step('n2', 'Start', { step: { do: {}, wait_days: 0, ran: {} }, status: 'met' }), step('n3', 'Protect')],
  plain: { does: { n3: 'Move the stop to the entry' }, checks: { 'n3.c1': 'the trade is over 5% up' } },
})
const setup = (id: string, over: Row = {}) => ({ id, coin: 'BTC', side: 'short', timeframe: '1h', state: 'logged', entries: [10], stop: 12, targets: [], createdAt: '2030-01-02', ...over })
const wait = (id: string, positionId: string) => ({ id, positionId, words: 'w', when: 'x' })
const board = (o: Row): Board => ({ at: '', views: [{ frame: 'htf' }, { frame: 'ltf' }], setups: [], plans: [], drafts: [], waiting: [], ...o }) as unknown as Board
const keys = (rows: readonly { key: string }[]) => rows.map((r) => r.key)

describe('the Setups page', () => {
  test('puts each setup under the view of its chart, and one with no chart under neither', () => {
    const b = sortBoard(board({ setups: [setup('a'), setup('b', { timeframe: '4h' }), setup('c', { timeframe: null })], plans: [plan('p')] }))
    expect(keys(b.views[0]!.rows).sort()).toEqual(['b', 'p'])
    expect(keys(b.views[1]!.rows)).toEqual(['a'])
    expect(keys(b.loose)).toEqual(['c'])
  })
  test('needing the owner comes first, then what is in the trade, waiting, suggested; ended ones apart', () => {
    const b = sortBoard(board({
      plans: [plan('waits'), plan('held', { positionId: 'x' }), plan('asks', {}, [{ id: 'o', text: 'Run it longer.', chosen: false }]), plan('done', { state: 'ended', why: 'Its last day passed.' })],
      drafts: [{ id: 'draft-htf-1', frame: 'htf', at: '2030', goal: plan('draft-htf-1') }],
    }))
    expect(keys(b.views[0]!.rows)).toEqual(['asks', 'held', 'waits', 'draft-htf-1'])
    expect(b.views[0]!.rows[0]).toMatchObject({ next: 'Claude suggests: Run it longer.', step: 'Step 2 of 2' })
    expect(b.views[0]!.rows[2]!.next).toBe('Move the stop to the entry, when the trade is over 5% up.')
    expect(b.over).toMatchObject([{ key: 'done', next: 'Its last day passed.' }])
  })
  test('a waiting instruction sits with the plan that holds its trade, else by itself', () => {
    const b = sortBoard(board({ plans: [plan('held', { positionId: 'x' }), plan('over', { positionId: 'y', state: 'ended' })], waiting: [wait('w1', 'x'), wait('w2', 'y'), wait('w3', 'z')] }))
    expect(keys(b.views[0]!.rows)).toEqual(['held'])
    expect(b.views[0]!.rows[0]!.waiting.map((w) => w.id)).toEqual(['w1'])
    expect(b.alone.map((w) => w.id)).toEqual(['w2', 'w3'])
  })
  test('a setup from the inbox shows once, though the scan sized it too', () => {
    const sized = [{ ...setup('log-1'), at: '2030', setup: 'inbox_a', entry: 10 }, { ...setup('log-2'), at: '2030', setup: 'range', entry: 10, trigger: 'came back' }] as unknown as Parameters<typeof sortBoard>[1]
    expect(keys(sortBoard(board({ setups: [setup('a')] }), sized).views[1]!.rows).sort()).toEqual(['a', 'log-2'])
  })
})
