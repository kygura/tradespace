// The made-up desk. Every name, price, balance and trade here is invented. Typed against the server's own shapes, so a
// change there fails the typecheck here; the journal's figures come from its real engine.
import { buildBoard } from '../../src/cycle/board.ts'
import { computeHistory } from '../../src/cycle/index.ts'
import { checkerScore } from '../../src/desk/plan.ts'
import type { AssetInfo, Board, DraftView } from '../src/lib/board'
import type { AskView } from '../src/lib/asks'
import type { DeskAnswer, SayAnswer, Standing } from '../src/lib/say'
import type { ClosePreview, ExitsPreview, RunningView, TrailPreview } from '../src/lib/orders'
import { calibrationReport } from '../../src/verdicts/calibration.ts'
import { computeRows, computeStats, type Trade } from '../../src/journal/engine.ts'
import type { BriefingFeed } from '../src/lib/coming'
import type { Account, AcctId } from '../../src/journal/firms.ts'
import { LIMITS_DEFAULT } from '../../src/journal/limits.ts'
import { checkPlan } from '../../src/journal/plan.ts'
import type { AgentActivity, AgentKeyView, CasesView, CaseView, ChartLevelsView, EvalFeed, FrameView, GoalChatTurn, GoalIndexRow, GoalView, IntelFeed, ProprProposal, RadarSignal, RadarSignalsView, SetupEntry, VerdictsView } from '../src/lib/api'
import type { SetupRow, SetupState } from '../src/lib/setups'
import type { CalendarOption, CalendarRun } from '../src/lib/calendar'
import type { Pt, SimResult, SimRun } from '../src/lib/sim'
import type { LiquidityResult, LiquidityRun } from '../src/lib/liquidity'
import type { LedgerClaim, ThesisListItem, ThesisMemory } from '../src/lib/thesis'
import type { ForcedView, ManualSetup, VerdictRow } from '../src/lib/timing'
import type { DeskState, Plan, PlanBody, ResearchFeed, TodayFeed } from '../src/lib/types'
import { MARK, price } from './hyperliquid'
import type { Scenario } from './scenario'

const NOW = Date.now()
const H = 3_600_000
const D = 24 * H
/** What the firm answers for an account it won't show: a request line and codes. None of it may reach a page. */
const RAW_ACCOUNT = 'GET /accounts/urn:demo-account:0000/positions 403 10010 forbidden'
const ago = (ms: number) => new Date(NOW - ms).toISOString()
const ahead = (ms: number) => new Date(NOW + ms).toISOString()
const day = (ms: number) => ago(ms).slice(0, 10)
const id = (s: string) => `demo-${s}`
/** The desk's name for the first Propr account: the firm and the end of its id. */
const ONE = 'propr-mo-propr'
const sig = (n: number) => Number(n.toPrecision(5))
const at = (coin: string, pct: number) => sig((MARK[coin] ?? 10) * (1 + pct / 100))
const src = (raw: number | string | null = 1) => ({ source: 'made-up reading', venue: 'hyperliquid', at: ago(10 * 60_000), raw })

// ---------- the journal ----------

const accounts: Record<AcctId, Account> = {
  propr: { size: 10_000, plan: 'classic', split: 80, stage: 'eval', since: null },
  breakout: { size: 10_000, plan: 'pro', split: 80, stage: 'eval', since: null },
}

const trade = (n: number, t: Partial<Trade> & Pick<Trade, 'pair' | 'side' | 'entry' | 'stop'>): Trade => ({
  id: id(`trade-${n}`), account: 'propr', order: 'limit', target: null, risk_pct: 0.5, leverage: 5, status: 'closed', exit: null, result_pct: null,
  opened: null, closed: null, source: 'manual', propr_key: null, line: '', note: '', gate: null, ...t,
})

function trades(): Trade[] {
  const coins = ['BTC', 'ETH', 'SOL', 'HYPE', 'LINK']
  const out: Trade[] = Array.from({ length: 22 }, (_, i) => {
    const pair = coins[i % coins.length]!
    const side = i % 3 === 0 ? 'short' : 'long'
    const s = side === 'long' ? 1 : -1
    const entry = at(pair, (i % 7) - 4)
    const stop = sig(entry * (1 - s * 0.012))
    const target = sig(entry * (1 + s * 0.03))
    const win = [0, 1, 4, 6, 9, 11, 12, 15, 18, 20].includes(i)
    const opened = NOW - (3 + i * 2.4) * D
    return trade(i, {
      pair, side, entry, stop, target, account: i % 4 === 0 ? 'breakout' : 'propr', risk_pct: 0.25 + (i % 3) * 0.1,
      exit: win ? (i % 2 ? target : sig(entry * (1 + s * 0.018))) : stop,
      opened: new Date(opened).toISOString(), closed: new Date(opened + (3 + (i % 5) * 6) * H).toISOString(),
      note: i % 4 === 0 ? 'Took the retest after the sweep of the range low.' : '',
      gate: i === 5 ? { verdict: 'block', reasons: ['Reward to risk is under 2.'], override: true, by: 'app', checked_at: new Date(opened).toISOString(), regime: null } : null,
    })
  })
  out.push(
    trade(30, { pair: 'BTC', side: 'long', entry: at('BTC', -1), stop: at('BTC', -2.4), target: at('BTC', 3), status: 'open', risk_pct: 0.4, opened: ago(9 * H), note: 'Range low held twice.', source: 'propr', propr_key: id('position-btc'), propr_account: id('propr') }),
    trade(31, { pair: 'ETH', side: 'short', entry: at('ETH', 1.5), stop: at('ETH', 3), target: at('ETH', -3), status: 'open', risk_pct: 0.3, opened: ago(28 * H), account: 'breakout' }),
    trade(32, { pair: 'SOL', side: 'long', entry: at('SOL', -3), stop: at('SOL', -5), target: at('SOL', 4), status: 'planned', risk_pct: 0.35, opened: ago(3 * H) }),
    trade(33, { pair: 'HYPE', side: 'long', entry: at('HYPE', 0), stop: at('HYPE', -1), target: at('HYPE', 1), status: 'blocked', opened: ago(30 * H), gate: { verdict: 'block', reasons: ['Its stop would take your day past −1.5%.'], override: false, by: 'app', checked_at: ago(30 * H), regime: null } }),
  )
  return out
}

function deskState(empty: boolean, old = false): DeskState {
  const readAt = old ? ago(5 * D) : ago(4 * 60_000)
  const j = { accounts, trades: empty ? [] : trades(), payouts: empty ? [] : [{ id: id('payout-1'), date: day(20 * D), account: 'breakout' as const, net_usd: 120, note: 'First payout' }] }
  const rows = computeRows(j, LIMITS_DEFAULT)
  const live = empty ? null : { readAt, accountId: id('propr'), startingBalance: 10_000, balance: 10_180, equity: 10_195, dayStartBalance: 10_160, openRiskUsd: 40, unprotected: [], firmLeverage: null }
  const stats = computeStats(j, rows, LIMITS_DEFAULT, NOW, old ? null : live)
  const plans: Plan[] = []
  if (!empty) {
    const body: PlanBody = { account: 'propr', pair: 'SOL', side: 'long', ladder: [{ price: at('SOL', -2), size: 3 }, { price: at('SOL', -3), size: 3 }], stop: at('SOL', -5), target: at('SOL', 5) }
    plans.push(
      {
        ...body, id: id('plan-1'), status: 'draft', created: ago(2 * H), note: 'Wait for the sweep of the weekly low.', trade_id: null, checks: check(body, rows, stats), research_status: 'done', research_attempts: 1, research_error: null,
        research: {
          created: ago(2 * H), model: 'made-up', summary: 'The range low has held three times and funding is flat. The next leg depends on Bitcoin holding its own low.', since_thesis: 'Nothing that changes your thesis.',
          against: ['A daily close under the range low.', 'Funding turning sharply positive before the entry fills.'], positioning: 'Funding is flat and open interest is unchanged on the day.', stance: 'supports', sources: [{ title: 'A made-up market note', url: 'https://example.com/note' }], usage: { input_tokens: 0, output_tokens: 0, web_searches: 0 },
        },
      },
      { ...body, id: id('plan-2'), pair: 'LINK', ladder: [{ price: at('LINK', -1), size: 20 }], stop: at('LINK', -3), target: at('LINK', 2), status: 'refused', created: ago(26 * H), trade_id: null, research_status: 'failed', research_attempts: 1, research_error: 'TimeoutError: ANTHROPIC_API_KEY request aborted at client.ts:88' },
    )
  }
  const bal = (n: string, platform: 'breakout' | 'propr', size: number, pct: number) => ({ id: n === 'One' ? ONE : id(n), label: `Demo ${n}`, platform, plan: 'Classic', stage: 'eval' as const, size, enabled: true, balance: size * (1 + pct / 100), equity: size * (1 + pct / 100), dayStartBalance: size, openPositions: 1, at: ago(6 * 60_000), source: 'ledger' as const, from: 'the desk ledger' })
  return {
    now: ago(0), accounts, limits: LIMITS_DEFAULT, pending: null,
    rules: ['Risk per trade: 0.75% on Propr, 0.5% on Breakout, less on smaller coins.', 'Open risk on one account: 1% at most.', 'Two losing trades end the day.', 'A coin that stops out rests for 4 hours.'],
    rows: [...rows].reverse(), stats, payouts: j.payouts,
    propr: { enabled: true, readAt: empty ? null : readAt, error: old ? RAW_ACCOUNT : null, last: null, live, accounts: live ? [{ accountId: live.accountId, primary: true, error: null, live }, { accountId: id('propr-second'), primary: false, error: 'HTTP 502 from gateway: PROPR_API_KEY rejected', live: null }] : [] },
    regime: empty ? null : { headline: 'Bitcoin is in the lower half of its range. No trend to follow yet.', label: 'range', asOf: ago(old ? 2 * D : 3 * H) },
    regimeError: empty ? 'HTTP 404: set REGIME_URL and run: bun run intel' : null,
    vision: true, storage: 'memory', plans,
    cooldown: empty ? null : { coins: [{ pair: 'LINK', until: ahead(2 * H), tradeId: rows.find((r) => r.pair === 'LINK' && (r.realized_r ?? 0) < 0)?.id ?? id('trade-4') }], day: null },
    theses: empty ? [] : [{ coin: 'BTC', bias: 'long', text: 'The range low holds while spot buyers absorb the selling.', invalidation: at('BTC', -6), review_by: ahead(5 * D).slice(0, 10), updated: ago(3 * D) }],
    research: { enabled: true, note: null, review: null },
    desk: { accounts: empty ? [] : [bal('One', 'propr', 10_000, 1.8), bal('Two', 'breakout', 10_000, -0.6)], error: null, closed: [] },
  }
}

const check = (p: PlanBody, rows: ReturnType<typeof computeRows>, stats: ReturnType<typeof computeStats>) =>
  // Without the thesis check, as an older server answers: the page then works it out from the state.
  ({ ...checkPlan(p, { rows, stats, G: LIMITS_DEFAULT, now: NOW, regime: null, propr: null, cooldown: { coins: [], day: null } }), thesis: undefined })

// ---------- Today ----------

