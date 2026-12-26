// The ticket on Trade: the only way an entry reaches the journal. Side, one price or a ladder of them, a stop, a target
// and how much of the account to risk; the size is worked out from the stop, or typed. What is typed is kept per coin in
// this browser and drawn on the chart. The numbers come from the same maths the server checks with (src/journal/plan-math.ts), then from
// the server's own check. Placing logs a journal trade; nothing here talks to an exchange.
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { Button, Gauge, Panel, PanelBody } from '..'
import { accountLine, accountName } from '../../../lib/accountLine'
import { tickerOf } from '../../../lib/markets'
import { ApiError, api, errText, plans } from '../../../lib/api'
import { usePress } from '../../../lib/press'
import { useDesk } from '../../../lib/desk'
import type { PriceLevel } from '../../../lib/chart-levels'
import { readDraft, saveDraft } from '../../../lib/saved'
import { fmt, parseNum, px, usd, usdSigned } from '../../../lib/num'
import { lockFor, sizeLadderToRisk, timeLeft } from '../../../lib/position'
import { planResearchView } from '../../../lib/research'
import type { AcctId, DeskState, GateResponse, PlanBody, PlanChecks, PlanMath, Side } from '../../../lib/types'
import { ThesisFitLine } from '../research/ThesisFitLine'
import { PlanResearchView } from '../research/PlanResearchView'
import { cleanLadder, planMath, stopValid } from '../../../../../src/journal/plan-math.ts'

export const FIRM: Record<AcctId, string> = { breakout: 'Breakout', propr: 'Propr' }

type RungF = { price: string; size: string }
/** `risk` is the share of the account the stop may cost, in percent; null when the sizes were typed. */
type Form = { side: Side; ladder: RungF[]; stop: string; target: string; note: string; risk?: number | null }
const EMPTY_RUNG: RungF = { price: '', size: '' }
const BLANK: Form = { side: 'long', ladder: [EMPTY_RUNG], stop: '', target: '', note: '' }

const str = (v: unknown) => (v == null || v === '' || (typeof v === 'number' && !Number.isFinite(v)) ? '' : String(v))
const num = (s: string): number | null => {
  const n = parseNum(s)
  return Number.isFinite(n) ? n : null
}
/** A size rounded down to 4 significant digits, so sizing to the cap never lands a hair over it. */
const sizeStr = (x: number) => {
  if (!(x > 0)) return ''
  const step = 10 ** (Math.floor(Math.log10(x)) - 3)
  return String(Number((Math.floor(x / step) * step).toPrecision(4)))
}

const isForm = (v: unknown): v is Form => {
  const f = v as Form | null
  return typeof f === 'object' && f != null && (f.side === 'long' || f.side === 'short') && [f.stop, f.target, f.note].every((x) => typeof x === 'string') && Array.isArray(f.ladder) && f.ladder.length > 0 && f.ladder.every((r) => typeof r?.price === 'string' && typeof r.size === 'string')
}
const isBlank = (f: Form) => !f.stop && !f.target && !f.note && f.ladder.every((r) => !r.price && !r.size)

function bodyOf(f: Form, account: AcctId, pair: string): PlanBody {
  return {
    account,
    pair: pair.toUpperCase(),
    side: f.side,
    ladder: cleanLadder(f.ladder.map((r) => ({ price: num(r.price), size: num(r.size) }))),
    stop: num(f.stop),
    target: num(f.target),
  }
}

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
  if (server.lossUsd == null) return server
  const fix = (x: number | null, l: number | null | undefined) => (x != null ? x : l != null ? l : Infinity)
  return { ...server, dayUsedPct: fix(server.dayUsedPct, local?.dayUsedPct), ddUsedPct: fix(server.ddUsedPct, local?.ddUsedPct) }
}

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

/** The handoff already in the ticket, so coming back to Trade doesn't fill it again. */
let handledHandoff = 0

