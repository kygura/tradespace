import { describe, expect, test } from 'bun:test'
import { dataWords, glassnodeWords, sortBoard, type Board, type Sorted } from './board'

type Row = Record<string, unknown>
const step = (id: string, title: string, over: Row = {}) => ({ id, title, status: 'active', step: { do: {}, wait_days: 0 }, checks: [{ id: 'c1', text: 'raw' }], options: [], ...over })
const plan = (id: string, over: Row = {}, options: Row[] = []) => ({
  goal: { id }, plan: { coin: 'ETH', side: 'long', timeframe: '1d', state: 'running', startedAt: '2030-01-01', thesisNode: 'n1', positionId: null, ...over }, due: [],
  nodes: [{ id: 'n1', options, checks: [] }, step('n2', 'Start', { step: { do: {}, wait_days: 0, ran: {} }, status: 'met' }), step('n3', 'Protect')],
  plain: { does: { n3: 'Move the stop to the entry' }, checks: { 'n3.c1': 'the trade is over 5% up' } },
})
const setup = (id: string, over: Row = {}) => ({ id, coin: 'BTC', side: 'short', timeframe: '1h', state: 'logged', entries: [10], stop: 12, targets: [], createdAt: '2030-01-02', ...over })
const wait = (id: string, positionId: string) => ({ id, positionId, coin: 'ETH', words: 'w', when: 'x' })
const board = (o: Row): Board => ({ at: '', views: [], assets: [], setups: [], plans: [], drafts: [], waiting: [], ...o }) as unknown as Board
const on = (b: Sorted, coin: string) => b.assets.find((a) => a.coin === coin)!
const keys = (rows: readonly { key: string }[]) => rows.map((r) => r.key)

describe('the Plans page', () => {
  test('puts each setup under its coin and the view of its chart, and one with no chart under neither', () => {
    const b = sortBoard(board({ setups: [setup('a'), setup('b', { timeframe: '4h' }), setup('c', { timeframe: null })], plans: [plan('p')] }))
    const [eth, btc] = [on(b, 'ETH'), on(b, 'BTC')]
    expect([keys(eth.views[0]!.rows), keys(btc.views[0]!.rows), keys(btc.views[1]!.rows), keys(btc.loose)]).toEqual([['p'], ['b'], ['a'], ['c']])
  })
  test('needing the owner comes first, then what is in the trade, waiting, suggested; ended ones apart', () => {
    const b = sortBoard(board({
      plans: [plan('waits'), plan('held', { positionId: 'x' }), plan('asks', {}, [{ id: 'o', text: 'Run it longer.', chosen: false }]), plan('done', { state: 'ended', why: 'Its last day passed.' })],
      drafts: [{ id: 'draft-htf-1', frame: 'htf', at: '2030', goal: plan('draft-htf-1') }],
    }))
    const { rows } = on(b, 'ETH').views[0]!
    expect(keys(rows)).toEqual(['asks', 'held', 'waits', 'draft-htf-1'])
    expect(rows[0]).toMatchObject({ next: 'Claude suggests: Run it longer.', step: 'Step 2 of 2' })
    expect(rows[2]!.next).toBe('Move the stop to the entry, when the trade is over 5% up.')
    expect(b.over).toMatchObject([{ key: 'done', next: 'Its last day passed.' }])
  })
  test('a waiting instruction sits with the plan that holds its trade, else by itself', () => {
    const b = sortBoard(board({ plans: [plan('held', { positionId: 'x' }), plan('over', { positionId: 'y', state: 'ended' })], waiting: [wait('w1', 'x'), wait('w2', 'y'), wait('w3', 'z')] }))
    const { rows } = on(b, 'ETH').views[0]!
    expect(keys(rows)).toEqual(['held'])
    expect(rows[0]!.waiting.map((w) => w.id)).toEqual(['w1'])
    expect(on(b, 'ETH').alone.map((w) => w.id)).toEqual(['w2', 'w3'])
  })
  test('a setup from the inbox shows once, though the scan sized it too', () => {
    const sized = [{ ...setup('log-1'), at: '2030', setup: 'inbox_a', entry: 10 }, { ...setup('log-2'), at: '2030', setup: 'range', entry: 10, trigger: 'came back' }] as unknown as Parameters<typeof sortBoard>[1]
    expect(keys(sortBoard(board({ setups: [setup('a')] }), sized).assets[0]!.views[1]!.rows).sort()).toEqual(['a', 'log-2'])
  })
  test('a coin with something for the owner comes first; one with only a narrative is kept apart', () => {
    const info = (coin: string) => ({ coin, views: { htf: null, ltf: null }, research: { htf: null, ltf: null }, narratives: [], thesis: null, trade: null })
    const b = sortBoard(board({ assets: ['BTC', 'ETH', 'HYPE'].map(info), setups: [setup('a')], plans: [plan('asks', {}, [{ id: 'o', text: 'Run it longer.', chosen: false }])] }))
    expect(b.assets.map((a) => a.coin)).toEqual(['BTC', 'ETH'])
    expect(b.quiet.map((a) => a.coin)).toEqual(['HYPE'])
  })
  test('plans that would open while another has the coin say what they wait for, whichever way they go; the one in it does not', () => {
    const opens = (id: string, over: Row = {}) => ({ ...plan(id, over), nodes: [{ id: 'n1', options: [], checks: [] }, step('n2', 'Start', { step: { do: { act: 'open' }, wait_days: 0 } })] })
    const trade = { side: 'long', positionId: 'x', plan: { id: 'in', title: 'Buy the low' } }
    const assets = [{ coin: 'ETH', views: { htf: null, ltf: null }, research: { htf: null, ltf: null }, narratives: [{ slug: 'hot-jobs', title: 'Jobs come in hot', ifYes: 'down', by: null, open: true }], thesis: null, trade }]
    const { rows } = on(sortBoard(board({ assets, plans: [plan('in', { positionId: 'x' }), opens('up'), opens('down', { side: 'short', narratives: ['hot-jobs', 'gone-one'] })] })), 'ETH').views[0]!
    expect(rows.map((r) => [r.key, r.held]).sort()).toEqual([['down', 'Waits for “Buy the low” to be out of its trade.'], ['in', undefined], ['up', 'Waits for “Buy the low” to be out of its trade.']])
    expect(rows.find((r) => r.key === 'down')!.from).toEqual(['Jobs come in hot', 'gone one'])
  })
})