const today = (old = false): TodayFeed => {
  const idea = (coin: string, side: 'long' | 'short', setup: string, k = 1, tf = '1h') => {
    const s = side === 'long' ? 1 : -1
    const entry = at(coin, -s * k)
    return { coin, side, setup, tf, ...(tf === '1D' || tf === '1W' ? { exit: 'owner' as const } : {}), entry, stop: sig(entry * (1 - s * 0.018)), target: sig(entry * (1 + s * 0.045)), rr: 2.5, thesis: 'Price is back at the edge of the range with funding flat. The idea is wrong on a close past the stop.', regime: { note: 'In a range, half size.' } }
  }
  const a = { ...idea('BTC', 'long', 'range_low_retest'), narratives: { alignment: 'with' as const, tags: [{ slug: 'demo', title: 'Rate cut in the spring', odds: 0.62, expected: 'up' as const, expectedBy: day(-40 * D), alignment: 'with' as const, crowd: 'against' as const }] } }
  const b = idea('ETH', 'short', 'failed_breakout', 2, '4h')
  const c = idea('SOL', 'long', 'liquidation_flush', 3)
  const d = idea('BTC', 'short', 'fade_extension', 4, '1W')
  return {
    source: 'redis', settings: { settings: { riskPct: 0.5, rungs: 3, firstAtMarket: true, paused: false }, updatedAt: ago(4 * D) },
    runs: [
      {
        generated_at: ago(2 * H), mode: 'dry_run',
        report: {
          ideas: [d, b, a, c],
          regime: { asOf: ago(old ? 2 * D : 3 * H), label: 'range', zone: 'lower', headline: 'Bitcoin is in the lower half of its range.', prop: 'Take the edges, skip the middle.', stance: { text: 'Bitcoin is in the lower half of its range. No trend to follow yet.', riskScale: 0.5, maxLeverage: 5 }, changeRisk: { band: 'medium', lean: 'down' } },
          dayVol: { BTC: 'a quiet day, about 1.8% from high to low', ETH: 'an average day, about 3% from high to low' },
          execution: {
            mode: 'dry_run',
            previews: [
              { coin: 'BTC', side: 'long', setup: a.setup, auto: true, plan: { rungs: [0, 0.6, 1.2].map((k) => ({ px: sig(a.entry * (1 - k / 100)), qty: 0.01 })), avgEntry: sig(a.entry * 0.994), rrAvg: 3.1, riskUsd: 28, riskPct: 0.28, notionalUsd: 1890, qty: 0.03, proprLeverage: 3 } },
              { coin: 'ETH', side: 'short', setup: b.setup, auto: false, reasons: ['It goes against the open position.'] },
            ],
            decisions: [{ coin: 'BTC', side: 'long', setup: a.setup, status: 'would_place' }],
          },
        },
      },
    ],
  }
}

const BTC_HTF = `**Read.** Bitcoin has spent three weeks between ${at('BTC', -5)} and ${at('BTC', 6)}. The lower half is where buyers have shown up.

**Up**
- A daily close over ${at('BTC', 6)} opens the next range.

**Down**
- A daily close under ${at('BTC', -5)} ends the idea.

| Level | Price | Why |
| --- | --- | --- |
| Range high | ${at('BTC', 6)} | Three rejections |
| Middle | ${at('BTC', 0.5)} | Most volume |
| Range low | ${at('BTC', -5)} | Three bounces |
`
const BTC_LTF = `**Read.** The last day made higher lows. Longs are paying a little more than usual.

- Long from ${at('BTC', -1)} with the stop under ${at('BTC', -2.4)}.
- Nothing to short until ${at('BTC', 3)}.

| Level | Price |
| --- | --- |
| Invalidation below | ${at('BTC', -2.4)} |
`
const HTF = `Central banks are done for the year and the next jobs report is ten days out. Exchange balances fell for a third week.

- Funding is close to zero on most coins.
- Coins and US stocks have moved together since the last rate decision.
`
const LTF = `A quiet session, with volume a third under its monthly average. No scheduled number today.

- Longs pay a little on ETH and SOL, shorts pay on HYPE.
`
const ETH_HTF = `Ether has led Bitcoin for two weeks and pulled back on falling volume.

## Levels
| Level | Price | What happens |
| --- | --- | --- |
| Pullback low | ${at('ETH', -4)} | A daily close under it ends the move |
| Last high | ${at('ETH', 5)} | Sellers twice |
`
const SOL_HTF = `Solana is in the middle of its range, and neither edge is close.

## Levels
| Level | Price | What happens |
| --- | --- | --- |
| Range low | ${at('SOL', -9)} | Three bounces |
| Range high | ${at('SOL', 8)} | Two rejections |
`
const text = (bias: 'long' | 'short' | 'flat', markdown: string, reason: string, writtenH: number, checkedH: number) => ({ bias, markdown, reason, at: ago(writtenH * H), checked: ago(checkedH * H), counts: true })
const none = { htf: null, ltf: null }
const RESEARCH: Record<string, AssetInfo['research']> = {
  BTC: { htf: text('short', BTC_HTF, 'The weekly close failed at the range high.', 70, 5), ltf: text('long', BTC_LTF, 'Higher low on the 1h.', 3, 3) },
  ETH: { htf: text('long', ETH_HTF, 'The pullback held.', 30, 8), ltf: null },
  SOL: { htf: text('flat', SOL_HTF, 'Back to the middle of the range.', 50, 20), ltf: null },
}
const frames = (empty: boolean): FrameView[] => [
  { frame: 'htf', label: 'HTF (1d / 4h)', every: '1d', due: empty, ageMin: empty ? null : 95, doc: empty ? null : { frame: 'htf', markdown: HTF, reason: 'A third week of falling exchange balances.', at: ago(95 * 60_000), by: 'routine' } },
  { frame: 'ltf', label: 'LTF (1h / 15m)', every: '4h', due: true, ageMin: empty ? null : 260, doc: empty ? null : { frame: 'ltf', markdown: LTF, reason: 'The session opened quietly.', at: ago(260 * 60_000), by: 'routine' } },
]

const setups = (): SetupEntry[] =>
  (['BTC', 'ETH', 'SOL', 'HYPE'] as const).map((coin, i) => {
    const side = i % 2 ? 'short' : 'long'
    const s = side === 'long' ? 1 : -1
    const entry = at(coin, -s)
    return {
      id: id(`setup-${i}`), at: ago((1 + i * 3) * H), source: (['routine', 'rules', 'agent', 'manual'] as const)[i]!, status: (['ready', 'dry', 'refused', 'skipped'] as const)[i]!,
      accountId: ONE, accountLabel: 'Demo One', platform: 'propr', coin, side, orderType: 'limit', timeframe: '4h', entry, stop: sig(entry * (1 - s * 0.015)), targets: [sig(entry * (1 + s * 0.02)), sig(entry * (1 + s * 0.04))],
      ...(i < 2 && { qty: sig(1500 / entry), notionalUsd: 1500, leverage: 3, riskUsd: 22.5, riskPct: 0.23, rr: 2, room: { dailyUsd: 260, floorUsd: 600, toTargetUsd: 820, binding: 'daily' as const }, riskOfDailyPct: 8.7, riskOfFloorPct: 3.8 }),
      setup: 'range_retest', trigger: 'A made-up signal: price came back to the range low.', reason: 'The low has held three times and funding is flat, so the crowd is not in it yet.', invalidation: `A 4h close past ${sig(entry * (1 - s * 0.015))}.`,
      checks: ['Stop is 1.5% away.', 'Under the open-risk limit.'], warnings: i === 1 ? ['Funding resets in 20 minutes.'] : [], ...(i > 1 && { refusal: 'It would take the open risk past 1%.' }), ...(i < 2 && { expiresAt: ahead(9 * H) }),
    }
  })

/** One live setup sized for two accounts, one of each ending, and two that were refused. */
function setupRows(state: SetupState): SetupRow[] {
  const [btc, eth, ...refused] = setups() as [SetupEntry, SetupEntry, ...SetupEntry[]]
  const row = (e: SetupEntry, over: Partial<SetupRow>): SetupRow => ({ ...e, state, sizes: [e], ...over })
  if (state === 'refused') return refused.map((e) => row(e, {}))
  if (state === 'live') return [row(btc, { sizes: [btc, { ...btc, accountId: id('Two'), accountLabel: 'Demo Two', platform: 'breakout', qty: sig((btc.qty ?? 1) * 0.6), riskUsd: 13.5, riskOfDailyPct: 5.2 }] })]
  return (['stopped', 'target', 'lapsed', 'account_closed'] as const).map((ended, i) => row(eth, { id: id(`ended-${i}`), coin: ['ETH', 'SOL', 'LINK', 'BTC'][i]!, ended, at: ago((6 + i * 40) * H) }))
}

const signals = (): RadarSignalsView => {
  const mk = (n: number, coin: string, kind: string, severity: RadarSignal['severity'], text: string, reviewed = false): RadarSignal => ({ id: id(`signal-${n}`), ts: ago((n + 1) * 2 * H), severity, coin, kind, text, blocked: n === 2, reviewedAt: reviewed ? ago(n * H) : null, ...(reviewed && { verdict: 'watch' as const }) })
  const a = mk(1, 'ETH', 'liquidation_cascade', 'high', '$18M of longs closed out in 15 minutes, price back at the range low.')
  const b = mk(2, 'SOL', 'funding_extreme', 'medium', 'Longs pay 34% a year, the most in 30 days.')
  const c = mk(4, 'BTC', 'price_move', 'low', 'Up 1.9% in an hour, twice its usual hour.', true)
  return {
    items: [a, b, c], unreviewed: 2, total: 3, stale: null,
    folded: { header: '2 listed', cap: 8, overCap: 0, own: [], over: [], rows: [a, b].map((x) => ({ key: `${x.coin}-row`, day: day(0), coin: x.coin, severity: x.severity, kinds: [x.kind], parts: [x], firstAt: x.ts, lastAt: x.ts, blocked: x.blocked })) },
  }
}

/** The desk measures liquidations on coins only. */
const COINS_WITH_LEVELS = ['BTC', 'ETH', 'HYPE', 'SOL', 'LIT', 'ZEC', 'XPL', 'DOGE', 'XRP', 'SUI', 'LINK', 'AVAX', 'KPEPE']
const levels = (coin: string): ChartLevelsView => {
  const L = (kind: ChartLevelsView['levels'][number]['kind'], pct: number, side: 'long' | 'short', label: string, tag: ChartLevelsView['levels'][number]['tag'], more: object = {}) => ({ kind, price: at(coin, pct), side, label, tag, src: src(at(coin, pct)), ...more })
  const sid = id(`${coin}-idea`)
  return {
    coin, at: ago(12 * 60_000), notes: [],
    setups: [{ id: sid, origin: 'inbox', side: 'long', state: 'armed', accounts: [], at: ago(5 * H), expiresAt: ahead(20 * H), why: 'The low has held three times.' }],
    levels: [
      L('entry', -0.6, 'long', 'entry 1', 'inbox', { setupId: sid }), L('entry', -1.2, 'long', 'entry 2', 'inbox', { setupId: sid }), L('stop', -2.2, 'long', 'stop', 'inbox', { setupId: sid }),
      L('tp', 1.6, 'long', 'take-profit 1', 'inbox', { setupId: sid }), L('tp', 3.2, 'long', 'take-profit 2', 'inbox', { setupId: sid }),
      L('liq', 2.4, 'short', 'nearest short liquidations', 'measured', { sizeUsd: 24e6 }), L('liq', 5.6, 'short', 'biggest short liquidations', 'measured', { sizeUsd: 41e6 }),
      L('liq', -1.7, 'long', 'nearest long liquidations', 'measured', { sizeUsd: 31e6 }), L('liq', -4.3, 'long', 'biggest long liquidations', 'measured', { sizeUsd: 84e6 }),
      L('stops', 1.3, 'short', 'nearest short stops', 'stop map', { sizeUsd: 11e6 }), L('stops', 3.6, 'short', 'biggest short stops', 'stop map', { sizeUsd: 18e6 }),
      L('stops', -2.9, 'long', 'nearest long stops', 'stop map', { sizeUsd: 16e6 }), L('stops', -3.5, 'long', 'biggest long stops', 'stop map', { sizeUsd: 42e6 }),
    ],
    liq: { use: 'measured', at: ago(12 * 60_000), coverage: 0.4 }, stops: { at: ago(12 * 60_000), coverage: 0.4, wallets: 900 },
  }
}

