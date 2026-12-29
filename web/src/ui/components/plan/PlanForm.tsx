// The ticket on Trade: the only way an entry reaches the journal. Side, one price or a ladder of them, a stop, a target
// and how much of the account to risk; the size is worked out from the stop, or typed. What is typed is kept per coin in
// this browser and drawn on the chart. The numbers come from the same maths the server checks with (src/journal/plan-math.ts), then from
// the server's own check. Placing logs a journal trade; nothing here talks to an exchange.
import { useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState, type CSSProperties, type Ref } from 'react'
import { Button, Gauge, Panel, PanelBody } from '..'
import { accountLine, accountName } from '../../../lib/accountLine'
import { tickerOf } from '../../../lib/markets'
import { ApiError, api, errText, plans } from '../../../lib/api'
import { usePress } from '../../../lib/press'
import { useDesk } from '../../../lib/desk'
import type { PriceLevel } from '../../../lib/chart-levels'
import { readDraft, saveDraft } from '../../../lib/saved'
import { ago, fmt, px, usd, usdSigned } from '../../../lib/num'
import { lockFor, timeLeft } from '../../../lib/position'
import { waitForAsk, type AskView } from '../../../lib/asks'
import { planResearchView } from '../../../lib/research'
import { BLANK, EMPTY_RUNG, EMPTY_TARGET, MAX_RUNGS, MAX_TARGETS, addTarget, asRange, bodyOf, boxName, boxValue, dropTarget, entryOf, formLines, formWords, fromSaved, isBlank, isForm, ladderGap, multipleOf, nudge, num, setBox, sized as sizedTo, sizeStr, stopAt, str, targetAt, wrongWay, type Box, type Form, type RangeF, type RungF } from '../../../lib/ticket'
import { PriceInput } from '../PriceInput'
import type { Hands } from '../charts/PlanLines'
import type { AcctId, DeskState, GateResponse, PlanChecks, PlanMath, Side } from '../../../lib/types'
import { crossing } from '../../../lib/slippage'
import { ordersApi, placedText } from '../../../lib/orders'
import { useHold } from '../../../lib/build'
import { useMedia, useVisiblePoll } from '../../../lib/hooks'
import { useProposals } from '../../../lib/proposals'
import { TYPE_INFO, orderBody, postOnlyFills, sendAccounts, startAlgo, whyNotSend } from '../../../lib/send'
import { Advanced, AlsoOn, RightAway, type Other } from './TicketParts'
import { TrailHere } from '../trade/Manage'
import { ThesisFitLine } from '../research/ThesisFitLine'
import { PlanResearchView } from '../research/PlanResearchView'
import { planMath, stopValid } from '../../../../../src/journal/plan-math.ts'

export const FIRM: Record<AcctId, string> = { breakout: 'Breakout', propr: 'Propr' }

/** The account numbers planMath needs, from the journal's stats. The server's answer replaces these when it lands. */
export function mathCtx(state: DeskState, account: AcctId) {
  const st = state.stats[account]
  return {
    account: st.size,
    dayRoomUsd: Math.min(st.daily_room_usd, (st.own_day_room / 100) * st.size),
    ddRoomUsd: st.floor_room_usd,
  }
}

export const planRiskPct = (state: DeskState) => {
  const v = (state.limits as unknown as { planRiskPct?: unknown }).planRiskPct
  return typeof v === 'number' && v > 0 ? v : 1
}

/**
 * The server's math with the shares JSON can't carry: Infinity (no room left) arrives as null. With a loss at the
 * stop, a null share means "all of it", unless the local maths has a figure.
 */
export function withShares(server: PlanMath, local?: PlanMath | null): PlanMath {
  // A server from before several targets counts the first one alone.
  if (server.gainUsd === undefined && local) server = { ...server, gainUsd: local.gainUsd, rrFull: local.rrFull }
  if (server.lossUsd == null) return server
  const fix = (x: number | null, l: number | null | undefined) => (x != null ? x : l != null ? l : Infinity)
  return { ...server, dayUsedPct: fix(server.dayUsedPct, local?.dayUsedPct), ddUsedPct: fix(server.ddUsedPct, local?.ddUsedPct) }
}

const LIMIT = { today: 'today’s room', floor: 'the floor', liquidation: 'liquidation' }
/** The price where the account runs into its limit, by which one comes first. */
const HITS = { today: 'Hits today’s limit at', floor: 'Hits the floor at', liquidation: 'Liquidated at about' }

const share = (x: number | null) => (x == null ? '—' : x === Infinity ? 'all of it' : `${fmt(x, 0)}%`)

/** The plan's numbers, name on the left and figure on the right. */
export function PlanNumbers({ m, pair }: { m: PlanMath; pair: string }) {
  const rows: [string, string][] = [
    ['Loss at the stop', m.lossUsd != null ? `${usd(m.lossUsd)} · ${fmt(m.lossPct)}%` : '—'],
    ['Reward to risk', m.rrFull == null ? '—' : `${fmt(m.rrFull)}${m.rrTop != null && m.rrTop !== m.rrFull ? ` · first only ${fmt(m.rrTop)}` : ''}`],
    ['Order value', usd(m.notional)],
    ['Size', `${fmt(m.totalSize, 6)} ${pair}`],
    ['Average entry', px(m.avgEntry)],
    ['Of today’s room', share(m.dayUsedPct)],
    ['Of the room to the floor', share(m.ddUsedPct)],
  ]
  return (
    <dl className="kv kv--cols tabular">
      {rows.map(([k, v]) => (
        <div key={k}>
          <dt>{k}</dt>
          <dd>{v}</dd>
        </div>
      ))}
    </dl>
  )
}

// The server takes up to 4 MB. Big screenshots are scaled to 2000 px on the long side first; the numbers stay
// readable at that size.
async function shrink(file: File): Promise<File> {
  const MAX_SIDE = 2000
  const LIMIT = 3.5 * 1024 * 1024
  const bmp = await createImageBitmap(file).catch(() => null)
  if (!bmp) return file
  const scale = Math.min(1, MAX_SIDE / Math.max(bmp.width, bmp.height))
  if (scale === 1 && file.size <= LIMIT) return file
  const c = document.createElement('canvas')
  c.width = Math.round(bmp.width * scale)
  c.height = Math.round(bmp.height * scale)
  c.getContext('2d')?.drawImage(bmp, 0, 0, c.width, c.height)
  const blobOf = (type: string, q?: number) => new Promise<Blob | null>((r) => c.toBlob(r, type, q))
  let blob = await blobOf('image/png')
  if (!blob || blob.size > LIMIT) blob = await blobOf('image/jpeg', 0.9)
  return blob ? new File([blob], 'shot.' + (blob.type === 'image/png' ? 'png' : 'jpg'), { type: blob.type }) : file
}