test('the measurements in words: longs and shorts alike, and only what was read', () => {
  const d = (o: Row) => ({ px: 100, range: null, trend: null, funding: null, oi: null, oiDay: null, forced: null, gaps: [], at: '', ...o }) as unknown as Parameters<typeof dataWords>[0]
  const month = { lo: 0, hi: 100 }
  expect(dataWords(d({ px: null }))).toBe('')
  expect(dataWords(d({ px: 90, range: { day: month, week: month, month }, trend: { '4h': 'up', '1d': 'up' }, funding: 4, oiDay: 2, forced: { longs: 80, shorts: null, at: '' } }))).toBe('Price 90, near the top of its 30-day range. Up on the daily and the 4h. Longs pay 4.0% a year. Open positions up 2.0% in a day. Estimated liquidations: longs near 80.')
  expect(dataWords(d({ px: 10, range: { day: month, week: month, month }, trend: { '4h': 'sideways', '1d': 'down' }, funding: -4, oiDay: -2, forced: { longs: null, shorts: 20, at: '' } }))).toBe('Price 10, near the bottom of its 30-day range. Down on the daily, sideways on the 4h. Shorts pay 4.0% a year. Open positions down 2.0% in a day. Estimated liquidations: shorts near 20.')
})

test('the Glassnode read: current, old, and when its page can’t be read', () => {
  const g = (o: Row) => ({ source: 'glassnode', doc: { week: 'Week 7, 2030', dataAsOf: 'd', call: 'Neutral.' }, ageMin: 1, stale: false, looked: null, unread: null, ...o }) as unknown as Parameters<typeof glassnodeWords>[0]
  const say = (o: Row) => glassnodeWords(g(o), () => 'Feb 12', () => '5 h ago')
  const unread = { why: 'x', since: 's' }
  expect(say({})).toEqual({ read: 'Neutral.', note: 'Week 7, Feb 12.' })
  expect(say({ stale: true, unread }).note).toBe('Week 7, Feb 12. The next report is due. The Notion page couldn’t be read, starting 5 h ago. This is the last copy.')
  expect([say({ doc: null, stale: true }), say({ doc: null, stale: true, unread })]).toEqual([{ read: 'No report read yet.', note: null }, { read: 'No report read yet.', note: 'The Notion page couldn’t be read, starting 5 h ago.' }])
})