const forced = (): ForcedView => ({
  at: ago(9 * 60_000),
  coins: Object.fromEntries(
    (['BTC', 'ETH', 'SOL'] as const).map((coin, i) => [coin, {
      coin, trappedSide: (['long', 'short', 'none'] as const)[i]!, crowding: [0.71, 0.55, 0.2][i]!, breaking: i === 0, evidence: i === 0 ? ['Open interest fell 3% while price dropped.'] : [], window: '1h', at: ago(9 * 60_000), crowdingSrc: [src(0.7)], proof: [],
      pressure: [{ kind: 'liq_cluster' as const, side: 'long' as const, level: at(coin, -2.5), distanceAtr: 1.8, sizeUsd: 31e6, note: 'A made-up cluster.', src: [src()] }, { kind: 'stop_pool' as const, side: 'short' as const, level: at(coin, 2.1), distanceAtr: 1.4, note: 'A made-up pool.', src: [src()] }, { kind: 'funding_cost' as const, side: 'long' as const, note: 'Longs pay 18% a year.', src: [src()] }],
    }]),
  ),
})

const boardPlans = (): ManualSetup[] => {
  const plan = (n: number, over: Partial<ManualSetup> & Pick<ManualSetup, 'coin' | 'side' | 'entries' | 'stop' | 'targets' | 'timeframe' | 'rationale' | 'invalidation'>): ManualSetup => ({
    id: id(`plan-${n}`), createdAt: ago(3 * H), updatedAt: ago(2 * H), by: `${over.timeframe} reader`, state: 'logged', accounts: [], orderType: 'limit', trigger: null, expiresAt: ahead(5 * D), maxRiskPct: null, minRR: null, tags: ['range edge'], annotations: [],
    read: null, hold: null, preview: null, needsPreview: false, nearWakeAt: null, decision: null, fired: null, fill: null, close: null, events: [], replaces: [], replacedBy: null, ...over,
  })
  const answer = (s: ManualSetup, call: 'keep' | 'drop', objection: string, why: string, past: string): ManualSetup => ({ ...s, check: { at: ago(H), by: 'routine', call, objection, why, past, found: ['Funding is near zero, read an hour ago.', 'Open interest fell 3% over four hours.'], unknown: ['The crowd: its map was 48 minutes old.'], sources: ['https://example.com/a-dated-note'], dataAt: ago(H), on: s, owner: null } })
  const exits = { from: 'reader', exit: 'owner', waits: null } as const
  const close = (coin: string, op: 'above' | 'below', d: number, tf: '4h' | '1d') => ({ op, level: at(coin, d), tf, closedAt: null })
  const was = answer(plan(5, { coin: 'ETH', side: 'long', entries: [at('ETH', -1)], stop: at('ETH', -5), targets: [at('ETH', 5)], timeframe: '4h', state: 'cancelled', createdAt: ago(2 * D), replacedBy: id('plan-2'), rationale: 'The low was swept.', invalidation: 'A close under the low.', plan: { from: 'reader', exit: 'target', condition: 'A close back over the low.', waits: null, over: { at: ago(3 * H), why: `replaced by ${id('plan-2')}` } } }), 'drop', 'The same trigger fired two days ago and lost.', 'Nothing is different this time.', 'Fired 3 times in 90 days: 1 made money, 2 lost.')
  return [
    answer(plan(1, { coin: 'BTC', side: 'short', entries: [at('BTC', 4)], stop: at('BTC', 9), targets: [], timeframe: '1w', rationale: 'Price is stretched on this chart and stalled at the top of its range.', invalidation: 'A weekly close over the top.', plan: { ...exits, condition: 'Price comes back to the top of the range.' } }), 'keep', 'Weeks this stretched went further as often as they came back.', 'The stop sits past the range’s edge, so the case stands or fails there.', 'Too few weeks to count: it fired once and lost.'),
    answer(plan(2, { coin: 'ETH', side: 'long', entries: [at('ETH', -1.5)], stop: at('ETH', -5), targets: [at('ETH', 5)], timeframe: '4h', replaces: [id('plan-5')], rationale: 'The low was swept and two bars closed back over it. Longs were flushed on the way.', invalidation: 'A 4-hour close under the swept low.', plan: { from: 'reader', exit: 'target', condition: 'A bar closes back over the middle of the range.', waits: close('ETH', 'above', 1, '4h') } }), 'drop', 'The same close came twice in the last ten days and both ended at the stop.', 'The entry moved but the trigger is the same one that failed, and open interest hasn’t reset.', 'Fired 4 times in 90 days: 1 made money, 3 lost, −0.42R each on average.'),
    plan(3, { coin: 'SOL', side: 'short', entries: [at('SOL', 1)], stop: at('SOL', 4), targets: [at('SOL', -5)], timeframe: '4h', checkDue: { at: ago(10 * 60_000), why: 'new' }, rationale: 'Rejected twice at the same high.', invalidation: 'A close over that high.', plan: { from: 'reader', exit: 'target', condition: 'A bar closes back under the high.', waits: close('SOL', 'below', 0.5, '4h') } }),
    answer(plan(4, { coin: 'BTC', side: 'long', entries: [at('BTC', -1)], stop: at('BTC', -3), targets: [at('BTC', 3)], timeframe: '1h', state: 'armed', rationale: 'Shorts are paying and the flush reset open interest.', invalidation: 'A trade under the flush low.', plan: { from: 'reader', exit: 'target', condition: 'Price comes to the entry.', waits: null } }), 'keep', 'Volume on the bounce is thinner than on the drop.', 'It is thin on every coin at this hour, so it says little.', 'Fired 6 times in 90 days: 4 made money, 2 lost, +0.31R each on average.'),
    was,
  ]
}
const inbox = (): { items: ManualSetup[]; total: number } => ({
  total: 6,
  items: [...boardPlans(), {
    id: id('inbox-1'), createdAt: ago(6 * H), updatedAt: ago(H), by: 'Demo agent', state: 'armed', accounts: [], coin: 'BTC', side: 'long', orderType: 'limit', entries: [at('BTC', -0.6), at('BTC', -1.2)], stop: at('BTC', -2.2), targets: [at('BTC', 1.6), at('BTC', 3.2)], timeframe: '4h', trigger: { op: 'below', level: at('BTC', -0.5) }, expiresAt: ahead(20 * H), maxRiskPct: null, minRR: null,
    rationale: 'The low has held three times.', invalidation: 'A 4h close under the range low.', tags: ['range'], annotations: [], read: null, hold: null, preview: null, needsPreview: false, nearWakeAt: null, decision: null, fired: null, fill: null, close: null, events: [],
    thesisId: id('thesis-btc'), timing: { checks: [{ kind: 'price_vs_level', asset: 'BTC', op: '>', level: at('BTC', -5) }], forced: true },
    timingState: { state: 'armed', at: ago(9 * 60_000), since: ago(5 * H), reason: 'Waiting for the shorts to start closing.', thesis: { id: id('thesis-btc'), status: 'open', stance: 'long', invalidationTriggered: false }, checks: [{ check: { kind: 'price_vs_level', asset: 'BTC', op: '>', level: at('BTC', -5) }, status: 'supported', value: MARK.BTC!, away: null }], forced: { need: 'short', trappedSide: 'long', breaking: false, evidence: [], met: false } },
  }],
})

const cluster = (n: number, hit: number, mean: number) => ({ n, clusters: Math.min(n, 12), hitRate: hit, mean, ci95: n > 8 ? ([mean - 0.01, mean + 0.01] as [number, number]) : null })
const group = (name: string, n: number, hit: number, touch = true) => ({ group: name, n, graded: n - 1, horizons: (['4h', '24h', '72h'] as const).map((horizon) => ({ horizon: horizon as '24h', abs: cluster(n, hit, 0.004), vsBtc: cluster(n, hit, 0.002) })), touch: touch ? { kill: 4, target: 5, none: 2, open: 1 } : null })
const verdicts = (): VerdictsView => ({
  since: ago(30 * D), days: 30, counts: { verdicts: 24, signals: 61 },
  summary: { byVerdict: [group('take', 9, 0.56), group('watch', 11, 0.45), group('pass', 4, 0.5)], byKind: [group('liquidation_cascade', 14, 0.57, false), group('funding_extreme', 22, 0.48, false), group('price_move', 25, 0.5, false)] },
  verdicts: (['BTC', 'ETH', 'SOL', 'LINK'] as const).map((coin, i): VerdictRow => ({ id: id(`verdict-${i}`), coin, kind: 'price_move' as VerdictRow['kind'], severity: 'medium', ts: ago((i + 1) * D), px: at(coin, 0), signalSide: 'long', verdict: i % 2 ? 'watch' : 'take', side: i % 2 ? 'short' : 'long', kill: at(coin, i % 2 ? 3 : -3), target: at(coin, i % 2 ? -5 : 5), reason: 'The low held and the crowd is short.', at: ago((i + 1) * D), mark: at(coin, 0), pTarget: 0.45, againstConsensus: true, grade: { entry: at(coin, 0), horizons: [{ horizon: '24h', ret: 0.012, vsBtc: 0.004 }], touch: { first: (['target', 'kill', 'open', 'none'] as const)[i]!, px: null, at: null, ambiguous: false } } })),
})

const calibration = () =>
  calibrationReport(
    Array.from({ length: 40 }, (_, i) => ({ atMs: NOW - i * 1.8 * D, setup: i % 2 ? 'range_retest' : 'liquidation_flush', side: i % 3 ? ('long' as const) : ('short' as const), coin: i % 4 ? 'BTC' : 'LINK', p: 0.35 + (i % 5) * 0.08, y: i % 5 < 2 ? (1 as const) : (0 as const), against: i % 2 === 0, forced: i % 7 === 0, id: id(`cal-${i}`), src: [] })),
    { noP: 3, open: 2, none: 4, ungraded: 1 },
    NOW,
  )

/** The BTC long, as the exchange has it. */
const HELD = { size: 0.04, entry: at('BTC', -1), stop: at('BTC', -2.4), target: at('BTC', 3) }
const atPrice = (price: number, size: number) => ({ price, fee: price * size * 0.0005, result: (price - HELD.entry) * size - (price + HELD.entry) * size * 0.0005 })
const closePreview = (x: { share?: number }): ClosePreview & { status: string } => {
  const share = x.share ?? 100
  const size = (HELD.size * share) / 100
  return { status: 'preview', coin: 'BTC', side: 'long', share, size, ...atPrice(MARK.BTC!, size), stays_open: HELD.size - size, stop: HELD.stop, mode: 'auto' }
}
const exitsPreview = (x: { stop?: number; take_profit?: number }): ExitsPreview & { status: string } => ({
  status: 'preview', coin: 'BTC', side: 'long', size: HELD.size, mode: 'auto',
  ...(x.stop ? { stop: { was: HELD.stop, ...atPrice(x.stop, HELD.size) } } : {}), ...(x.take_profit ? { take_profit: { was: HELD.target, ...atPrice(x.take_profit, HELD.size) } } : {}),
})
const trailPreview = (x: { percent?: number; usd?: number }): TrailPreview & { status: string } => {
  const now = MARK.BTC!
  return { status: 'preview', coin: 'BTC', side: 'long', size: HELD.size, mode: 'auto', price: now, stop: HELD.stop, trail: atPrice(x.percent != null ? now * (1 - x.percent / 100) : now - (x.usd ?? 0), HELD.size) }
}
const running = (empty: boolean): RunningView => ({
  on: true, unread: [], positions: [],
  algos: empty ? [] : [{ id: id('algo-1'), account: ONE, symbol: 'ETH', side: 'long', type: 'twap', reduce_only: false, status: 'running', note: null, quantity: 1.2, filled: 0.45, filled_pct: 37.5, average_price: at('ETH', -0.2), limit: at('ETH', 0.5), stop: at('ETH', -3), targets: [at('ETH', 4)], words: 'equal parts over 2 hours, never over the worst price', next_at: ahead(7 * 60_000), ends_at: ahead(75 * 60_000) }],
  ended: empty ? [] : [{ id: id('algo-0'), account: ONE, symbol: 'SOL', side: 'short', type: 'iceberg', reduce_only: false, status: 'filled', note: null, quantity: 14, filled: 14, filled_pct: 100, average_price: at('SOL', 1), ended_at: ago(5 * H) }],
  orders: empty ? [] : [
    { account: ONE, order_id: id('rest-1'), group_id: id('group-1'), symbol: 'SOL', type: 'limit', position_side: 'long', qty: 6, filled: 0, price: at('SOL', -3), trigger: null, reduce_only: false, created: ago(3 * H) },
    { account: ONE, order_id: id('rest-2'), group_id: id('group-1'), symbol: 'SOL', type: 'stop_market', position_side: 'long', qty: 6, filled: 0, price: null, trigger: at('SOL', -5), reduce_only: true, created: ago(3 * H) },
    { account: ONE, order_id: id('rest-3'), group_id: null, symbol: 'BTC', type: 'stop_market', position_side: 'long', qty: 0.04, filled: 0, price: null, trigger: HELD.stop, reduce_only: true, created: ago(9 * H) },
  ],
})