const draftOf = (coin: string): Form | null => {
  const d = readDraft(coin, isForm)?.data
  return d ? fromSaved(d) : null
}

/** The draft kept for a coin in a few words, for when the ticket itself can't be shown. */
export function draftWords(coin: string): string | null {
  const f = draftOf(coin)
  return f && formWords(f, tickerOf(coin))
}

/** "0.004 to 0.012 BTC, average entry <price>": what a ladder said by its ends comes to. */
function rangeText(ladder: RungF[], coin: string): string | null {
  const sizes = ladder.map((r) => num(r.size) ?? 0)
  const sum = sizes.reduce((a, b) => a + b, 0)
  if (!(sum > 0)) return null
  const [a, b] = [sizes[0]!, sizes[sizes.length - 1]!]
  const avg = ladder.reduce((t, r, i) => t + (num(r.price) ?? 0) * sizes[i]!, 0) / sum
  return `${a === b ? `${fmt(a, 5)} ${coin} each` : `${fmt(a, 5)} ${coin} at the start, ${fmt(b, 5)} at the end`}. Average entry ${px(avg)}.`
}

/** The ladder by its two ends, how many orders, and how much bigger the last one is than the first. */
function RangeFields({ range: r, set, boxed, first, text }: { range: RangeF; set: (p: Partial<RangeF>) => void; boxed: (box: Box) => object; first: Ref<HTMLInputElement>; text: string | null }) {
  return (
    <>
      <div className="two">
        <label className="field-in">
          <span>Start</span>
          <PriceInput ref={first} value={r.first} {...boxed('first')} onChange={(e) => set({ first: e.target.value })} placeholder="Required" />
        </label>
        <label className="field-in">
          <span>End</span>
          <PriceInput value={r.last} {...boxed('last')} onChange={(e) => set({ last: e.target.value })} placeholder="Required" />
        </label>
        <label className="field-in">
          <span>Orders</span>
          <select value={r.count} onChange={(e) => set({ count: Number(e.target.value) })}>
            {Array.from({ length: MAX_RUNGS - 1 }, (_, i) => i + 2).map((n) => (
              <option key={n}>{n}</option>
            ))}
          </select>
        </label>
        <label className="field-in" title="How many times the first order’s size the one at the end has">
          <span>End size</span>
          <input value={r.weight} onChange={(e) => set({ weight: e.target.value })} inputMode="decimal" autoComplete="off" aria-label="Size of the order at the end, times the first" />
          <span>x start</span>
        </label>
      </div>
      {text && <p className="m-0 text-xs text-text-secondary tabular">{text}</p>}
    </>
  )
}

/** The same price said another way. While he types in it, it keeps what he typed. */
function Twin({ label, unit, value, disabled, onType }: { label: string; unit: string; value: string; disabled: boolean; onType: (n: number) => void }) {
  const [typing, setTyping] = useState<string | null>(null)
  return (
    <label className="field-in twin">
      <input
        aria-label={label}
        value={typing ?? value}
        disabled={disabled}
        onFocus={() => setTyping(value)}
        onBlur={() => setTyping(null)}
        onChange={(e) => {
          setTyping(e.target.value)
          const n = num(e.target.value)
          if (n != null) onType(n)
        }}
        inputMode="decimal"
        autoComplete="off"
      />
      <span>{unit}</span>
    </label>
  )
}

/** The handoff already in the ticket, so coming back to Trade doesn't fill it again. */
let handledHandoff = 0