export function PlanForm({
  state,
  now,
  coin,
  mark,
  onCoin,
  onLines,
  onClose,
  open,
  want,
}: {
  state: DeskState
  now: number
  coin: string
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
  want: { n: number; side?: Side; price?: number; /** Put the keyboard on the entry, where the ticket stands beside the chart. */ focus?: boolean } | null
}) {
  const { setState, refresh, refreshCount, handoff, researchPlan, account, setAccount } = useDesk()
  const [f, setFRaw] = useState<Form>(() => readDraft(coin, isForm)?.data ?? BLANK)
  const coinRef = useRef(coin)
  coinRef.current = coin
  const accountRef = useRef(account)
  accountRef.current = account
  const setF = useCallback((next: Form, forCoin = coinRef.current) => {
    setFRaw(next)
    saveDraft(forCoin, isBlank(next) ? null : next)
  }, [])
  /** The rungs put away while the ticket is on Limit. */
  const away = useRef<RungF[]>([])
  const [line, setLine] = useState('')
  const [source, setSource] = useState<'manual' | 'screenshot'>('manual')
  const [checks, setChecks] = useState<PlanChecks | null>(null)
  const [checkErr, setCheckErr] = useState<string | null>(null)
  // A check is scheduled or in flight: the verdict on screen may be for what he typed a moment ago.
  const [checking, setChecking] = useState(false)
  const press = usePress()
  // Which button is waiting, so only that one says so.
  const [doing, setDoing] = useState<'draft' | 'place' | 'filled' | 'record'>('draft')
  const busy = press.locked
  const [armed, setArmed] = useState(false)
  const [shot, setShot] = useState<{ text: string; error?: boolean } | null>(null)
  const [over, setOver] = useState(false)
  // The plan just saved, whose research lands under the numbers (docs/research-spec.md, research per plan).
  const [saved, setSaved] = useState<{ id: string; pair: string; side: Side } | null>(null)
  const seq = useRef(0)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [lineLost, setLineLost] = useState(false)
  const lineTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const fRef = useRef(f)
  fRef.current = f
  /** The price box he was last in: where a price pressed on a level goes. */
  const lastBox = useRef<'entry' | 'stop' | 'target'>('entry')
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
      setCheckErr(e instanceof ApiError && e.status === 404 ? 'This server doesn’t check plans yet, so a plan can be saved but not placed.' : `The plan check didn’t answer: ${errText(e)}`)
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
  /** With a share of the account picked, the sizes follow the prices and the stop. */
  const sized = (x: Form): Form => {
    const risk = x.risk === undefined && x.ladder.every((q) => !q.size) ? startRisk : (x.risk ?? null)
    if (risk == null) return { ...x, risk }
    const ok = x.ladder.map((q) => num(q.price)).map((p) => p != null && p > 0)
    const rungs = x.ladder.flatMap((q, i) => (ok[i] ? [{ price: num(q.price)!, size: null }] : []))
    const sizes = sizeLadderToRisk(x.side, rungs, num(x.stop), (risk / 100) * state.stats[accountRef.current].size)
    let k = 0
    return { ...x, risk, ladder: x.ladder.map((q, i) => ({ ...q, size: sizes && ok[i] ? sizeStr(sizes[k++]!) : '' })) }
  }

  const update = (patch: Partial<Form>) => {
    const next = sized({ ...fRef.current, ...patch })
    setMissing(null)
    setF(next)
    press.clear()
    schedule(next)
  }
  /** A size typed by hand stands: the risk follows it instead. */
  const setRungSize = (i: number, size: string) => update({ risk: null, ladder: fRef.current.ladder.map((r, k) => (k === i ? { ...r, size } : r)) })
  const setRung = (i: number, patch: Partial<RungF>) => update({ ladder: fRef.current.ladder.map((r, k) => (k === i ? { ...r, ...patch } : r)) })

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
      const p = String(want.price)
      if (lastBox.current === 'entry') setRung(0, { price: p })
      else update({ [lastBox.current]: p })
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
    const next = readDraft(coin, isForm)?.data ?? { ...BLANK, side: fRef.current.side }
    away.current = []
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

  // "Write a plan" from another page: the idea's ladder, stop and target go into the ticket.
  useEffect(() => {
    if (!handoff || handoff.n === handledHandoff || tickerOf(handoff.pair).toUpperCase() !== coin.toUpperCase()) return
    handledHandoff = handoff.n
    const next: Form = {
      side: handoff.side,
      ladder: handoff.ladder.length ? handoff.ladder.map((r) => ({ price: str(r.price), size: r.size != null ? sizeStr(r.size) : '' })) : [EMPTY_RUNG],
      stop: str(handoff.stop),
      target: str(handoff.target),
      note: handoff.note ?? '',
      risk: handoff.ladder.some((r) => r.size != null) ? null : undefined,
    }
    setAccount(handoff.account)
    accountRef.current = handoff.account
    setLine('')
    setSource('manual')
    setShot(null)
    press.clear()
    setF(next)
    void runCheck(next)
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
          target: str(d.target),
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
      setShot({ text: 'Reading the screenshot…' })
      try {
        const fd = new FormData()
        fd.append('image', await shrink(file))
        const { fields: x } = await api<{ fields: Record<string, unknown> }>('/api/screenshot', { form: fd })
        const prev = fRef.current
        const next: Form = {
          ...prev,
          side: x.side === 'long' || x.side === 'short' ? x.side : prev.side,
          ladder: [{ price: str(x.entry), size: prev.ladder[0]?.size ?? '' }],
          stop: str(x.stop),
          target: str(x.target),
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
      } catch (e) {
        setShot({ text: `Couldn’t read the screenshot: ${errText(e)}. Type the fields instead.`, error: true })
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
  const canPlace = canSave && hasStop && !checking && !!checks?.ok && !checkErr && !lock
  const setLev = checks?.gate?.per[body.account]?.setLev

  const reset = () => {
    seq.current++
    if (timer.current) clearTimeout(timer.current)
    setF({ ...BLANK, side: fRef.current.side, risk: fRef.current.risk ?? startRisk })
    setMissing(null)
    away.current = []
    setLine('')
    setSource('manual')
    setShot(null)
    setChecks(null)
    setCheckErr(null)
    setChecking(false)
    setArmed(false)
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
        if (r.saved === 'placed') return mode === 'filled' ? 'Plan placed and logged as open.' : 'Plan placed. It’s in the journal as planned.'
        return r.saved === 'refused' ? `Plan saved, not placed. ${why.join(' ')}` : 'Plan saved as a draft.'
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
  const gain = loss != null && m?.rrFull != null ? loss * m.rrFull : null

  // What is typed, on the chart, each line saying what it is.
  const typed = useMemo<PriceLevel[]>(() => {
    const entries = f.ladder.filter((r) => num(r.price))
    return [
      ...entries.map((r) => ({ price: num(r.price)!, label: 'Entry · your ticket', kind: 'entry' as const, tag: r.size ? `Entry ${fmt(num(r.size), 4)} ${coin}` : 'Entry' })),
      ...(num(f.stop) ? [{ price: num(f.stop)!, label: 'Stop · your ticket', kind: 'stop' as const, tag: loss != null ? `Stop ${usdSigned(-loss)}` : 'Stop' }] : []),
      ...(num(f.target) ? [{ price: num(f.target)!, label: 'Target · your ticket', kind: 'target' as const, tag: m?.rrFull != null ? `Target ${fmt(m.rrFull, 1)}R` : 'Target' }] : []),
    ]
  }, [f.ladder, f.stop, f.target, coin, loss, m?.rrFull])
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
  const toLimit = () => {
    if (!ladder) return
    away.current = f.ladder.slice(1)
    update({ ladder: f.ladder.slice(0, 1) })
  }
  const toLadder = () => {
    if (ladder) return
    update({ ladder: [...f.ladder, ...(away.current.length ? away.current : [EMPTY_RUNG])] })
  }
  const entry = m?.avgEntry ?? null
  const stopAt = num(f.stop)
  const stopAway = entry && stopAt ? `${fmt(Math.abs(stopAt / entry - 1) * 100)}%` : '—'
  const risk = f.risk === undefined ? (f.ladder.every((r) => !r.size) ? startRisk : null) : f.risk
  const riskShown = risk ?? m?.lossPct ?? null
  const line0 = accountLine(state, account)
  const word = f.side === 'long' ? 'long' : 'short'

  // The button always answers: what is still missing, or it places.
  const go = () => {
    if (busy) return
    if (!num(f.ladder[0]?.price ?? '')) {
      setMissing('Set an entry price first.')
      entryRef.current?.focus()
    } else if (!hasStop) {
      setMissing(`Set a stop ${word === 'long' ? 'below' : 'above'} the entry. No plan goes in without one.`)
      stopRef.current?.focus()
    } else if (!hasRung) setMissing('Set a size, or a risk to work it out from.')
    else if (canPlace) save('place')
  }
  const results: [string, string, string?][] =
    loss == null
      ? []
      : [
          ['If the stop is hit', usdSigned(-loss), 'text-red-text'],
          ...(gain != null ? [['At the target', usdSigned(gain), 'text-green-text'] as [string, string, string]] : []),
          ['Reward to risk', m?.rrFull == null ? 'No target' : fmt(m.rrFull, 1)],
          ...(ladder ? [['Average entry', px(m?.avgEntry)] as [string, string]] : []),
          ['Left today after it', !line0.known ? '—' : usd(line0.leftToday - loss)],
          ['Above the floor after it', !line0.known ? '—' : usd(line0.aboveFloor - loss)],
        ]

  return (
    <Panel className="trade-ticket" open={open} label="Ticket">
      <div className="tabs">
        <button type="button" aria-pressed={!ladder} onClick={toLimit}>
          Limit
        </button>
        <button type="button" aria-pressed={ladder} onClick={toLadder}>
          Ladder
        </button>
        <span className="tabs-end">
          <button ref={closeRef} type="button" className="btn btn--quiet ticket-close" onClick={onClose}>
            Close, keep draft
          </button>
        </span>
      </div>
      <PanelBody className="tk overflow-y-auto">
        <div className="tk-part">
        <div role="group" aria-label="Side" className="sides">
          <button type="button" data-tone="green" aria-pressed={f.side === 'long'} onClick={() => update({ side: 'long' })}>
            Long
          </button>
          <button type="button" data-tone="red" aria-pressed={f.side === 'short'} onClick={() => update({ side: 'short' })}>
            Short
          </button>
        </div>

        {f.ladder.map((r, i) => {
          const price = (
            <label key={i} className="field-in">
              <span>Entry{ladder ? ` ${i + 1}` : ''}</span>
              <input ref={i === 0 ? entryRef : undefined} value={r.price} onFocus={() => (lastBox.current = 'entry')} onChange={(e) => setRung(i, { price: e.target.value })} inputMode="decimal" autoComplete="off" placeholder={mark ? px(mark) : ''} />
              {!ladder && mark != null && (
                <button type="button" className="field-btn" onClick={() => setRung(i, { price: String(mark) })} title="Use the price now">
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
        })}
        {ladder && (
          <Button disabled={f.ladder.length >= 10} onClick={() => update({ ladder: [...f.ladder, EMPTY_RUNG] })}>
            Add an entry
          </Button>
        )}

        <div className="pair">
          <label className="field-in">
            <span>Stop</span>
            <input ref={stopRef} value={f.stop} onFocus={() => (lastBox.current = 'stop')} onChange={(e) => update({ stop: e.target.value })} inputMode="decimal" autoComplete="off" placeholder="Required" />
          </label>
          <output className="field-out" aria-label="From the entry to the stop">
            {stopAway}
          </output>
        </div>
        <div className="pair">
          <label className="field-in">
            <span>Target</span>
            <input value={f.target} onFocus={() => (lastBox.current = 'target')} onChange={(e) => update({ target: e.target.value })} inputMode="decimal" autoComplete="off" placeholder="Optional" />
          </label>
          <output className="field-out" aria-label="Reward to risk">
            {m?.rrFull != null ? `${fmt(m.rrFull, 1)}R` : '—'}
          </output>
        </div>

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
            <output>{m ? fmt(m.totalSize, 4) : '0'}</output>
          ) : (
            <input value={f.ladder[0]!.size} onChange={(e) => setRungSize(0, e.target.value)} inputMode="decimal" autoComplete="off" placeholder="0" aria-label={`Size, ${coin}`} />
          )}
          <b>{coin}</b>
          <small>{m?.notional ? `${usd(m.notional)}, ${risk != null ? 'worked out from the stop' : 'typed by you'}` : 'Worked out from the stop'}</small>
        </label>

        <button type="button" className={`go ${f.side === 'short' ? 'go--short' : ''}`} disabled={busy || (hasRung && hasStop && !canPlace)} onClick={go}>
          {busy && doing === 'place' ? 'Placing…' : checking && hasRung && hasStop ? 'Checking…' : `Place ${word} plan`}
        </button>
        <div role="status" aria-live="polite" className="contents">
          {missing && <p className="note note--warn">{missing}</p>}
          {lock && (
            <p className="note note--warn">
              {lock.kind === 'day' ? 'New entries rest on every coin' : `New entries on ${body.pair} rest`}
              {lockLeft ? ` for ${lockLeft}` : ''}. You can save the plan and place it afterwards.
            </p>
          )}
          {checkErr && <p className="note note--warn">{checkErr}</p>}
          {!checking && checks && !checks.ok && hasRung && hasStop && blocks.length > 0 && (
            <ul className="note note--warn" aria-label="Not placeable as written">
              {blocks.map((b) => (
                <li key={b}>{b}</li>
              ))}
            </ul>
          )}
          {press.state.message && <p className={`note ${press.state.phase === 'failed' ? 'note--failed' : ''}`}>{press.state.message}</p>}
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
          <Button disabled={!canPlace} onClick={() => save('filled')} title="Places the plan and logs it as open: it has already filled.">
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
              placeholder="propr eth long 1850 sl 1810 tp 1940"
              className="w-full"
            />
            <span id="line-hint" role="status" className="text-xs text-text-secondary">
              {lineLost ? 'That line couldn’t be read, so nothing changed.' : 'Fills the price, the stop and the target. 91.200 is read as 91200.'}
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
          </p>
        )}

        </div>
        <div className="tk-part">
        <div className="kv">
          <div>
            <span className="text-text-secondary">{accountName(state, account)}</span>
            <b className="font-semibold">{usd(line0.balance)}</b>
          </div>
        </div>
        <Gauge floor={line0.size - line0.floorRoom} start={line0.size} target={line0.target != null ? line0.size + line0.targetUsd : null} now={line0.balance} />
        <p className="m-0 text-xs text-text-secondary">Placing writes the plan in your journal. It sends no order.</p>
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