const proposals = (): ProprProposal[] => [
  { id: id('order-3'), created: ago(3 * 60_000), expires: ahead(57 * 60_000), accountId: ONE, coin: 'BTC', side: 'long', setup: 'close', status: 'pending', decidedAt: null, reasons: [], source: 'change', text: 'Close 50% of the BTC long' },
  {
    id: id('order-1'), created: ago(14 * 60_000), expires: ahead(46 * 60_000), accountId: ONE, coin: 'BTC', side: 'long', setup: 'agent', status: 'pending', decidedAt: null, reasons: [], source: 'agent', caller: { keyId: id('key-1'), name: 'Demo agent' },
    input: { symbol: 'BTC', side: 'long', range_low: at('BTC', -1.2), range_high: at('BTC', -0.6), orders: 3, stop: at('BTC', -2.2), targets: [at('BTC', 1.6), at('BTC', 3.2)], leverage: 3, reason: 'The low has held three times and funding is flat.' },
    ladder: { qty: 0.03, avgEntry: at('BTC', -0.9), stop: at('BTC', -2.2), targets: [at('BTC', 1.6), at('BTC', 3.2)], rungs: [-0.6, -0.9, -1.2].map((k) => ({ px: at('BTC', k), qty: 0.01 })), riskUsd: 25, riskPct: 0.25, leverage: 0.2, setLeverage: 3, rr: [{ target: at('BTC', 1.6), fromAvg: 1.9, fromWorst: 1.4 }] },
  },
  {
    id: id('order-2'), created: ago(3 * H), expires: ago(2 * H), accountId: ONE, coin: 'ETH', side: 'short', setup: 'failed_breakout', status: 'refused', decidedAt: ago(2.5 * H), reasons: ['The live price moved past the entry.'], source: 'executor',
    plan: { qty: 0.4, avgEntry: at('ETH', 2), stop: at('ETH', 3.6), target: at('ETH', -2.5), rr: 2.5, rrAvg: 2.8, riskUsd: 21, riskPct: 0.21, notionalUsd: 1300, proprLeverage: 3, rungs: [{ px: at('ETH', 2), qty: 0.4, market: false }] },
  },
]

// ---------- research ----------

const research = (): ResearchFeed => ({
  enabled: true, running: { note: false, review: false },
  note: {
    id: id('note'), created: ago(7 * H), model: 'made-up', summary: 'A quiet day. Bitcoin is holding the low of its range and nothing on the calendar should move it before Thursday.', watch: [`A close under ${at('BTC', -5)}.`, 'Funding on SOL.'], sources: [{ title: 'A made-up market note', url: 'https://example.com/note' }], usage: { input_tokens: 0, output_tokens: 0, web_searches: 0 },
    coins: (['BTC', 'ETH', 'SOL'] as const).map((coin, i) => ({ coin, read: 'Holding the low of the range with flat funding. Volume is light.', thesis_fit: (['agrees', 'mixed', 'no_thesis'] as const)[i]!, catalysts: ['Inflation data on Thursday'], risks: ['A thin holiday book'], sources: [0] })),
  },
  review: {
    id: id('review'), created: ago(3 * D), model: 'made-up', usage: { input_tokens: 0, output_tokens: 0 }, keep_doing: ['Waiting for the retest before entering.'], change: ['Skip trades in the middle of the range.'], findings: [{ title: 'The middle of the range costs you', detail: 'Three of four losses were opened there.', evidence: ['BTC long, Dec 20: −1R.', 'ETH short, Dec 21: −1R.'] }],
    numbers: { week_start: day(7 * D), trades: 7, wins: 3, win_rate: 43, total_r: 1.4, avg_r: 0.2, by_coin: [{ key: 'BTC', trades: 4, total_r: 2.1 }, { key: 'ETH', trades: 3, total_r: -0.7 }], by_weekday: [{ key: 'Mon', trades: 3, total_r: 1.2 }, { key: 'Thu', trades: 4, total_r: 0.2 }], against_thesis: { trades: 1, total_r: -1 }, plans: { saved: 9, placed: 7, refused: 2 }, stop_outs: 4, overrides: 1 },
  },
})

const thesisItem = (kind: 'asset' | 'theme', key: string, i: number): ThesisListItem => {
  const tid = id(`thesis-${key.toLowerCase()}`)
  const stance = (['long', 'neutral', 'short'] as const)[i % 3]!
  const claims: LedgerClaim[] = [
    { id: `${tid}-c1`, thesisId: tid, kind: 'claim', status: 'supported', text: 'The range low holds on a closing basis.', check: { kind: 'price_vs_level', asset: 'BTC', op: '>', level: at('BTC', -5) }, addedRev: 1, retiredRev: null, checkedAt: ago(H), lastValue: MARK.BTC! },
    { id: `${tid}-c2`, thesisId: tid, kind: 'claim', status: 'unknown', text: 'Funding stays flat while price rises.', check: { kind: 'metric_threshold', series: 'funding_apr:BTC', op: '<', value: 20 }, addedRev: 2, retiredRev: null, checkedAt: null, lastValue: null },
    { id: `${tid}-k`, thesisId: tid, kind: 'invalidation', status: 'clear', text: 'A daily close under the range low.', check: { kind: 'price_held', asset: 'BTC', op: '<', level: at('BTC', -5), window_h: 24 }, addedRev: 1, retiredRev: null, checkedAt: ago(H), lastValue: MARK.BTC! },
  ]
  return {
    thesis: { id: tid, subject: { kind, key }, status: 'open', stance, headRev: 2, createdAt: ago(12 * D), updatedAt: ago((i + 1) * 9 * H) },
    head: { thesisId: tid, rev: 2, at: ago((i + 1) * 9 * H), author: 'agent', runId: null, stance, summary: 'Buyers keep showing up at the low of the range, and the crowd is not in the trade yet.', reason: 'The weekly close held.' },
    claims,
  }
}
const theses = () => [thesisItem('asset', 'BTC', 0), thesisItem('asset', 'ETH', 1), thesisItem('theme', 'rate-cuts', 2)]
const thesisMemory = (x: ThesisListItem): ThesisMemory => ({
  ...x,
  revisions: [x.head, { ...x.head, rev: 1, at: ago(12 * D), reason: 'First version.', author: 'operator' }],
  evidence: [
    { id: `${x.thesis.id}-e1`, thesisId: x.thesis.id, claimId: x.claims[0]!.id, polarity: 'confirms', at: ago(9 * H), runId: null, note: 'Third bounce from the same price.', dedupeKey: 'a', kind: 'web', source: { url: 'https://example.com/note', ts: ago(10 * H), title: 'A made-up market note', observed: false } },
  ],
})

const intel = (): IntelFeed => ({
  enabled: true,
  history: [2, 1].map((version) => ({ id: id(`regime-${version}`), version, created: ago((3 - version) * 2 * D), phase: 'Holding the low of the range', stance: 'neutral', conviction: 'medium', consensus: 0.3, changelog: 'Flows turned positive for the first time in two weeks.' })),
  thesis: {
    id: id('regime-2'), version: 2, created: ago(8 * H), model: 'made-up', phase: 'Holding the low of the range', stance: 'neutral', conviction: 'medium', tldr: 'Bitcoin is holding the low of its range. Flows have turned, but slowly. Nothing says trend yet.', macro: 'Rates are the main constraint. The next meeting is in three weeks.', alts: 'Alts follow Bitcoin and fall harder on the way down.',
    key_levels: [{ metric: 'Short-term holder cost', level: `~${at('BTC', 4)}`, price: at('BTC', 4), meaning: 'Recent buyers are back in profit above it.', status: 'below it', sources: ['demo'], as_of: day(D) }, { metric: 'Range low', level: String(at('BTC', -5)), price: at('BTC', -5), meaning: 'Three bounces.', status: 'holding', sources: ['demo'], as_of: day(D) }],
    lines: [{ kind: 'bull_confirm', text: `A weekly close over ${at('BTC', 6)}`, price: at('BTC', 6) }, { kind: 'bear_trigger', text: `A daily close under ${at('BTC', -5)}`, price: at('BTC', -5) }],
    scenarios: [{ name: 'Range holds', probability: 0.55, path: 'Back to the middle, then the high.', trigger: 'Flows stay positive.' }, { name: 'Range breaks', probability: 0.45, path: 'Down to the next shelf.', trigger: 'A daily close under the low.' }],
    source_reads: [{ source: 'demo', name: 'Made-up research', kind: 'onchain_research', lean: 1, confidence: 0.6, claim: 'Coins are moving to long-term holders.', url: 'https://example.com/note', as_of: day(D), weight: 1 }, { source: 'demo-2', name: 'Made-up desk', kind: 'analyst', lean: -1, confidence: 0.4, claim: 'Expects one more low first.', url: null, as_of: day(2 * D), weight: 0.5 }],
    consensus: { score: 0.3, label: 'mixed', dispersion: 0.9, agreement: 'split', n: 2, by_kind: { onchain_research: 1, analyst: -1 }, reference: { source: 'demo', lean: 1 }, reference_vs_field: 'differs' }, agreement_notes: 'They agree on the range and part on what comes next.',
    catalysts: [{ date: day(-6 * D), event: 'Inflation data', why: 'It moves rate expectations.', status: 'upcoming' }], narratives: [{ name: 'Rate cuts', read: 'Priced for the spring.' }], changes: [{ what: 'Stance', from: 'defensive', to: 'neutral', because: 'Flows turned positive.', sources: ['demo'] }],
    changelog: 'Flows turned positive for the first time in two weeks.', sources: [{ title: 'A made-up market note', url: 'https://example.com/note' }], evidence: [], usage: { input_tokens: 0, output_tokens: 0, web_searches: 0 },
  },
})