export function PlanForm({
  state,
  now,
  coin,
  market,
  mark,
  onCoin,
  onLines,
  onClose,
  open,
  want,
  hands,
  onBox,
}: {
  state: DeskState
  now: number
  coin: string
  /** The coin as Hyperliquid names it, for its order book. */
  market: string
  /** The coin's price, for the Mark button and the distances beside the fields. */
  mark: number | null
  /** A line or a screenshot named another coin. */
  onCoin: (coin: string) => void
  /** What is typed so far, to draw on the chart. */
  onLines: (lines: PriceLevel[]) => void
  onClose: () => void
  /** On a phone the ticket is a screen of its own, and this says it is up. */
  open: boolean
  /** A side or a price pressed somewhere else on the page. `n` tells one press from the next. */
  want: { n: number; side?: Side; price?: number | string; /** Which box the price is for; the one he was last in without it. */ box?: Box; /** Put the keyboard on the entry, where the ticket stands beside the chart. */ focus?: boolean } | null
  /** For the chart: the draft's lines are moved through this. */
  hands: Ref<Hands>
  /** The price box the keyboard is in, or null. */
  onBox: (box: { box: Box; name: string } | null) => void
}) {
  const { setState, refresh, refreshCount, handoff, researchPlan, account, setAccount } = useDesk()
  const [f, setFRaw] = useState<Form>(() => draftOf(coin) ?? BLANK)
  const coinRef = useRef(coin)
  coinRef.current = coin
  const accountRef = useRef(account)
  accountRef.current = account
  const setF = useCallback((next: Form, forCoin = coinRef.current) => {
    setFRaw(next)
    saveDraft(forCoin, isBlank(next) ? null : next)
  }, [])
  /** The ladder put away while the ticket is on Limit. */
  const away = useRef<RangeF | null>(null)
  const [line, setLine] = useState('')
  const [source, setSource] = useState<'manual' | 'screenshot'>('manual')
  const [checks, setChecks] = useState<PlanChecks | null>(null)
  const [checkErr, setCheckErr] = useState<string | null>(null)
  // A check is scheduled or in flight: the verdict on screen may be for what he typed a moment ago.
  const [checking, setChecking] = useState(false)
  const press = usePress()
  const proposals = useProposals()
  const listed = useVisiblePoll(() => ordersApi.types().then((r) => r.types), 300_000)
  // Which button is waiting, so only that one says so.
  const [doing, setDoing] = useState<'draft' | 'place' | 'filled' | 'record'>('draft')
  const busy = press.locked
  const [armed, setArmed] = useState(false)
  const [shot, setShot] = useState<{ text: string; error?: boolean; fill?: () => void } | null>(null)
  const shotWait = useRef<AbortController | null>(null)
  useEffect(() => () => shotWait.current?.abort(), [])
  const [over, setOver] = useState(false)
  // The plan just saved, whose research lands under the numbers (docs/research-spec.md, research per plan).
  const [saved, setSaved] = useState<{ id: string; pair: string; side: Side } | null>(null)
  // Nothing reloads the page over a ticket with something in it, one that is up on a phone, or a plan just saved.
  const beside = useMedia('(min-width: 1024px)')
  useHold(!isBlank(f) || !!line || !!shot || !!saved || busy || (open && !beside))
  const seq = useRef(0)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [lineLost, setLineLost] = useState(false)
  const lineTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const fRef = useRef(f)
  fRef.current = f
  /** The price box he was last in: where a price pressed on a level goes. */
  const lastBox = useRef<Box>('entry0')
  const stopRef = useRef<HTMLInputElement>(null)
  const entryRef = useRef<HTMLInputElement>(null)
  const [missing, setMissing] = useState<string | null>(null)
  const fileRef = useRef<HTMLInputElement>(null)
  const closeRef = useRef<HTMLButtonElement>(null)

  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current)
      if (lineTimer.current) clearTimeout(lineTimer.current)
    },
    [],
  )

  const runCheck = useCallback(async (next: Form) => {
    const n = ++seq.current
    const b = bodyOf(next, accountRef.current, coinRef.current)
    if (!b.pair || !b.ladder.length) {
      setChecks(null)
      setCheckErr(null)
      setChecking(false)
      return
    }
    setChecking(true)
    try {
      const r = await plans.check(b)
      if (n !== seq.current) return
      setChecks(r.checks)
      setCheckErr(null)
    } catch (e) {
      if (n !== seq.current) return
      setChecks(null)
      setCheckErr(e instanceof ApiError && e.status === 404 ? 'This server doesn’t check tickets yet, so one can be saved but not placed.' : `The ticket check didn’t answer: ${errText(e)}`)
    } finally {
      if (n === seq.current) setChecking(false)
    }
  }, [])

  const schedule = (next: Form) => {
    if (timer.current) clearTimeout(timer.current)
    setChecking(true)
    setArmed(false)
    timer.current = setTimeout(() => void runCheck(next), 250)
  }

  const maxRisk = planRiskPct(state)
  const startRisk = Math.min(0.5, maxRisk)
  const sized = (x: Form): Form => sizedTo(x, state.stats[accountRef.current].size, startRisk)

  const change = (to: Form) => {
    const next = sized(to)
    fRef.current = next
    setMissing(null)
    setF(next)
    press.clear()
    schedule(next)
  }
  const update = (patch: Partial<Form>) => change({ ...fRef.current, ...patch })
  const setPrice = (box: Box, to: string) => change(setBox(fRef.current, box, to))
  /** A size typed by hand stands: the risk follows it instead. */
  const setRungSize = (i: number, size: string) => update({ risk: null, ladder: fRef.current.ladder.map((r, k) => (k === i ? { ...r, size } : r)) })
  const setRange = (patch: Partial<RangeF>) => update({ range: { ...fRef.current.range!, ...patch } })

  // The chart moves a line, or fills the box he is in. Escape puts the whole draft back as it was picked up.
  const held = useRef<Form | null>(null)
  const changeRef = useRef(change)
  changeRef.current = change
  useImperativeHandle(
    hands,
    () => ({
      grab: () => void (held.current = fRef.current),
      move: (box, to) => changeRef.current(setBox(fRef.current, box, to)),
      step: (box, steps) => {
        const from = num(boxValue(fRef.current, box))
        if (from != null) changeRef.current(setBox(fRef.current, box, nudge(from, steps)))
      },
      back: () => held.current && changeRef.current(held.current),
    }),
    [],
  )
  /** For every box that takes a price: which one it is, for the chart and for a price pressed on a level. */
  const boxed = (box: Box) => ({
    onFocus: () => {
      lastBox.current = box
      onBox({ box, name: boxName(box, fRef.current) })
    },
    // Pressing the chart takes the focus and gives it back, so the box is only left when nothing has it a moment later.
    onBlur: () => setTimeout(() => !document.activeElement?.hasAttribute('data-box') && onBox(null)),
    'data-box': box,
    inputMode: 'decimal' as const,
    autoComplete: 'off',
  })

  // Another account: the same share of it is another size.
  const sizedFor = useRef(account)
  useEffect(() => {
    if (sizedFor.current === account) return
    sizedFor.current = account
    if (fRef.current.risk != null) update({})
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [account])

  const wanted = useRef(want?.n ?? 0)
  useEffect(() => {
    if (!want || want.n === wanted.current) return
    wanted.current = want.n
    if (want.side) update({ side: want.side })
    if (want.focus && matchMedia('(min-width: 1024px)').matches) entryRef.current?.focus()
    if (want.price != null) {
      setPrice(want.box ?? lastBox.current, String(want.price))
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [want])

  // The journal changed (a refresh, a close, a sync): re-check the plan on screen against it.
  useEffect(() => {
    if (bodyOf(fRef.current, account, coin).ladder.length) void runCheck(fRef.current)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshCount, state.rows.length, account])

  // Another coin on the chart: its own draft, or an empty ticket.
  const shownCoin = useRef(coin)
  useEffect(() => {
    if (shownCoin.current === coin) return
    shownCoin.current = coin
    const next = draftOf(coin) ?? { ...BLANK, side: fRef.current.side }
    away.current = null
    setLine('')
    setSource('manual')
    setShot(null)
    setArmed(false)
    press.clear()
    setFRaw(next)
    seq.current++
    setChecks(null)
    void runCheck(next)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [coin, runCheck])

  // "Write a ticket" from another page: the idea's ladder, stop and target go into the ticket.
  useEffect(() => {
    if (!handoff || handoff.n === handledHandoff || tickerOf(handoff.pair).toUpperCase() !== coin.toUpperCase()) return
    handledHandoff = handoff.n
    const next: Form = {
      side: handoff.side,
      ladder: handoff.ladder.length ? handoff.ladder.map((r) => ({ price: str(r.price), size: r.size != null ? sizeStr(r.size) : '' })) : [EMPTY_RUNG],
      stop: str(handoff.stop),
      targets: [{ price: str(handoff.target), share: '100' }],
      byHand: false,
      note: handoff.note ?? '',
      postOnly: handoff.postOnly,
      risk: handoff.ladder.some((r) => r.size != null) ? null : undefined,
    }
    setAccount(handoff.account)
    accountRef.current = handoff.account
    setLine('')
    setSource('manual')
    setShot(null)
    press.clear()
    const whole = sized(next)
    setF(whole)
    void runCheck(whole)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [handoff, coin, runCheck])

  // A line or a screenshot can name another coin and account: the ticket follows it.
  const take = (next: Form, pair: string, acct: unknown) => {
    if (acct === 'breakout' || acct === 'propr') {
      setAccount(acct)
      accountRef.current = acct
    }
    const to = pair.trim().toUpperCase()
    if (to && to !== coinRef.current.toUpperCase()) {
      saveDraft(to, next)
      onCoin(to)
    } else {
      setF(next)
      schedule(next)
    }
  }
  const takeRef = useRef(take)
  takeRef.current = take
  const sizedRef = useRef(sized)
  sizedRef.current = sized

  // The one-line parser fills a single-rung plan; the size stays as it was.
  const onLine = (v: string) => {
    setLine(v)
    setLineLost(false)
    if (lineTimer.current) clearTimeout(lineTimer.current)
    if (!v.trim()) return
    lineTimer.current = setTimeout(async () => {
      try {
        const r = await api<GateResponse>('/api/gate', { body: { line: v } })
        const d = r.draft
        const prev = fRef.current
        const next: Form = {
          ...prev,
          side: d.side === 'long' || d.side === 'short' ? d.side : prev.side,
          ladder: [{ price: str(d.entry), size: prev.ladder[0]?.size ?? '' }],
          stop: str(d.stop),
          range: null,
          targets: [{ price: str(d.target), share: '100' }],
          byHand: false,
        }
        setSource('manual')
        takeRef.current(sized(next), str(d.pair), d.account)
      } catch {
        // The fields stay as they are.
        setLineLost(true)
      }
    }, 250)
  }

  const readShot = useCallback(
    async (file: File | null | undefined) => {
      if (!file || !file.type.startsWith('image/')) return
      shotWait.current?.abort()
      const wait = (shotWait.current = new AbortController())
      // The plan as the screenshot found it: coin, side and prices (sizes follow the account by themselves).
      const plan = () => JSON.stringify([shownCoin.current, fRef.current.side, fRef.current.ladder.map((r) => r.price), fRef.current.stop, fRef.current.targets.map((t) => t.price)])
      const before = plan()
      setShot({ text: 'Reading the screenshot…' })
      try {
        const fd = new FormData()
        fd.append('image', await shrink(file))
        const r = await api<{ fields?: Record<string, unknown>; ask?: AskView }>('/api/screenshot', { form: fd })
        if (r.ask) setShot({ text: 'Claude is reading the screenshot. This takes a few minutes; you can type the fields meanwhile.' })
        const a = r.ask ? await waitForAsk(r.ask.id, wait.signal) : null
        if (wait.signal.aborted) return
        if (a && a.state !== 'done') throw new Error(a.error ?? 'Claude never answered.')
        const x = r.fields ?? (a!.result as { fields: Record<string, unknown> }).fields
        const fill = () => {
          const prev = fRef.current
          const next: Form = {
            ...prev,
            side: x.side === 'long' || x.side === 'short' ? x.side : prev.side,
            ladder: [{ price: str(x.entry), size: prev.ladder[0]?.size ?? '' }],
            stop: str(x.stop),
            range: null,
            targets: [{ price: str(x.target), share: '100' }],
            byHand: false,
          }
          takeRef.current(sizedRef.current(next), str(x.pair), x.firm)
          setLine('')
          setSource('screenshot')
          const missing = ['entry', 'stop', 'target'].filter((k) => x[k] == null)
          setShot({
            text:
              'Read from the screenshot. Check every field before you save.' +
              (missing.length ? ` Not visible: ${missing.join(', ')}.` : '') +
              (x.status === 'closed' ? ' It looks closed: record it, then close it with its exit.' : '') +
              (typeof x.notes === 'string' && x.notes ? ' ' + x.notes : ''),
          })
        }
        // Never over what was typed while Claude was reading.
        if (plan() === before) fill()
        else setShot({ text: 'The screenshot is read. You changed the ticket meanwhile, so nothing was filled in.', fill })
      } catch (e) {
        if (wait.signal.aborted) return
        setShot({ text: `The screenshot wasn’t read. ${errText(e).replace(/\.?$/, '.')} Type the fields instead.`, error: true })
      }
    },
    [],
  )

  useEffect(() => {
    if (!state.vision) return
    const onPaste = (e: ClipboardEvent) => {
      const item = [...(e.clipboardData?.items ?? [])].find((i) => i.type.startsWith('image/'))
      if (item) void readShot(item.getAsFile())
    }
    document.addEventListener('paste', onPaste)
    return () => document.removeEventListener('paste', onPaste)
  }, [state.vision, readShot])

  const body = useMemo(() => bodyOf(f, account, coin), [f, account, coin])
  const ctx = mathCtx(state, account)
  const local = useMemo(() => planMath(body, ctx), [body, ctx.account, ctx.dayRoomUsd, ctx.ddRoomUsd]) // eslint-disable-line react-hooks/exhaustive-deps
  const m = !checking && checks?.math ? withShares(checks.math, local) : local
  const hasRung = body.ladder.length > 0
  const hasStop = stopValid(body.side, body.ladder, body.stop)
  const lock = lockFor(state.cooldown, body.pair, now)
  const lockLeft = lock ? timeLeft(lock.until, now) : null
  const canSave = hasRung && !!body.pair && !busy
  const past = !checking && checks?.limit?.beyond ? checks.limit : null
  const wrong = wrongWay(f)
  const gap = isBlank(f) ? null : ladderGap(f)
  const [tooMuch, setTooMuch] = useState(false)
  // Where it goes: an account that may send gets an order for his OK, any other keeps the plan as before.
  const types = account === 'propr' ? (listed.data ?? []) : []
  const more = types.filter((t) => t.id !== 'limit' && t.id !== 'ladder')
  // A trailing stop is for an open position, so it is never part of the draft.
  const [trailing, setTrailing] = useState(false)
  const trail = trailing && more.some((t) => t.id === 'trail')
  const advanced = f.type && more.length ? f.type : null
  const type = advanced ?? (f.ladder.length > 1 ? 'ladder' : 'limit')
  const homes = types.length ? sendAccounts(state, proposals.data?.modes) : []
  const home = homes.find((a) => a.id === f.on) ?? homes[0] ?? null
  const cant = home && !gap ? whyNotSend(f, body, type) : null
  const off = advanced ? more.find((t) => t.id === advanced && !t.available) : null
  const sends = !!home && (advanced != null || (home.mode !== 'dry' && !cant))
  // Post-only is for an order at the exchange, so a plan that is only kept doesn't ask for it.
  const canRest = !advanced && home?.mode !== 'dry' && !!types.find((t) => t.id === type)?.post_only
  const postOnly = canRest && !!f.postOnly
  const fills = postOnly && sends ? postOnlyFills(f, body.ladder, mark) : null
  // Another account the plan goes to as well: ready once its own check passed.
  const others = useMemo<AcctId[]>(() => (['propr', 'breakout'] as const).filter((a) => a !== account), [account])
  const [ready, setReady] = useState<Partial<Record<AcctId, Other | null>>>({})
  const onReady = useCallback((id: AcctId, o: Other | null) => setReady((r) => ({ ...r, [id]: o })), [])
  const also = others.filter((a) => f.also?.includes(a))
  const alsoReady = also.flatMap((a) => (ready[a]?.ok ? [ready[a]!.body] : []))
  const placeable = canSave && hasStop && !wrong && !gap && !tooMuch && !checking
  const canPlace = placeable && !!checks?.ok && !checkErr && !lock && !fills && !(advanced && (cant || off))
  /** One account refused doesn't stop the other. */
  const canPlaceAny = canPlace || (placeable && alsoReady.length > 0)
  const setLev = checks?.gate?.per[body.account]?.setLev

  const reset = () => {
    seq.current++
    if (timer.current) clearTimeout(timer.current)
    setF({ ...BLANK, range: fRef.current.range ? { ...fRef.current.range, first: '', last: '', size: '' } : null, ladder: fRef.current.range ? [EMPTY_RUNG, EMPTY_RUNG] : [EMPTY_RUNG], side: fRef.current.side, risk: fRef.current.risk ?? startRisk })
    setMissing(null)
    away.current = null
    setLine('')
    setSource('manual')
    setShot(null)
    setChecks(null)
    setCheckErr(null)
    setChecking(false)
    setArmed(false)
  }

  const order = () => orderBody({ ...f, postOnly }, body, { type, account: home!.id, riskUsd: m?.lossUsd ?? 0, leverage: setLev ?? null })
  /** Asks for the order. The server makes it a proposal, or writes it down on a test account. */
  const send = () => {
    if (press.locked) return
    setDoing('place')
    void press.run(
      async (request) => {
        const r = await ordersApi.place(order(), request)
        proposals.refetch()
        reset()
        return placedText(r)
      },
      { recheck: proposals.refetch, failed: 'Not asked for' },
    )
  }

  /** The plan on every ticked account whose check passed, each answered by itself. */
  const placeAll = () => {
    if (press.locked) return
    setDoing('place')
    const list = [...(canPlace ? [body] : []), ...alsoReady]
    const group = crypto.randomUUID()
    void press.run(
      async (request) => {
        const said: string[] = []
        for (const b of list) {
          const name = accountName(state, b.account)
          try {
            if (sends && b === body) {
              said.push(`${home.label}: ${placedText(await ordersApi.place(order(), request))}`)
              proposals.refetch()
              continue
            }
            const r = await plans.save({ ...b, group, note: f.note.trim() || undefined, place: true })
            setState(r.state)
            if (r.plan?.id && !said.length) researchPlan(r.plan.id)
            said.push(r.saved === 'placed' ? `${name}: placed.` : `${name}: not placed. ${(r.checks?.blocks ?? r.plan?.checks?.blocks ?? []).join(' ')}`)
          } catch (e) {
            // With one plan in, a second press would write it twice: this one is named and left.
            if (!said.length) throw e
            said.push(`${name}: not saved, ${errText(e)}`)
          }
        }
        reset()
        return said.join(' ')
      },
      { recheck: refresh, failed: 'Not saved' },
    )
  }

  const save = (mode: 'draft' | 'place' | 'filled') => {
    if (press.locked) return
    setDoing(mode)
    void press.run(
      async () => {
        const r = await plans.save({ ...body, note: f.note.trim() || undefined, place: mode !== 'draft', filled: mode === 'filled' || undefined })
        setState(r.state)
        // Research the plan once, draft, placed or refused. Fire and forget: saving and placing never wait on it.
        if (r.plan?.id) {
          setSaved({ id: r.plan.id, pair: r.plan.pair ?? body.pair, side: r.plan.side ?? body.side })
          researchPlan(r.plan.id)
        }
        reset()
        const why = r.checks?.blocks ?? r.plan?.checks?.blocks ?? []
        if (r.saved === 'placed') return mode === 'filled' ? 'Ticket placed and logged as open.' : 'Ticket placed. It’s in the journal as planned.'
        return r.saved === 'refused' ? `Ticket saved, not placed. ${why.join(' ')}` : 'Ticket saved as a draft.'
      },
      { recheck: refresh, failed: 'Not saved' },
    )
  }

  // A position already on the exchange: a record of a fact, not an order. It still needs a stop.
  const recordEntered = () => {
    if (!hasStop || !local || press.locked) return
    setDoing('record')
    void press.run(
      async () => {
        const r = await api<{ saved: string; state: DeskState }>('/api/trades', {
          body: {
            account: body.account,
            pair: body.pair,
            side: body.side,
            entry: local.avgEntry,
            stop: body.stop,
            target: body.target,
            risk_pct: local.lossPct,
            note: f.note.trim(),
            line,
            source,
            kind: 'override',
          },
        })
        setState(r.state)
        reset()
        return 'Recorded as a position already on the exchange.'
      },
      { recheck: refresh, failed: 'Not recorded' },
    )
  }

  const blocks = checks?.blocks ?? []
  const loss = m?.lossUsd ?? null
  const gain = loss != null ? (m?.gainUsd ?? null) : null
  /** This server reads one target, so the others would be lost. */
  const oneTarget = !checking && checks?.math != null && checks.math.gainUsd === undefined && ((body.targets?.length ?? 0) > 1 || !!body.restByHand)

  // What is typed, on the chart, each line saying what it is.
  const typed = useMemo<PriceLevel[]>(() => formLines(f, coin, { lossUsd: loss, entry: entryOf(f) }), [f, coin, loss])
  useEffect(() => onLines(typed), [typed, onLines])

  // On a phone the ticket covers the page: the keyboard starts at its close button, and Escape closes it.
  useEffect(() => {
    if (!open) return
    closeRef.current?.focus()
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose()
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [open, onClose])

  const ladder = f.ladder.length > 1
  /** Another type from the list, one price and its own boxes. */
  const toType = (id: string) => {
    setTrailing(id === 'trail')
    if (id === 'trail' || id === f.type) return
    // One that starts now is worked out from the price now.
    const one = (TYPE_INFO[id]?.entry !== 'At about' && f.ladder[0]!.price) || (mark != null ? String(mark) : '')
    change({ ...f, type: id, algo: { ...startAlgo(id), ...(f.algo?.limit ? { limit: f.algo.limit } : {}) }, range: null, ladder: [{ price: one, size: f.risk === null ? sizeStr(m?.totalSize ?? 0) : '' }] })
  }
  const toLimit = () => {
    setTrailing(false)
    if (!ladder) return f.type && update({ type: undefined })
    away.current = f.range ?? null
    update({ type: undefined, range: null, ladder: [{ price: f.ladder[0]!.price, size: f.risk === null ? sizeStr(m?.totalSize ?? 0) : '' }] })
  }
  const toLadder = () => {
    setTrailing(false)
    if (ladder) return
    const next = asRange({ ...f, type: undefined })
    change({ ...next, range: { ...next.range!, ...(away.current ? { last: away.current.last, count: away.current.count, weight: away.current.weight } : {}) } })
  }
  const entry = entryOf(f)
  const stop = num(f.stop)
  const stopAway = entry && stop ? String(Number((Math.abs(stop / entry - 1) * 100).toFixed(2))) : ''
  const several = f.targets.length > 1 || f.byHand
  const total = f.ladder.reduce((t, r) => t + (num(r.size) ?? 0), 0)
  const risk = f.risk === undefined ? (f.ladder.every((r) => !r.size) ? startRisk : null) : f.risk
  const riskShown = risk ?? m?.lossPct ?? null
  const line0 = accountLine(state, account)
  const word = f.side === 'long' ? 'long' : 'short'

  // The button always answers: what is still missing, or it places.
  const go = () => {
    if (busy) return
    if (!f.ladder.some((r) => num(r.price))) {
      setMissing('Set an entry price first.')
      entryRef.current?.focus()
    } else if (!hasStop) {
      setMissing(`Set a stop ${word === 'long' ? 'below' : 'above'} the entry. No ticket goes in without one.`)
      stopRef.current?.focus()
    } else if (!hasRung) setMissing('Set a size, or a risk to work it out from.')
    else if (also.length ? canPlaceAny : canPlace) also.length ? placeAll() : sends ? send() : save('place')
  }
  const results: [string, string, string?][] =
    loss == null
      ? []
      : [
          ['If the stop is hit', usdSigned(-loss), 'text-red-text'],
          ...(gain != null ? [[f.targets.length > 1 ? 'At the targets' : 'At the target', usdSigned(gain), 'text-green-text'] as [string, string, string]] : []),
          ['Reward to risk', m?.rrFull == null ? 'No target' : fmt(m.rrFull, 1)],
          ...(ladder ? [['Average entry', px(m?.avgEntry)] as [string, string]] : []),
          ...(checks?.limit && !checking ? [[HITS[checks.limit.by], px(checks.limit.price), past ? 'text-red-text' : undefined] as [string, string, string?]] : []),
          ...(checks?.fees && !checking ? [[`Fees, in and out at ${fmt(checks.fees.pct, 3)}%`, `$${checks.fees.entryUsd.toFixed(2)} + $${checks.fees.exitUsd.toFixed(2)}`] as [string, string]] : []),
          ['Left today after it', !line0.known ? '—' : usd(line0.leftToday - loss)],
          ['Above the floor after it', !line0.known ? '—' : usd(line0.aboveFloor - loss)],
        ]

  return (
    <Panel className="trade-ticket" open={open} label="Ticket">
      <div className="tabs">
        <button type="button" aria-pressed={!ladder && !advanced && !trail} onClick={toLimit}>
          Limit
        </button>
        <button type="button" aria-pressed={ladder && !trail} onClick={toLadder}>
          Ladder
        </button>
        {more.length > 0 && (
          <button type="button" aria-pressed={!!advanced || trail} onClick={() => !advanced && !trail && toType(more.find((t) => t.available)?.id ?? more[0]!.id)}>
            Advanced
          </button>
        )}
        <span className="tabs-end">
          <button ref={closeRef} type="button" className="btn btn--quiet ticket-close" onClick={onClose}>
            Close, keep draft
          </button>
        </span>
      </div>
      {trail && (
        <PanelBody className="tk overflow-y-auto">
          <div className="tk-part">
            <Advanced types={more} type="trail" algo={{}} pick={toType} set={() => {}} />
            <TrailHere state={state} coin={coin} market={market} />
          </div>
        </PanelBody>
      )}
      <PanelBody className={`tk overflow-y-auto ${trail ? 'tk--away' : ''}`}>
        <div className="tk-part">
        <div role="group" aria-label="Side" className="sides">
          <button type="button" data-tone="green" aria-pressed={f.side === 'long'} onClick={() => update({ side: 'long' })}>
            Long
          </button>
          <button type="button" data-tone="red" aria-pressed={f.side === 'short'} onClick={() => update({ side: 'short' })}>
            Short
          </button>
        </div>

        {advanced && <Advanced types={more} type={advanced} algo={f.algo ?? {}} pick={toType} set={(algo) => setF({ ...f, algo })} />}
        {f.range ? (
          <RangeFields range={f.range} set={setRange} boxed={boxed} first={entryRef} text={rangeText(f.ladder, coin)} />
        ) : (
          f.ladder.map((r, i) => {
            const price = (
              <label key={i} className="field-in">
                <span>{advanced ? TYPE_INFO[advanced]?.entry ?? 'Entry' : `Entry${ladder ? ` ${i + 1}` : ''}`}</span>
                <PriceInput ref={i === 0 ? entryRef : undefined} value={r.price} {...boxed(`entry${i}`)} onChange={(e) => setPrice(`entry${i}`, e.target.value)} placeholder="Required" />
                {!ladder && mark != null && (
                  <button type="button" className="field-btn" onClick={() => setPrice('entry0', String(mark))} title="Use the price now">
                    Last
                  </button>
                )}
              </label>
            )
            return ladder ? (
              <div key={i} className="rung">
                {price}
                <label className="field-in">
                  <span>Size</span>
                  <input value={r.size} onChange={(e) => setRungSize(i, e.target.value)} inputMode="decimal" autoComplete="off" placeholder="0" />
                </label>
                <button type="button" className="row-x" onClick={() => update({ ladder: f.ladder.filter((_, k) => k !== i) })} aria-label={`Remove entry ${i + 1}`}>
                  Remove
                </button>
              </div>
            ) : (
              price
            )
          })
        )}
        {ladder && !f.range && <Button onClick={() => change(asRange(f))}>Set by start and end price</Button>}

        <div className="pair">
          <label className="field-in">
            <span>Stop</span>
            <PriceInput ref={stopRef} value={f.stop} {...boxed('stop')} onChange={(e) => setPrice('stop', e.target.value)} placeholder="Required" />
          </label>
          <Twin label="Stop, percent from the entry" unit="%" value={stopAway} disabled={!entry} onType={(n) => entry && n > 0 && n < 100 && setPrice('stop', stopAt(f.side, entry, n))} />
        </div>
        {f.targets.map((t, i) => {
          const name = f.targets.length > 1 ? `Target ${i + 1}` : 'Target'
          const r = multipleOf(f.side, entry, stop, num(t.price))
          return (
            <div key={i} className={several ? 'pair pair--share' : 'pair'}>
              <label className="field-in">
                <span>{name}</span>
                <PriceInput value={t.price} {...boxed(`target${i}`)} onChange={(e) => setPrice(`target${i}`, e.target.value)} placeholder="Optional" />
              </label>
              <Twin label={`${name}, times the risk`} unit="R" value={r == null ? '' : String(Number(r.toFixed(several ? 1 : 2)))} disabled={multipleOf(f.side, entry, stop, entry) == null} onType={(n) => entry && stop && n > 0 && setPrice(`target${i}`, targetAt(f.side, entry, stop, n))} />
              {several && (
                <label className="field-in twin">
                  <input value={t.share} onChange={(e) => update({ targets: f.targets.map((x, k) => (k === i ? { ...x, share: e.target.value } : x)) })} inputMode="decimal" autoComplete="off" aria-label={`${name}, share of the position`} />
                  <span>%</span>
                </label>
              )}
              {f.targets.length > 1 && (
                <button type="button" className="row-x" onClick={() => change(dropTarget(f, i))} aria-label={`Remove ${name.toLowerCase()}`} title="Remove">
                  ×
                </button>
              )}
            </div>
          )
        })}
        {f.targets.some((t) => t.price) && (
          <div className="target-more">
            {f.targets.length < MAX_TARGETS && (
              <button type="button" className="link-btn" onClick={() => change(addTarget(f))}>
                Add a target
              </button>
            )}
            <label>
              <input type="checkbox" checked={f.byHand} onChange={(e) => update({ byHand: e.target.checked, targets: f.targets.length === 1 && !e.target.checked ? [{ ...f.targets[0]!, share: EMPTY_TARGET.share }] : f.targets })} />
              I’ll close the rest by hand
            </label>
          </div>
        )}

        <div className="risk">
          <label htmlFor="ticket-risk">Risk</label>
          <input
            id="ticket-risk"
            type="range"
            className="slider"
            min={0.05}
            max={maxRisk}
            step={0.05}
            value={Math.min(maxRisk, riskShown ?? startRisk)}
            style={{ '--v': `${(Math.min(maxRisk, riskShown ?? startRisk) / maxRisk) * 100}%` } as CSSProperties}
            aria-valuetext={`${fmt(riskShown)}% of the account`}
            onChange={(e) => update({ risk: Number(e.target.value) })}
          />
          <output className="field-out">{riskShown != null ? `${fmt(riskShown)}%` : '—'}</output>
        </div>
        <div role="group" aria-label="Risk, share of the account" className="quarters">
          {[0.25, 0.5, 0.75, 1].map((k) => (
            <button key={k} type="button" aria-pressed={risk === k * maxRisk} onClick={() => update({ risk: k * maxRisk })}>
              {fmt(k * maxRisk)}%
            </button>
          ))}
        </div>

        <label className="size">
          <span>Size</span>
          {ladder ? (
            f.range ? (
              <input value={f.risk === null ? f.range.size : total ? String(Number(total.toPrecision(4))) : ''} onChange={(e) => update({ risk: null, range: { ...f.range!, size: e.target.value } })} inputMode="decimal" autoComplete="off" placeholder="0" aria-label={`Size of the whole ladder, ${coin}`} />
            ) : (
              <output>{m ? fmt(m.totalSize, 4) : '0'}</output>
            )
          ) : (
            <input value={f.ladder[0]!.size} onChange={(e) => setRungSize(0, e.target.value)} inputMode="decimal" autoComplete="off" placeholder="0" aria-label={`Size, ${coin}`} />
          )}
          <b>{coin}</b>
          <small>{m?.notional ? `${usd(m.notional)}, ${risk != null ? 'worked out from the stop' : 'typed by you'}` : 'Worked out from the stop'}</small>
        </label>

        {canRest && (
          <div className="also-on">
            <label title="The exchange refuses it if it would fill right away">
              <input type="checkbox" checked={!!f.postOnly} onChange={(e) => update({ postOnly: e.target.checked || undefined })} />
              Post-only, never fills right away
            </label>
          </div>
        )}
        {!wrong && !postOnly && (advanced ? advanced === 'market' && hasRung : crossing(f.side, body.ladder, mark).length > 0) && <RightAway market={advanced === 'market'} coin={market} form={f} ladder={advanced ? body.ladder.map((r) => ({ ...r, price: f.side === 'long' ? Number.MAX_SAFE_INTEGER : Number.MIN_VALUE })) : body.ladder} set={(maxSlip) => setF({ ...fRef.current, maxSlip })} onTooMuch={setTooMuch} />}
        {others.map((id) => (
          <div key={id} className="also-on">
            <label>
              <input type="checkbox" checked={also.includes(id)} onChange={(e) => update({ also: e.target.checked ? [...(f.also ?? []), id] : (f.also ?? []).filter((a) => a !== id) })} />
              Also on {accountName(state, id)}
            </label>
            {also.includes(id) && !wrong && <AlsoOn state={state} id={id} form={f} pair={body.pair} startRisk={startRisk} now={now} onReady={onReady} />}
          </div>
        ))}
        {homes.length > 1 && (
          <label className="field-in">
            <span>Send to</span>
            <select value={home!.id} onChange={(e) => setF({ ...f, on: e.target.value })}>
              {homes.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.label}
                  {a.mode === 'dry' ? ', test account' : ''}
                </option>
              ))}
            </select>
          </label>
        )}
        <div className="tk-go">
        {line0.old && <p className="note note--warn">{accountName(state, account)} was last read {ago(line0.old)}, so the size and what is left are from then.</p>}
        <div className="tk-send">
        {loss != null && <span className="tk-loss tabular">
          <b className="text-red-text">{usdSigned(-loss)}</b> at the stop
        </span>}
        <button type="button" className={`go ${f.side === 'short' ? 'go--short' : ''}`} data-waits={!busy && !(hasRung && hasStop) || undefined} disabled={busy || !!wrong || !!gap || (hasRung && hasStop && !(also.length ? canPlaceAny : canPlace))} onClick={go}>
          {busy && doing === 'place' ? (sends ? 'Asking…' : 'Saving…') : checking && hasRung && hasStop ? 'Checking…' : also.length ? (sends ? `Send ${word} here, save it on ${also.length === 1 ? accountName(state, also[0]!) : `${also.length} more`}` : `Save ${word} ticket on ${Number(canPlace) + alsoReady.length || also.length + 1} ${Number(canPlace) + alsoReady.length === 1 ? 'account' : 'accounts'}`) : !sends ? `Save ${word} ticket` : home.mode === 'dry' ? `Write down ${word} ${more.find((t) => t.id === advanced)?.label ?? 'order'}` : `Send ${word} for approval`}
        </button>
        </div>
        <div role="status" aria-live="polite" className="contents">
          {wrong && <p className="note note--warn">{wrong}</p>}
          {!wrong && fills && <p className="note note--warn">{fills}</p>}
          {!wrong && gap && <p className="note note--warn">{gap}</p>}
          {!wrong && past && <p className="note note--warn">The stop is past the limit price: {LIMIT[past.by]} ends at {px(past.price)}, before it.</p>}
          {cant && (advanced || home?.mode !== 'dry') && hasRung && hasStop && <p className="note note--warn">{cant}{advanced ? '' : ' Until then it’s kept as a ticket.'}</p>}
          {oneTarget && <p className="note note--warn">This server keeps only the first target until it’s updated.</p>}
          {missing && <p className="note note--warn">{missing}</p>}
          {lock && (
            <p className="note note--warn">
              {lock.kind === 'day' ? 'New entries rest on every coin' : `New entries on ${body.pair} rest`}
              {lockLeft ? ` for ${lockLeft}` : ''}. You can save the ticket and place it afterwards.
            </p>
          )}
          {checkErr && <p className="note note--warn">{checkErr}</p>}
          {!wrong && !checking && checks && !checks.ok && hasRung && hasStop && blocks.length > 0 && (
            <ul className="note note--warn" aria-label="Not placeable as written">
              {blocks.map((b) => (
                <li key={b}>{b}</li>
              ))}
            </ul>
          )}
          {press.state.message && <p className={`note ${press.state.phase === 'failed' ? 'note--failed' : ''}`}>{press.state.message}</p>}
        </div>
        </div>

        {results.length > 0 && (
          <dl className="kv">
            {results.map(([k, v, tone]) => (
              <div key={k}>
                <dt>{k}</dt>
                <dd className={tone}>{v}</dd>
              </div>
            ))}
            {checks?.ok && !checking && setLev && account === 'propr' && (
              <div>
                <dt>Leverage to set</dt>
                <dd>{fmt(setLev, 1)}x</dd>
              </div>
            )}
          </dl>
        )}
        <ThesisFitLine state={state} pair={body.pair} side={body.side} server={checking ? null : checks?.thesis} now={now} />
        <div className="two">
          <Button disabled={!canSave} onClick={() => save('draft')}>
            {busy && doing === 'draft' ? 'Saving…' : 'Save draft'}
          </Button>
          <Button disabled={!canPlace} onClick={() => save('filled')} title="Places the ticket and logs it as open: it has already filled.">
            {busy && doing === 'filled' ? 'Saving…' : 'Already filled'}
          </Button>
        </div>
        {checks && !checks.ok && !checking && hasStop && !lock && (
          <Button disabled={busy} onClick={() => (armed ? recordEntered() : setArmed(true))}>
            {busy && doing === 'record' ? 'Recording…' : armed ? 'Press again to record it. It’s a record, not an order.' : 'I already entered it'}
          </Button>
        )}
        {saved && <SavedPlanResearch saved={saved} state={state} />}

        <label className="field-in">
          <span>Why</span>
          <input value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} maxLength={500} autoComplete="off" placeholder="For the journal" />
        </label>

        <details className="fill-from">
          <summary>Fill from a line{state.vision ? ' or a screenshot' : ''}</summary>
          <div className="grid gap-2 pt-1">
            <input
              aria-label="Fill from one line"
              aria-describedby="line-hint"
              value={line}
              onChange={(e) => onLine(e.target.value)}
              autoComplete="off"
              spellCheck={false}
              placeholder="propr eth long, price, sl and tp"
              className="w-full"
            />
            <span id="line-hint" role="status" className="text-xs text-text-secondary">
              {lineLost ? 'That line couldn’t be read, so nothing changed.' : 'Fills the price, the stop and the target. 1.234 is read as 1234.'}
            </span>
            {state.vision && (
              <div
                className={`drop text-sm ${over ? 'drop--over' : ''}`}
                onDragOver={(e) => {
                  e.preventDefault()
                  setOver(true)
                }}
                onDragLeave={() => setOver(false)}
                onDrop={(e) => {
                  e.preventDefault()
                  setOver(false)
                  void readShot(e.dataTransfer.files[0])
                }}
              >
                Drop or paste a screenshot of the position, or{' '}
                <button type="button" className="link-btn" onClick={() => fileRef.current?.click()}>
                  pick a file
                </button>
                .
                <input ref={fileRef} type="file" accept="image/png,image/jpeg,image/webp,image/gif" hidden onChange={(e) => (void readShot(e.target.files?.[0]), (e.target.value = ''))} />
              </div>
            )}
          </div>
        </details>
        {shot && (
          <p role={shot.error ? 'alert' : 'status'} className={`m-0 text-sm ${shot.error ? 'text-red-text' : 'text-text-muted'}`}>
            {shot.text}
            {shot.fill && (
              <>
                {' '}
                <button type="button" className="link-btn" onClick={shot.fill}>
                  Fill it in from the screenshot
                </button>
              </>
            )}
          </p>
        )}

        </div>
        <div className="tk-part">
        <div className="kv">
          <div>
            <span className="text-text-secondary">
              {accountName(state, account)}
              {line0.old && `, read ${ago(line0.old)}`}
            </span>
            <b className="font-semibold">{usd(line0.balance)}</b>
          </div>
        </div>
        <Gauge floor={line0.size - line0.floorRoom} start={line0.size} target={line0.target != null ? line0.size + line0.targetUsd : null} now={line0.balance} />
        <p className="m-0 text-xs text-text-secondary">{sends && home.mode !== 'dry' ? 'It waits for your OK in Running. Nothing is sent before you approve it.' : 'This saves the ticket. It sends no order.'}</p>
        </div>
      </PanelBody>
    </Panel>
  )
}

/** The research for the plan just saved, once there's something to say. */
function SavedPlanResearch({ saved, state }: { saved: { id: string; pair: string; side: Side }; state: DeskState }) {
  const { researchPending, researchMessage } = useDesk()
  const plan = state.plans?.find((p) => p.id === saved.id)
  if (planResearchView(plan, !!researchPending[saved.id], researchMessage[saved.id] ?? null).kind === 'hidden') return null
  return (
    <section aria-live="polite" className="flex flex-col gap-2 border-t border-border-subtle pt-3">
      <span className="label">
        Research on the {saved.pair} {saved.side} plan just saved
      </span>
      <PlanResearchView planId={saved.id} plan={plan} />
    </section>
  )
}