/** Invented daily closes, and invented figures around them, run through the server's own reading of cycles. */
const cycle = () => {
  const corners = [[3000, 20], [2700, 100], [2300, 18], [1500, 260], [1130, 60], [420, 900], [30, 300], [0, 380]]
  const price = corners.slice(1).flatMap(([to, b], k) => {
    const [from, a] = corners[k]!
    return Array.from({ length: from! - to! }, (_, i) => ({ t: Math.floor(NOW / D - from! + i) * D, v: a! * (b! / a!) ** (i / (from! - to!)) * (1 + 0.04 * Math.sin(i / 3) * Math.sin((Math.PI * i) / (from! - to!))) }))
  })
  const wave = (base: number, swing: number, every: number) => price.map((r, i) => ({ t: r.t, v: base * (1 + swing * Math.sin(i / every)) }))
  const near = (k: number, lag: number) => price.map((r, i) => ({ t: r.t, v: price[Math.max(0, i - lag)]!.v * k }))
  const series = { 'sth-realized-price': near(1, 60), 'true-market-mean': near(0.9, 200), 'sth-sopr': wave(1, 0.03, 50), 'etf-flow-btc': wave(1, 1, 9).slice(-600).map((r) => ({ t: r.t, v: (r.v - 1) * 900 })), totalStablecoinMcapUSD: wave(1e9, 0.05, 90), RealizedCapUSD: wave(1e9, 0.08, 110) }
  const extra = { CapMVRVCur: wave(1.6, 0.5, 120), SplyExNtv: wave(1e6, 0.05, 140), FlowInExNtv: wave(1e4, 0.3, 70), AdrActCnt: wave(5e5, 0.2, 80), TxCnt: wave(4e5, 0.2, 95), FeeTotNtv: wave(20, 0.5, 60), HashRate: wave(1e8, 0.1, 200), BlkCnt: price.map((r) => ({ t: r.t, v: 144 })), lth_realized_price: near(0.6, 300), supply: wave(1e6, 0, 1), supply_in_profit: wave(7e5, 0.3, 120), nupl: wave(0.3, 0.8, 120), fearGreed: wave(50, 0.6, 25), DTWEXBGS: wave(100, 0.05, 100), DGS10: wave(4, 0.1, 100), DGS2: wave(3.8, 0.1, 80), DFEDTARU: wave(4, 0, 1), T10Y2Y: wave(0.2, 0.9, 90), SP500: wave(5000, 0.1, 75) }
  const alts = [1.2, 0.8, 1.5, 0.7, 1.1, 0.9].map((k) => price.slice(-80).map((r, i) => ({ t: r.t, v: 10 * k ** (i / 80) })))
  return { history: computeHistory({ price, series: {} }, NOW), board: buildBoard({ price, series }, { series: extra, alts, errors: [] }, NOW) }
}

const evalFeed = (): EvalFeed => ({
  refreshedAt: ago(9 * H),
  view: {
    generatedAt: ago(9 * H), horizon: 60, notes: [],
    assets: (['BTC', 'ETH', 'HYPE'] as const).map((asset) => {
      const spot = MARK[asset]!
      const bands = Array.from({ length: 61 }, (_, d) => { const w = 0.035 * Math.sqrt(d); return { day: d, p5: spot * (1 - 1.5 * w * 0.8), p25: spot * (1 - 0.6 * w), p50: spot * (1 + d * 0.0004), p75: spot * (1 + 0.65 * w), p95: spot * (1 + 1.8 * w) } })
      return {
        asset, asOf: day(D), spot, regime: 'range' as const, ivSource: 'realized' as never, live: true, cost: { value: at(asset, 4), at: null, source: 'estimate' as const },
        paths: { asset, asOf: day(D), spot, regime: 'range' as const, horizon: 60, n: 5000, vol0: 52, iv: 55, rv: 48, bands, levels: [-20, -10, 10, 20].map((k) => ({ level: at(asset, k), name: { [-20]: '12-week low', [-10]: 'Last week’s low', 10: 'Last week’s high', 20: '12-week high' }[k], touch: k === -20 || k === 20 ? 0.24 : 0.58, close: 0.2, medianDay: 22 })), races: [{ lo: at(asset, -10), hi: at(asset, 10), loFirst: 0.44, hiFirst: 0.46, neither: 0.1 }], regimeMix: [{ regime: 'range' as const, share: 0.7 }, { regime: 'bear' as const, share: 0.3 }], paths: [] },
        champions: [{ name: 'Trend 20/100', why: 'The least fitted of the ones that held up.', key: 'demo', spec: { family: 'trend' as const, params: { fast: 20, slow: 100 } }, now: 0, lastYear: { sharpe: 0.8, maxDD: -0.21, totalReturn: 0.24, exposure: 0.55, ivCarry: 0 } }],
      }
    }),
  },
})

const goalView = (): GoalView => {
  const node = (n: string, parent: string | null, kind: GoalView['nodes'][number]['kind'], horizon: GoalView['nodes'][number]['horizon'], title: string, more: Partial<GoalView['nodes'][number]> = {}): GoalView['nodes'][number] => ({ id: n, parent, kind, horizon, title, body: 'A made-up step towards the goal.', cadence: 'weekly', status: 'active', due: null, checks: [], options: [], proposal: null, thesisRef: null, lastReviewedAt: ago(2 * D), lastReviewNote: 'On track.', createdAt: ago(20 * D), updatedAt: ago(2 * D), ...more })
  return {
    goal: { id: id('goal'), title: 'Pass the demo evaluation', statement: 'Reach the profit target without touching the floor.', status: 'active', createdAt: ago(20 * D), updatedAt: ago(2 * D), headRev: 2 },
    nodes: [
      node('root', null, 'objective', 'long', 'Reach the target'),
      node('low', 'root', 'milestone', 'mid', 'Trade only the edges of the range', { checks: [{ id: 'c1', text: 'Bitcoin funding is positive', check: { kind: 'funding_sign', asset: 'BTC', sign: 'positive' }, state: 'true', value: 4, source: 'Hyperliquid', checkedAt: ago(H), changedAt: ago(9 * D) }] }),
      node('buy', 'low', 'proposal', 'short', 'Buy the next retest', { status: 'dropped', retired: [{ at: ago(D), status: 'active', checks: [], proposal: { asset: 'BTC', side: 'long', timeframe: '4h', entry: `${at('BTC', -1.2)} to ${at('BTC', -0.6)}`, stop: at('BTC', -2.2), targets: [at('BTC', 1.6)], size: '', expires: null } }] }),
    ],
    revisions: [{ rev: 2, at: ago(2 * D), author: 'agent', reason: 'Weekly review.', changes: ['Added “Buy the next retest”'] }, { rev: 1, at: ago(20 * D), author: 'operator', reason: 'Goal created.', changes: ['Goal created'] }],
    due: ['low'], nextReview: { root: day(-5 * D), low: day(0), buy: day(-1 * D) },
  }
}

/** The worked example of docs/plans.md in its fourth week, one step done and one suggestion waiting. */
const planView = (): GoalView => {
  const base = goalView()
  const mark = at('ETH', 0)
  // On its own candle, so the chart shows it where it got in.
  const entry = sig(price('ETH', Math.floor((NOW - 32 * D) / D) * D, NOW, D))
  const stop = sig(entry * 0.95)
  const of = (n: number) => n.toLocaleString('en-US')
  const node = (n: string, more: Partial<GoalView['nodes'][number]>): GoalView['nodes'][number] => ({ ...base.nodes[0]!, id: n, parent: 'n1', kind: 'action', horizon: 'short', title: '', body: '', cadence: 'tick', status: 'active', due: null, checks: [], options: [], lastReviewedAt: null, ...more })
  const check = (text: string, c: GoalView['nodes'][number]['checks'][number]['check'], state: 'true' | 'false', value: string | number) => ({ id: 'c1', text, check: c, state, value, source: 'hyperliquid', checkedAt: ago(4 * 60_000), changedAt: null })
  const up = (n: string, title: string, pct: number, does: GoalView['nodes'][number]['step']) => node(n, { title, step: does, checks: [check(`${pct}% up`, { kind: 'since_entry', op: '>=', pct }, 'false', `+${(((mark - entry) / entry) * 100).toFixed(2)}%`)] })
  return {
    ...base,
    goal: { ...base.goal, id: id('plan'), title: 'Long ETH over two months', statement: 'I want to be long ETH over the next two months. Get in when it closes a day above last week’s high and funding isn’t hot, take a third off when it’s working, then let the rest run. Forget it if it loses the 20-day low.', headRev: 4 },
    plan: { account: 'propr-paper', coin: 'ETH', side: 'long', timeframe: '1d', until: day(-24 * D), on_end: 'keep', state: 'running', startedAt: ago(36 * D), riskPct: 0.5, thesisNode: 'n1', thesisId: null, positionId: id('p'), entry, lastStepAt: ago(11 * D) },
    nodes: [
      node('n1', { parent: null, kind: 'thesis', horizon: 'mid', title: 'Why ETH long, and what ends it', body: 'A daily close over last week’s high with calm funding says buyers are paying up without a crowd behind them.', cadence: 'weekly', checks: [check('Loses the 20-day low', { kind: 'price_vs_live', asset: 'ETH', op: '<', ref: '20d_low', close: '1d' }, 'false', `${sig(mark)} against ${sig(at('ETH', -4))}`)], options: [{ id: 'o1', text: 'Run it a month longer: the trend is slower than planned, and two steps are still to come.', chosen: false }], lastReviewedAt: ago(D) }),
      node('n2', { title: 'Start', status: 'met', step: { do: { act: 'open', risk_pct: 0.5, stop: { atr: 1.5 } }, wait_days: 0, ran: { at: ago(32 * D), words: `Bought 0.21 ETH, stop ${of(stop)}, $49.60 at risk`, note: '' } } }),
      node('n3', { title: 'Protect', status: 'met', step: { do: { act: 'stop', stop: { at: 'entry' } }, wait_days: 0, ran: { at: ago(11 * D), words: `Moved the stop to ${of(entry)}`, note: '' } } }),
      up('n4', 'Take some off', 8, { do: { act: 'reduce', percent: 33 }, wait_days: 0 }),
      up('n5', 'Let it run', 12, { do: { act: 'trail', percent: 8 }, wait_days: 0 }),
    ],
    revisions: [
      { rev: 4, at: ago(D), author: 'agent', reason: 'Daily swings have doubled since the start, so a third comes off later.', changes: ['"Take some off" no longer waits for: the trade is over 6% up', '"Take some off" now waits for: the trade is over 8% up'] },
      { rev: 3, at: ago(11 * D), author: 'system', reason: `Protect: Moved the stop to ${of(entry)}`, changes: ['Move the stop to the entry'] },
      { rev: 2, at: ago(32 * D), author: 'system', reason: `Start: Bought 0.21 ETH, stop ${of(stop)}, $49.60 at risk`, changes: ['Buy ETH, risking 0.5% of the account, stop 1.5 ATR below the price, no take profit'] },
      { rev: 1, at: ago(36 * D), author: 'agent', reason: 'Plan written from what you said', changes: ['Start: Buy ETH, risking 0.5% of the account, stop 1.5 ATR below the price, no take profit', 'Protect: Move the stop to the entry', 'Take some off: Close 33% of the trade', 'Let it run: Trail the stop 8% behind the best price', 'Ends if ETH closes a day under the 20-day low'] },
    ],
    due: [], nextReview: { n1: day(-6 * D) },
    plain: { does: { n4: 'Close 33% of the trade', n5: 'Trail the stop 8% behind the best price' }, checks: { 'n1.c1': 'ETH closes a day under the 20-day low', 'n4.c1': 'the trade is over 8% up', 'n5.c1': 'the trade is over 12% up' } },
  }
}

/** A plan the HTF view suggests: three steps, none started. */
const draftView = (): DraftView => {
  const base = planView()
  const step = (n: string, title: string, does: NonNullable<GoalView['nodes'][number]['step']>, checks: GoalView['nodes'][number]['checks']): GoalView['nodes'][number] => ({ ...base.nodes[1]!, id: n, title, status: 'active', step: does, checks })
  const waits = (text: string, check: GoalView['nodes'][number]['checks'][number]['check']): GoalView['nodes'][number]['checks'] => [{ id: 'c1', text, check, state: 'unknown', value: null, source: null, checkedAt: null, changedAt: null }]
  return {
    id: 'draft-htf-demo', frame: 'htf', at: ago(95 * 60_000),
    goal: {
      ...base,
      goal: { ...base.goal, id: 'draft-htf-demo', title: 'Short BTC if the range breaks', statement: '' },
      plan: { account: 'propr-paper', coin: 'BTC', side: 'short', timeframe: '1d', until: day(-45 * D), on_end: 'keep', state: 'running', startedAt: ago(95 * 60_000), riskPct: 0.5, thesisNode: 'n1', thesisId: null, positionId: null, entry: null, lastStepAt: null, narratives: ['demo-jobs'], view: { frame: 'htf', at: ago(95 * 60_000) } },
      nodes: [
        { ...base.nodes[0]!, title: 'Why BTC short, and what ends it', body: 'The lower half of the range is where buyers have shown up. A daily close under it says they have stopped.', options: [], lastReviewedAt: null, checks: waits('Back over the 20-day high', { kind: 'price_vs_live', asset: 'BTC', op: '>', ref: '20d_high', close: '1d' }) },
        step('n2', 'Start', { do: { act: 'open', risk_pct: 0.5, stop: { atr: 1.5 } }, wait_days: 0 }, waits('Closes under last week’s low', { kind: 'price_vs_live', asset: 'BTC', op: '<', ref: 'week_low', close: '1d' })),
        step('n3', 'Protect', { do: { act: 'stop', stop: { at: 'entry' } }, wait_days: 0 }, waits('5% up', { kind: 'since_entry', op: '>=', pct: 5 })),
        step('n4', 'Let it run', { do: { act: 'trail', percent: 6 }, wait_days: 0 }, waits('10% up', { kind: 'since_entry', op: '>=', pct: 10 })),
      ],
      revisions: [], due: [], nextReview: {},
      plain: { does: { n2: 'Sell BTC, risking 0.5% of the account, stop 1.5 ATR above the price, no take profit', n3: 'Move the stop to the entry', n4: 'Trail the stop 6% behind the best price' }, checks: { 'n1.c1': 'BTC closes a day over the 20-day high', 'n2.c1': 'BTC closes a day under last week’s low', 'n3.c1': 'the trade is over 5% up', 'n4.c1': 'the trade is over 10% up' } },
    },
  }
}
/** Two more plans on BTC beside the suggestion: the 1-hour long that is in its trade, and a daily short that waits for it. */
const btcPlans = (): GoalView[] => {
  const base = draftView().goal
  const of = (n: number) => n.toLocaleString('en-US')
  const entry = at('BTC', -1.4)
  const node = (n: string) => base.nodes.find((x) => x.id === n)!
  return [
    {
      ...base,
      goal: { ...base.goal, id: id('plan-btc-long'), title: 'Buy the held low', statement: 'Buy BTC on the hour if last day’s low holds and shorts are paying.' },
      plan: { ...base.plan!, side: 'long', timeframe: '1h', until: day(-9 * D), startedAt: ago(3 * D), positionId: id('p-btc'), entry, lastStepAt: ago(20 * H), view: undefined, narratives: ['demo-custody'] },
      nodes: [
        { ...node('n1'), title: 'Why BTC long, and what ends it', body: 'The low held twice while shorts were paying.' },
        { ...node('n2'), status: 'met', step: { do: { act: 'open', risk_pct: 0.4, stop: { atr: 1.5 }, target_r: 3 }, wait_days: 0, ran: { at: ago(20 * H), words: `Bought 0.01 BTC, stop ${of(at('BTC', -3))}, $39.80 at risk`, note: '' } } },
        node('n3'),
      ],
      plain: { does: { n3: 'Move the stop to the entry' }, checks: { 'n1.c1': 'BTC closes a day under the 5-day low', 'n3.c1': 'the trade is over 2% up' } },
    },
    {
      ...base,
      goal: { ...base.goal, id: id('plan-btc-short'), title: 'Sell the failed high', statement: 'Short BTC if it closes a day back under yesterday’s low after a hot jobs report.' },
      plan: { ...base.plan!, startedAt: ago(5 * D), view: undefined, narratives: ['demo-jobs'] },
      nodes: base.nodes.filter((n) => n.id !== 'n4'),
      plain: { does: { n2: base.plain!.does.n2!, n3: 'Move the stop to the entry' }, checks: { ...base.plain!.checks, 'n2.c1': 'BTC closes a day under yesterday’s low' } },
    },
  ]
}
const plans = () => [planView(), ...btcPlans()]
const stories = (coin: string): AssetInfo['narratives'] =>
  [
    { slug: 'demo-jobs', title: 'The jobs report comes in hot', ifYes: 'down' as const, note: 'A hot number has moved it more than stocks at the last two reports.', by: day(-10 * D), open: true, on: ['BTC', 'ETH'] },
    { slug: 'demo-custody', title: 'A big custodian moves its coins', ifYes: 'up' as const, by: day(-2 * D), open: true, on: ['BTC'] },
    { slug: 'demo-expiry', title: 'The quarterly options expiry pins the price', ifYes: 'down' as const, by: day(-4 * D), open: true, on: ['BTC', 'ETH'] },
    { slug: 'demo-court', title: 'The regulator answers the injunction', ifYes: 'up' as const, by: day(-8 * D), open: true, on: ['HYPE'] },
  ].flatMap(({ on, ...n }) => (on.includes(coin) ? [n] : []))
const measured = (coin: string, day: 'up' | 'down' | 'sideways', funding: number, oiDay: number | null): Partial<AssetInfo> => ({
  data: { px: at(coin, 0), range: { day: { lo: at(coin, -1), hi: at(coin, 1) }, week: { lo: at(coin, -4), hi: at(coin, 3) }, month: { lo: at(coin, -9), hi: at(coin, 8) } }, trend: { '4h': 'up', '1d': day }, funding, oi: 1000, oiDay, forced: { longs: at(coin, -4), shorts: at(coin, 3), at: ago(14 * 60_000) }, gaps: [], at: ago(12 * 60_000) },
  looked: ago(9 * 60_000),
})
// A made-up report. `empty`: never read, and the page can't be opened either.
const glassnode = (empty: boolean): Board['glassnode'] => ({
  source: 'glassnode', looked: ago(2 * H), ageMin: empty ? null : 3 * 24 * 60, stale: empty, unread: empty ? { why: 'no Notion connector', since: ago(5 * H) } : null,
  doc: empty ? null : { source: 'glassnode', week: 'Week 7, 2030', title: 'A Made-Up Week', url: 'https://research.glassnode.com/', dataAsOf: ago(3 * D), call: 'Neutral inside the range. Buyers came back at the low, on thin volume.', levels: [{ label: 'Range low', price: at('BTC', -5), week: 7, date: '2030-02-12' }], read: 'A made-up read.', held: '', changed: '', skipped: [], edited: ago(3 * D), at: ago(3 * D), by: 'agent' },
})
const assets = (): AssetInfo[] => [
  { ...measured('BTC', 'down', 4.1, 1.8), coin: 'BTC', views: { htf: 'short', ltf: 'long' }, research: RESEARCH.BTC!, narratives: stories('BTC'), thesis: 'long', trade: { side: 'long', positionId: id('p-btc'), plan: { id: id('plan-btc-long'), title: 'Buy the held low' } } },
  { ...measured('ETH', 'up', -2.3, -3.4), coin: 'ETH', views: { htf: 'long', ltf: null }, research: RESEARCH.ETH!, narratives: stories('ETH'), thesis: null, trade: { side: 'long', positionId: id('p'), plan: { id: id('plan'), title: 'Long ETH over two months' } } },
  { coin: 'HYPE', views: { htf: null, ltf: null }, research: none, narratives: stories('HYPE'), thesis: null, trade: null },
  { ...measured('SOL', 'sideways', 0, null), coin: 'SOL', views: { htf: 'flat', ltf: null }, research: RESEARCH.SOL!, narratives: [], thesis: null, trade: null },
]
const board = (empty: boolean): Board => ({
  at: ago(0), views: frames(empty), glassnode: glassnode(empty), assets: empty ? [] : assets(), setups: empty ? [] : inbox().items, plans: empty ? [] : plans(), drafts: empty ? [] : [draftView()],
  waiting: empty ? [] : [
    { id: id('wait-plan'), created: ago(2 * D), expires: ahead(12 * D), account: 'propr-paper', text: 'if ETH funding goes over 40% a year, close half of it', words: 'Close 50% of the ETH long, at market', when: 'ETH funding is over 40% a year', coin: 'ETH', saw: '9% a year', positionId: id('p') },
    { ...waitingOne(), created: ago(D), positionId: id('position-btc'), saw: waitingOne().saw ?? null },
  ],
})

// ---------- simulate ----------

const curve = (days: number, start: number, drift: number, w: number): Pt[] => Array.from({ length: days }, (_, i) => ({ ts: NOW - (days - i) * D, value: start * (1 + drift * (i / days) + w * Math.sin(i / 17) + (w / 2) * Math.sin(i / 5)) }))
const months = () => Array.from({ length: 14 }, (_, i) => { const d = new Date(NOW); d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() - 13 + i); return { month: d.toISOString().slice(0, 7), returnPct: sig(6 * Math.sin(i * 1.3) + 1) } })
const stats = { finalValue: 128_400, cagrPct: 26, maxDrawdownPct: 14, vsBtcPct: 6, vsUsdcPct: 22, volPct: 31, sharpe: 0.9, sortino: 1.3, calmar: 1.8, longestDrawdownDays: 61, feesUsd: 420, fundingUsd: 310 }
const config = { startDate: day(420 * D), initialCapitalUsd: 100_000, allocations: [{ coin: 'BTC', weightPct: 60 }, { coin: 'USDC', weightPct: 40 }], rebalance: 'monthly' as const }
const simResult = (): SimResult => ({ equity: curve(420, 100_000, 0.28, 0.05), benchmarks: { btc: curve(420, 100_000, 0.2, 0.12), usdc: curve(420, 100_000, 0.05, 0) }, stats, monthly: months(), warnings: [] })
const simRun = (): SimRun => ({ id: id('run'), title: '60/40 against Bitcoin', assumptions: ['Rebalanced on the first of the month.'], branches: [{ name: '60/40', config, result: simResult(), warnings: [] }, { name: 'All Bitcoin', config: { ...config, allocations: [{ coin: 'BTC', weightPct: 100 }] }, result: simResult(), warnings: [] }] })
const fills = (from: number, to: number, pct: number) => ({ from: day(from * D), to: day(to * D), days: from - to + 1, avgPx: at('SOL', pct), slipPct: 1.4, peakSharePct: 5, usd: 300_000 })
const cashRun = (positionUsd: number, leverage: number): LiquidityRun => ({
  name: `Demo ${leverage}x`, positionUsd, leverage, marginUsd: positionUsd, notionalUsd: positionUsd * leverage, venue: 'Hyperliquid', config,
  paper: { equity: curve(240, 1_000_000, 0.5, 0.1), pnlUsd: 512_300, finalUsd: 1_512_300, positionUsd },
  real: { equity: curve(240, 1_000_000, 0.38, 0.1), entry: fills(240, 232, -40), exit: fills(9, 1, 0), feesUsd: 2_700, fundingUsd: 14_800, pnlUsd: 384_100, leftoverUsd: 0, unfilledUsd: 0, liquidatedOn: null, finalUsd: 1_384_100 },
  gap: { timingUsd: -61_200, slippageUsd: -49_500, uncashedUsd: 0, feesUsd: -2_700, fundingUsd: -14_800 },
  size: { entryDayPct: 41, exitDayPct: 37, oiPct: 6.2 }, drawdown: { usd: 118_000, pct: 11.2, from: day(120 * D), to: day(96 * D) },
  falls: [{ from: day(120 * D), to: day(96 * D), pricePct: 27, lostUsd: 118_000, ofProfitPct: 44 }], liquidationDropPct: leverage > 1 ? 100 / leverage : 100, survivalPct: 82, ghost: leverage > 4,
  warnings: ['Made-up volume: this trade is larger than a normal day.'],
})
const cashOut = (): LiquidityResult => {
  const [runs, positionUsd] = [[1, 3, 5].map((l) => cashRun(100_000, l)), 100_000]
  return {
    coin: 'SOL', input: { coin: 'SOL', accountUsd: 1_000_000, positionsUsd: [positionUsd], leverages: [1, 3, 5], sizeIs: 'margin', startDate: day(240 * D), sharePct: 5, slippageX: 1 }, computed_at: ago(0), runs,
    levels: [{ positionUsd, runs: runs.map(({ paper, real, config: _config, ...r }) => ({ ...r, paperUsd: paper?.pnlUsd, realUsd: real?.pnlUsd, liquidatedOn: undefined })) }],
    venues: [{ name: 'Hyperliquid', maxLeverage: 20, tiers: [{ toUsd: null, leverage: 20 }], feeBps: 4.5, startPx: at('SOL', -40), startVolumeUsd: 42_000_000, oiUsd: 96_000_000 }], monthLow: { date: day(236 * D), px: at('SOL', -44) }, notes: [],
  }
}
const calendarOptions: CalendarOption[] = [{ id: id('branch'), name: '60/40 Bitcoin and dollars', source: 'backtest', startDate: day(420 * D), endDate: null }]
const calendarRun = (): CalendarRun => ({ id: id('branch'), name: '60/40 Bitcoin and dollars', source: 'backtest', from: day(420 * D), to: day(D), computed_at: ago(0), config, equity: curve(420, 100_000, 0.28, 0.05), btc: curve(420, 100_000, 0.2, 0.12), monthly: months(), moves: [], stats, notes: [] })

// ---------- cases ----------

const cases = (): CasesView => {
  const part = (state: 'held' | 'broke' | 'never came', note: string) => ({ state, note })
  const items = (['BTC', 'ETH', 'SOL'] as const).map((coin, i): CaseView => ({
    id: id(`case-${i}`), at: ago((i + 2) * D), source: 'routine', coin, inputs: { side: i === 1 ? 'short' : 'long', timeframe: '4h', setup: 'range_retest', evidence: null, crowd: 'against' }, horizonH: 72, entry: at(coin, -1), stop: at(coin, i === 1 ? 1.5 : -2.5), target: at(coin, i === 1 ? -4 : 3), idea: 'The low has held three times and the crowd is not in it.', taken: (['real', 'paper', 'passed'] as const)[i]!, passedWhy: i === 2 ? 'It would take the open risk past 1%.' : null, ideas: [], written: null, real: [], paper: null,
    result: { outcome: (['made_money', 'lost', 'not_filled'] as const)[i]!, basis: i === 2 ? null : 'paper', r: [1.8, -1, null][i]!, how: (['target', 'stop', null] as const)[i]!, note: 'Closed inside two days.' }, parts: { pricedIn: part('held', 'Funding stayed flat.'), notPricedIn: part('held', 'The bounce came.'), confirmation: part(i ? 'never came' : 'held', 'A higher low on the 1h.'), kill: part(i === 1 ? 'broke' : 'held', 'The low.') }, after: null, past: null, review: null, done: true, settled: true, line: `${coin} from the low of the range`, review_due: i === 1,
  }))
  // The first real idea stands for the Propr trades of the last weeks, the next one for a shorter time frame.
  const did = (n: number) => ({ tradeId: id(`trade-${n}`), accountId: ONE, opened: null, closed: null, entry: null, exit: null, r: null, pctOfAccount: null })
  items[0]!.real = [1, 2, 5, 9, 10, 13].map(did)
  items.push({ ...items[0]!, id: id('case-3'), inputs: { ...items[0]!.inputs, timeframe: '1h', setup: 'failed_breakout' }, real: [3, 6, 7, 11, 14].map(did) })
  const tally = (n: number) => ({ ideas: n, made_money: 1, lost: 1, stopped_out: 1, not_filled: 1, running: 0 })
  return { at: ago(H), total: 3, counts: { real: tally(2), paper: tally(1), passed: tally(1) }, items }
}

const keys = (): AgentKeyView[] => [
  { id: id('key-1'), name: 'Demo agent', scopes: ['journal:read', 'trade:read', 'trade:execute'], created_at: ago(30 * D), revoked_at: null, last_used_at: ago(14 * 60_000), limits: { coins: ['BTC', 'ETH'], maxRiskPct: 0.25, entriesPerDay: 3 } },
  { id: id('key-3'), name: 'Paper bot', scopes: ['trade:read', 'trade:execute'], created_at: ago(3 * D), revoked_at: null, last_used_at: null, account: 'propr-paper', paused_at: ago(2 * H) },
  { id: id('key-2'), name: 'Old laptop', scopes: ['journal:read'], created_at: ago(90 * D), revoked_at: ago(40 * D), last_used_at: null },
]

const DID: [who: number, text: string, why?: string][] = [
  [0, 'Asked you to approve: send a ladder to go long on BTC.'], [0, 'Read the levels on BTC.'], [2, 'Rewrote a time frame view.'], [1, 'Tried to send an order to go long on ETH.', 'The reward is too small for the risk after fees.'], [2, 'Read the signals.'],
  [0, 'Tried to close the position on SOL.', 'This key may only trade BTC, ETH, not SOL.'], [0, 'Read the positions.'], [2, 'Handed in an idea to go short on ETH.'], [1, 'Wrote down, nothing sent: move the stop or target on BTC.'], [0, 'Tried to send a ladder to go long on ETH.', 'This key has used its 3 entries for today (UTC).'],
]
/** 200 calls, 50 a page, as the server pages them. */
function activity(empty: boolean, q: URLSearchParams): { items: AgentActivity[]; next: string | null } {
  const who = [[id('key-1'), 'Demo agent'], [id('key-3'), 'Paper bot'], ['routine', 'Research routine']] as const
  const all = Array.from({ length: empty ? 0 : 200 }, (_, i): AgentActivity => {
    const [w, text, why] = DID[i % DID.length]!
    return { id: `did-${i}`, at: ago((6 + i * 23) * 60_000), agent_id: who[w]![0], agent: who[w]![1], text, ok: !why, why: why ?? null }
  }).filter((x) => (!q.get('agent') || x.agent_id === q.get('agent')) && (q.get('refused') !== '1' || !x.ok))
  const from = q.get('cursor') ? all.findIndex((x) => x.id === q.get('cursor')) + 1 : 0
  const items = all.slice(from, from + 50)
  return { items, next: from + 50 < all.length ? items.at(-1)!.id : null }
}

// ---------- very long data ----------

const WORDS = 'text', TEXT = new Set(['note', 'reason', 'why', WORDS, 'title', 'summary', 'headline', 'thesis', 'trigger', 'invalidation', 'idea', 'read', 'name', 'label', 'accountLabel', 'phase', 'tldr', 'statement', 'body', 'detail', 'claim', 'line', 'refusal', 'meaning', 'event', 'from', 'prop', 'accountId', 'group', 'setup'])
const LONG = ' and it goes on well past what the box was drawn for, with averyveryverylongwordthatneverbreaksbecausesomebodypastedalinkhere1234567890 in the middle'
/** The ordinary desk with text far longer than its boxes and money ten thousand times larger. */
function stretch(x: unknown, key = '', stage = false): unknown {
  if (typeof x === 'string') return TEXT.has(key) && !stage && !/^(\d{4}-|#|https?:)/.test(x) ? x + LONG : x
  if (typeof x === 'number') return /usd$|balance|equity|^size$/i.test(key) ? x * 9_999 : x
  if (Array.isArray(x)) return x.map((y) => stretch(y, key))
  if (x && typeof x === 'object') return Object.fromEntries(Object.entries(x).map(([k, v]) => [k, k === 'regime' && v && typeof v === 'object' && 'label' in v ? { ...(stretch(v) as object), label: (v as { label: string }).label } : stretch(v, k)]))
  return x
}

/** The public briefing: releases ahead and headlines, one of them a prop firm's own and one about nothing of his. */
const publicNews = (empty: boolean): BriefingFeed => ({
  feeds: [{ ok: true }],
  calendar: { events: empty ? [] : [
    { at: ahead(2 * D + 3 * H), name: 'US CPI', kind: 'cpi', impact: 'high' }, { at: ahead(4 * D), name: 'FOMC decision', kind: 'fomc', impact: 'high' }, { at: ahead(6 * D), name: 'BoJ decision', kind: 'boj', impact: 'high', approx: true },
  ] },
  headlines: empty ? [] : [
    { at: ago(0.4 * H), title: 'Demo prop firm adds Bitcoin challenge accounts', source: 'Demo Wire', group: 'crypto', link: 'https://example.com/1' },
    { at: ago(1.2 * H), title: 'Bitcoin holds its range as year-end options roll off', source: 'Demo Wire', group: 'crypto', link: 'https://example.com/2' },
    { at: ago(2 * H), title: 'Storm closes two airports in the north', source: 'Demo Post', group: 'markets', link: 'https://example.com/3' },
    { at: ago(3 * H), title: 'Nvidia suppliers point to a strong first quarter', source: 'Demo Post', group: 'markets', link: 'https://example.com/4' },
    { at: ago(5 * H), title: 'Solana app fees rise for a third week', source: 'Demo Wire', group: 'crypto', link: 'https://example.com/5' },
    { at: ago(8 * H), title: 'Ethereum developers set a date for the next upgrade', source: 'Demo Wire', group: 'crypto', link: 'https://example.com/6' },
  ],
})

// ---------- the routes ----------

/** The answer to one read; undefined is a 404. */
/** A question put to Claude. `asking` leaves it running, `unanswered` lets it time out, everything else answers it. */
const askOf = (s: Scenario, kind: AskView['kind'], result: unknown = null, question: string | null = null): AskView => {
  const state = s === 'asking' ? 'running' : s === 'unanswered' ? 'failed' : 'done'
  return { id: kind, kind, subject: null, state, question, createdAt: ago(3 * 60_000), until: ahead(12 * 60_000), finishedAt: state === 'running' ? null : ago(60_000), error: state === 'failed' ? 'Claude never answered. The run may have stopped, or never started.' : null, sessionUrl: null, pr: null, result: state === 'done' ? result : null }
}
/** The same answers, with something asked of Claude on each page that can. */
function withAsk(path: string, s: Scenario, out: unknown): unknown {
  if (path.startsWith('/api/asks/')) {
    const kind = path.split('/').pop()
    return { ask: kind === 'simulate' ? askOf(s, 'simulate', { reply: 'Here are both paths.', runs: [simRun()] }) : askOf(s, kind as AskView['kind'], { fields: { firm: 'propr', pair: 'ETH', side: 'long', entry: at('ETH', -1), stop: at('ETH', -3), target: at('ETH', 4), size: null, notes: null } }) }
  }
  if (path === '/api/branches/chat') return { ask: { ...askOf('asking', 'simulate') } }
  if (path === '/api/screenshot') return { ask: { ...askOf('asking', 'screenshot') } }
  if (s !== 'asking' && s !== 'unanswered') return out
  if (path === '/api/research') return { ...(out as ResearchFeed), running: { note: s === 'asking', review: s === 'asking' }, asks: { note: askOf(s, 'note'), review: askOf(s, 'review') } }
  if (path === '/api/intel') return { ...(out as IntelFeed), ask: askOf(s, 'thesis') }
  if (path.startsWith('/api/goals/')) return { ...(out as object), ask: askOf(s, 'goal', null, 'I moved the stop on the short to break even.') }
  if (path === '/api/state') {
    const st = out as DeskState
    return { ...st, plans: st.plans?.map((p, i) => (i ? p : { ...p, research: null, research_status: s === 'asking' ? 'running' : 'failed', research_until: s === 'asking' ? new Date(Date.now() + 15 * 60_000).toISOString() : null, research_error: s === 'asking' ? null : 'Claude never answered. The run may have stopped, or never started.' })) }
  }
  return out
}

export function answer(url: URL, s: Scenario, body?: unknown): unknown {
  const empty = s === 'empty'
  const out = withAsk(url.pathname, s, route(url, empty, body, s === 'old'))
  // The words that pick a branch in the page keep their value: only free text grows.
  return s === 'long' && url.pathname !== '/api/levels' ? stretch(out) : out
}

function route(url: URL, empty: boolean, body: unknown, old = false): unknown {
  const p = url.pathname
  if (p.startsWith('/api/thesis/')) {
    const [, , , kind, key] = p.split('/').map(decodeURIComponent)
    const hit = empty ? undefined : theses().find((x) => x.thesis.subject.kind === kind && x.thesis.subject.key === key)
    return hit && thesisMemory(hit)
  }
  if (p === `/api/goals/${id('plan')}`) return empty ? undefined : { goal: planView(), stop: planView().plan!.entry, chatEnabled: true, chat: [], ask: null }
  const btc = btcPlans().find((g) => p === `/api/goals/${g.goal.id}`)
  if (btc) return empty ? undefined : { goal: btc, stop: btc.plan!.entry && at('BTC', -3), chatEnabled: true, chat: [], ask: null }
  if (p.startsWith('/api/goals/')) return empty ? undefined : { goal: goalView(), chatEnabled: true, chat: [{ role: 'user', text: 'What is due?', at: ago(D) }, { role: 'assistant', text: 'One review: “Trade only the edges of the range”.', at: ago(D), changes: [] }] satisfies GoalChatTurn[] }
  switch (p) {
    case '/api/state': return deskState(empty, old)
    case '/api/plans/check': {
      const st = deskState(empty)
      return { checks: check(body as PlanBody, st.rows, st.stats) }
    }
    case '/api/today': return empty ? ({ source: 'redis', runs: [], settings: null } satisfies TodayFeed) : today(old)
    case '/api/board': return old ? undefined : board(empty)
    case '/api/frames': return { frames: frames(empty), assets: empty ? {} : RESEARCH }
    case '/api/setups': {
      const items = empty ? [] : setupRows((url.searchParams.get('state') ?? 'live') as SetupState)
      return { items, live: 1, more: false }
    }
    case '/api/signals': return empty ? ({ items: [], unreviewed: 0, total: 0, stale: null } satisfies RadarSignalsView) : signals()
    case '/api/levels': {
      const v = levels(url.searchParams.get('coin') ?? 'BTC')
      return empty || !COINS_WITH_LEVELS.includes(v.coin) ? { ...v, setups: [], levels: [], liq: null, stops: null } : v
    }
    case '/api/forced': return empty ? { at: null, coins: {} } : forced()
    case '/api/inbox': return empty ? { items: [], total: 0 } : inbox()
    case '/api/inbox/checker': return checkerScore(empty ? [] : [...Array.from({ length: 9 }, (_, i) => ({ check: { call: 'keep' as const, objection: '' }, written: { final: true, ungraded: null, fill: null, exit: null, netR: i % 2 ? 1.4 : -1.05, maeR: null, mfeR: null } })), ...Array.from({ length: 4 }, (_, i) => ({ check: { call: 'drop' as const, objection: '' }, written: { final: true, ungraded: null, fill: null, exit: null, netR: i ? -1.05 : 0.9, maeR: null, mfeR: null } }))])
    case '/api/verdicts': return empty ? { since: ago(30 * D), days: 30, counts: { verdicts: 0, signals: 0 }, verdicts: [] } : verdicts()
    case '/api/calibration': return empty ? calibrationReport([], { noP: 0, open: 0, none: 0, ungraded: 0 }, NOW) : calibration()
    case '/api/ai-settings': return { choice: 'auto', api: false, routine: true }
    case '/api/propr/proposals': return { modes: { [ONE]: empty ? 'dry' : 'approve', [id('Two')]: 'dry' }, items: empty ? [] : proposals() }
    case '/api/orders/running': return running(empty)
    case '/api/orders/say': return said(body as { text: string })
    case '/api/desk-agent': return agentSaid(body as { account: string })
    case '/api/orders/standing': return empty ? { waiting: [], ended: [] } : { waiting: [waitingOne()], ended: [] }
    case '/api/orders/types': return { types: ['Limit', 'Ladder', 'Market', 'Stop entry', 'TWAP', 'VWAP', 'POV', 'Chase', 'Iceberg', 'Swarm', 'Trailing stop'].map((label, i) => ({ id: label === 'Trailing stop' ? 'trail' : label === 'Stop entry' ? 'stop' : label.toLowerCase(), label, available: i < 3 || !old, ...(i < 2 && !old ? { post_only: true } : {}), ...(i > 2 && old ? { why: 'Not switched on yet' } : {}) })) }
    case `/api/positions/${encodeURIComponent(id('position-btc'))}/close`: return closePreview(body as { share?: number })
    case `/api/positions/${encodeURIComponent(id('position-btc'))}/exits`: return exitsPreview(body as { stop?: number; take_profit?: number })
    case `/api/positions/${encodeURIComponent(id('position-btc'))}/trail`: return trailPreview(body as { percent?: number; usd?: number })
    case '/api/public/briefing': return publicNews(empty)
    case '/api/public/accounts': return { accounts: empty ? [] : [{ id: ONE, label: 'Demo One', platform: 'propr' }, { id: id('Two'), label: 'Demo Two', platform: 'breakout' }] }
    case '/api/routine': return { enabled: true }
    case '/api/research': return empty ? ({ enabled: false, note: null, review: null } satisfies ResearchFeed) : research()
    case '/api/thesis': return { items: empty ? [] : theses() }
    case '/api/intel': return empty ? ({ enabled: false, thesis: null, history: [] } satisfies IntelFeed) : intel()
    case '/api/cycle': return old ? undefined : (empty ? { history: null, board: null } : cycle())
    case '/api/eval': return empty ? ({ view: null, refreshedAt: null } satisfies EvalFeed) : evalFeed()
    case '/api/goals': return { chat: !empty, goals: empty ? [] : ([{ id: id('goal'), title: 'Pass the demo evaluation', status: 'active', updatedAt: ago(2 * D) }, { id: id('plan'), title: 'Long ETH over two months', status: 'active', updatedAt: ago(D), plan: 'running' }] satisfies GoalIndexRow[]) }
    case '/api/cases': return empty ? { at: null, total: 0, counts: { real: ZERO, paper: ZERO, passed: ZERO }, items: [] } : cases()
    case '/api/agent-keys': return { keys: empty ? [] : keys(), scopes: ['journal:read', 'journal:write', 'trade:read', 'trade:execute'], ...(old ? {} : { paused: { all: null, routine: null }, routine: !empty }) }
    case '/api/agent-activity': return old ? undefined : activity(empty, url.searchParams)
    case '/api/exchange-keys': return { locked: false, providers: [
      { id: 'propr', name: 'Propr', set: !empty, pending: false, by_host: false, link: 'https://example.com', steps: ['Open the settings of your Propr account.', 'Make a new key and copy it.', 'Paste it above.'] },
      { id: 'hyperliquid', name: 'Hyperliquid', set: false, pending: false, by_host: false, link: 'https://example.com', steps: ['Open the API page.', 'Make an agent wallet and copy its key.', 'Paste it above.'] },
    ] }
    case '/api/branches/calendar': return body ? calendarRun() : empty ? [] : calendarOptions
    case '/api/branches/chat': return { reply: 'Here are both paths.', runs: [simRun()] }
    case '/api/branches/liquidity': return cashOut()
    default: return undefined
  }
}
const waitingOne = (): Standing => ({ id: id('standing'), account: ONE, coin: 'BTC', text: 'if top traders turn net short BTC, close half my long', words: 'Close 50% of the BTC long, at market', when: "Binance's top traders hold more shorts than longs in BTC", expires: ago(-6 * D), saw: '1.2 (Binance top trader long/short)', lookedAt: ago(4 * 60_000) })
/** The reader is the server's (src/say): this page only needs one answer of each kind. */
function agentSaid({ account, messages }: { account: string; messages?: Array<{ text: string }> }): DeskAnswer {
  if (account === 'paper' && /months|weeks/.test(messages?.at(-1)?.text ?? '')) return { reply: 'You gave no size, so it risks 0.5% of the account. The stop and the percentages are my picks: tell me if you want others.', steps: [{ kind: 'done', tool: 'plan_write', words: `Started a plan: ETH long, 4 steps, until ${day(-60 * D)}`, status: 'running', plan: id('plan'), card: { title: 'Long ETH over two months', coin: 'ETH', side: 'long', until: day(-60 * D), steps: [{ title: 'Start', does: 'Buy ETH, risking 0.5% of the account, stop 1.5 ATR below the price, no take profit', waits: ['ETH closes a day over last week’s high'] }, { title: 'Protect', does: 'Move the stop to the entry', waits: ['the trade is over 5% up'] }, { title: 'Take some off', does: 'Close 33% of the trade', waits: ['the trade is over 10% up'] }, { title: 'Let it run', does: 'Trail the stop 8% behind the best price', waits: ['the trade is over 15% up'] }], ends: ['ETH closes a day under the 20-day low'] } }] }
  const [stop, target] = [Math.round(at('BTC', -4)), Math.round(at('BTC', 12))]
  if (account === 'paper') return { reply: 'Bought on paper, and the stop now follows 3% behind the best price.', steps: [{ kind: 'done', tool: 'propr_place_order', words: `Buy 0.02 BTC at market, stop ${stop}, target ${target}`, cut: 'Asked for 0.05 BTC, and the account\'s limits allow 0.02.', status: 'placed' }, { kind: 'done', tool: 'propr_trailing_stop', words: 'Trail the BTC position by 3%', status: 'started' }] }
  return {
    reply: 'Your BTC long carries the most risk. This halves it over an hour, then buys back lower if the price gets there. I took the stop from the 4h low, since you left it to me.',
    steps: [
      { kind: 'planned', words: 'Close 50% of the BTC long, TWAP, over 60 min', notes: ['About +$412 at the price now, fees included.'], asks: false, request: { path: '/api/orders', body: {} } },
      { kind: 'planned', words: `Buy 0.04 BTC in 3 orders from ${Math.round(at('BTC', -3))} to ${Math.round(at('BTC', -2))}, stop ${stop}, target ${target}`, gets: { quantity: 0.04, notional_usd: 0.04 * at('BTC', -2.5), risk_usd: 62, leverage: 1 }, asks: true, request: { path: '/api/orders', body: {} } },
    ],
  }
}
function said({ text }: { text: string }): SayAnswer {
  const base = { text, account: ONE, asks: true }
  if (!/\b(btc|buy|sell|close|stop|twap)\b/i.test(text)) return { ...base, status: 'unclear', assumptions: [], problem: 'Not read.', unread: [] }
  if (/\bif\b/.test(text)) return { ...base, status: 'ready', words: waitingOne().words, when: waitingOne().when, assumptions: ['The BTC position, as that is the coin the condition is about.'], notes: ['Prices and size are worked out again when it happens.'], request: { path: '/api/orders/standing', body: {} } }
  if (!/\bstop\b/.test(text)) return { ...base, status: 'needs', words: 'Long 1 BTC, TWAP, over 120 min', assumptions: ['"Into" is read as a long.'], problem: 'It still needs a stop ("stop 2%", or a price) and a target ("target 2R", or a price).' }
  return { ...base, status: 'ready', words: `Long 1 BTC, TWAP, over 120 min, stop ${Math.round(at('BTC', -4))}, target ${Math.round(at('BTC', 12))}`, assumptions: ['"Into" is read as a long.'], cut: "Asked for 1 BTC, and this account gets 0.025. What holds it: the desk's risk for one trade.", notes: ['Up to 1x leverage, which is what that size takes. The account’s own limits still hold.'], gets: { quantity: 0.025, notional_usd: at('BTC', 0) * 0.025, risk_usd: 50, leverage: 1 }, request: { path: '/api/orders', body: {} } }
}
const ZERO = { ideas: 0, made_money: 0, lost: 0, stopped_out: 0, not_filled: 0, running: 0 }
