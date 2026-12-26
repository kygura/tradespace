// The ticket on Trade: the only way an entry reaches the journal. Side, one price or a ladder of them, a stop and a
// target, for the coin on the chart. What is typed is kept per coin in this browser and drawn on the chart. The numbers below come from the same maths the server checks with (src/journal/plan-math.ts), then from
// the server's own check. Placing logs a journal trade; nothing here talks to an exchange.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Tag, Button, Panel, PanelBody } from '..'
import { ApiError, api, errText, plans } from '../../../lib/api'
import { usePress } from '../../../lib/press'
import { useDesk } from '../../../lib/desk'
import type { PriceLevel } from '../../../lib/chart-levels'
import { readDraft, saveDraft } from '../../../lib/saved'
import { fmt, parseNum, pct, px, usd } from '../../../lib/num'
import { lockFor, sizeLadderToRisk, timeLeft } from '../../../lib/position'
import { planResearchView } from '../../../lib/research'
import type { AcctId, DeskState, GateResponse, PlanBody, PlanChecks, PlanMath, Side } from '../../../lib/types'
import { ThesisFitLine } from '../research/ThesisFitLine'
import { PlanResearchView } from '../research/PlanResearchView'
import { cleanLadder, planMath, stopValid } from '../../../../../src/journal/plan-math.ts'

export const FIRM: Record<AcctId, string> = { breakout: 'Breakout', propr: 'Propr' }

type RungF = { price: string; size: string }
type Form = { side: Side; ladder: RungF[]; stop: string; target: string; note: string }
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

const BLANK_NUMBERS: [string, string][] = ['Loss at the stop', 'Reward to risk', 'Order value', 'Size', 'Average entry', 'Of today’s room', 'Of the room to the floor'].map((k) => [k, '—'])

/** The plan's numbers, name on the left and figure on the right. */
export function PlanNumbers({ m, pair }: { m: PlanMath | null; pair: string }) {
  const rows: [string, string][] = !m ? BLANK_NUMBERS : [
    ['Loss at the stop', m.lossUsd != null ? `${usd(m.lossUsd)} · ${fmt(m.lossPct)}%` : '—'],
    ['Reward to risk', m.rrFull == null ? '—' : `${fmt(m.rrFull)}${m.rrTop != null && m.rrTop !== m.rrFull ? ` · first only ${fmt(m.rrTop)}` : ''}`],
    ['Order value', usd(m.notional)],
    ['Size', `${fmt(m.totalSize, 6)} ${pair}`],
    ['Average entry', px(m.avgEntry)],
    ['Of today’s room', share(m.dayUsedPct)],
    ['Of the room to the floor', share(m.ddUsedPct)],
  ]
  return (
    <dl className="kv text-sm tabular">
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

  const update = (patch: Partial<Form>) => {
    const next = { ...fRef.current, ...patch }
    setF(next)
    press.clear()
    schedule(next)
  }
  const setRung = (i: number, patch: Partial<RungF>) => update({ ladder: fRef.current.ladder.map((r, k) => (k === i ? { ...r, ...patch } : r)) })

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
    if (!handoff || handoff.n === handledHandoff || handoff.pair.toUpperCase() !== coin.toUpperCase()) return
    handledHandoff = handoff.n
    const next: Form = {
      side: handoff.side,
      ladder: handoff.ladder.length ? handoff.ladder.map((r) => ({ price: str(r.price), size: r.size != null ? sizeStr(r.size) : '' })) : [EMPTY_RUNG],
      stop: str(handoff.stop),
      target: str(handoff.target),
      note: handoff.note ?? '',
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
        takeRef.current(next, str(d.pair), d.account)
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
        takeRef.current(next, str(x.pair), x.firm)
        setLine('')
        setSource('screenshot')
        const missing = ['entry', 'stop', 'target'].filter((k) => x[k] == null)
        setShot({
          text:
            'Read from the screenshot. Check every field and add the size before you save.' +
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
  const riskPct = planRiskPct(state)
  const canSave = hasRung && !!body.pair && !busy
  const canPlace = canSave && hasStop && !checking && !!checks?.ok && !checkErr && !lock
  const setLev = checks?.gate?.per[body.account]?.setLev

  const resizedTo = (pctOfAccount: number) => sizeLadderToRisk(
    body.side,
    f.ladder.flatMap((r) => {
      const price = num(r.price)
      return price != null && price > 0 ? [{ price, size: num(r.size) }] : []
    }),
    body.stop,
    (pctOfAccount / 100) * ctx.account,
  )
  const canSize = resizedTo(riskPct) != null
  const sizeToRisk = (pctOfAccount: number) => {
    const resized = resizedTo(pctOfAccount)
    if (!resized) return
    let k = 0
    update({ ladder: f.ladder.map((r) => (num(r.price) != null && (num(r.price) as number) > 0 ? { ...r, size: sizeStr(resized[k++] ?? 0) } : r)) })
  }

  const reset = () => {
    seq.current++
    if (timer.current) clearTimeout(timer.current)
    setF({ ...BLANK, side: fRef.current.side })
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
  const hint = !hasRung
    ? 'Set a price and a size to see what the plan risks.'
    : !hasStop
      ? `Add a stop ${body.side === 'long' ? 'below' : 'above'} every entry. A plan can’t be placed without one.`
      : null

  // What is typed, on the chart.
  const typed = useMemo<PriceLevel[]>(
    () => [
      ...f.ladder.flatMap((r) => (num(r.price) ? [{ price: num(r.price)!, label: 'Entry · your ticket', kind: 'entry' as const }] : [])),
      ...(num(f.stop) ? [{ price: num(f.stop)!, label: 'Stop · your ticket', kind: 'stop' as const }] : []),
      ...(num(f.target) ? [{ price: num(f.target)!, label: 'Target · your ticket', kind: 'target' as const }] : []),
    ],
    [f.ladder, f.stop, f.target],
  )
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
  const far = (v: string) => {
    const n = num(v)
    return n && mark ? pct((n / mark - 1) * 100, 1) : null
  }

  return (
    <Panel className="trade-ticket" open={open} label="Ticket">
      <div className="tabs items-center">
        <button type="button" aria-pressed={!ladder} onClick={toLimit}>
          Limit
        </button>
        <button type="button" aria-pressed={ladder} onClick={toLadder}>
          Ladder
        </button>
        <span className="ml-auto pr-2 text-sm font-semibold">{coin}</span>
        <button ref={closeRef} type="button" className="ticket-close" onClick={onClose}>
          Close
        </button>
      </div>
      <PanelBody className="p-[var(--panel-pad)] flex flex-col gap-2 overflow-y-auto">
        <div role="group" aria-label="Side" className="sides">
          <button type="button" data-tone="green" aria-pressed={f.side === 'long'} onClick={() => update({ side: 'long' })}>
            Long
          </button>
          <button type="button" data-tone="red" aria-pressed={f.side === 'short'} onClick={() => update({ side: 'short' })}>
            Short
          </button>
        </div>

        {f.ladder.map((r, i) => (
          <div key={i} className={ladder ? 'rung' : 'flex flex-col gap-2'}>
            <label className="field-in">
              <span>{ladder ? `${i + 1}. Price` : 'Price'}</span>
              <input value={r.price} onChange={(e) => setRung(i, { price: e.target.value })} inputMode="decimal" autoComplete="off" placeholder={mark ? px(mark) : ''} />
              {!ladder && mark != null && (
                <button type="button" className="field-btn" onClick={() => setRung(i, { price: String(mark) })}>
                  Mark
                </button>
              )}
            </label>
            <label className="field-in">
              <span>{ladder ? 'Size' : `Size, ${coin}`}</span>
              <input value={r.size} onChange={(e) => setRung(i, { size: e.target.value })} inputMode="decimal" autoComplete="off" placeholder="0" />
            </label>
            {ladder && (
              <Button tier="quiet" onClick={() => update({ ladder: f.ladder.filter((_, k) => k !== i) })} aria-label={`Remove entry ${i + 1}`}>
                <span aria-hidden="true">✕</span>
              </Button>
            )}
          </div>
        ))}
        {ladder && (
          <Button disabled={f.ladder.length >= 10} onClick={() => update({ ladder: [...f.ladder, EMPTY_RUNG] })}>
            Add an entry
          </Button>
        )}

        <label className="field-in">
          <span>Stop</span>
          <input value={f.stop} onChange={(e) => update({ stop: e.target.value })} inputMode="decimal" autoComplete="off" placeholder="Required" />
          {far(f.stop) && <i className="field-far">{far(f.stop)}</i>}
        </label>
        <label className="field-in">
          <span>Target</span>
          <input value={f.target} onChange={(e) => update({ target: e.target.value })} inputMode="decimal" autoComplete="off" placeholder="Optional" />
          {far(f.target) && <i className="field-far">{far(f.target)}</i>}
        </label>

        <div role="group" aria-label="Size by risk" className="flex items-center gap-1">
          <span className="label mr-auto">Risk</span>
          {[0.25, 0.5, 0.75, 1].map((k) => (
            <Button key={k} disabled={!canSize} className="!px-2" onClick={() => sizeToRisk(k * riskPct)} title={canSize ? 'Sizes the entries, keeping their proportions, so the stop loses this much of the account.' : 'Set a price and a stop first.'}>
              {fmt(k * riskPct)}%
            </Button>
          ))}
        </div>

        <div className="flex flex-col gap-2 border-t border-border-subtle pt-2" role="status" aria-live="polite">
          <PlanNumbers m={m} pair={coin} />
          {hint && <p className="m-0 text-sm text-text-secondary">{hint}</p>}
          <ThesisFitLine state={state} pair={body.pair} side={body.side} server={checking ? null : checks?.thesis} now={now} />
          {lock && (
            <p className="m-0 text-sm text-text-primary">
              {lock.kind === 'day' ? 'New entries rest on every coin' : `New entries on ${body.pair} rest`}
              {lockLeft ? ` for ${lockLeft}` : ''}. The plan can be saved and placed afterwards.
            </p>
          )}
          {checkErr && <p className="m-0 text-sm text-text-secondary">{checkErr}</p>}
          {checking && hasRung ? (
            <p className="m-0 text-sm text-text-secondary">Checking the plan…</p>
          ) : checks?.ok ? (
            <p className="m-0 text-sm text-text-muted">
              <Tag>Within the limits</Tag>
              {setLev && account === 'propr' ? ` Set Propr to ${fmt(setLev, 1)}x.` : ''}
            </p>
          ) : checks && !hint ? (
            <ul className="m-0 pl-4 list-disc text-sm text-text-primary" aria-label="Not placeable as written">
              {blocks.map((b) => (
                <li key={b}>{b}</li>
              ))}
            </ul>
          ) : null}
        </div>
        {saved && <SavedPlanResearch saved={saved} state={state} />}

        <label className="field-in">
          <span>Why</span>
          <input value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} maxLength={500} autoComplete="off" placeholder="A note for the journal" />
        </label>

        <Button tier="primary" className="w-full" disabled={!canPlace} onClick={() => save('place')}>
          {busy && doing === 'place' ? 'Placing…' : 'Place plan'}
        </Button>
        <div className="flex flex-wrap gap-2 [&>*]:flex-1 [&>*]:whitespace-nowrap">
          <Button disabled={!canSave} onClick={() => save('draft')}>
            {busy && doing === 'draft' ? 'Saving…' : 'Save draft'}
          </Button>
          <Button disabled={!canPlace} onClick={() => save('filled')} title="Places the plan and logs it as open: it has already filled.">
            {busy && doing === 'filled' ? 'Saving…' : 'Already filled'}
          </Button>
        </div>
        {checks && !checks.ok && !checking && hasStop && !lock && (
            <Button className="w-full" disabled={busy} onClick={() => (armed ? recordEntered() : setArmed(true))}>
              {busy && doing === 'record' ? 'Recording…' : armed ? 'Press again to record it. It’s a record, not an order.' : 'I already entered it'}
            </Button>
          )}
        <p role="status" className={`m-0 text-sm empty:hidden ${press.state.phase === 'failed' ? 'text-red-text' : 'text-text-muted'}`}>
          {press.state.message}
        </p>
        <p className="m-0 text-xs text-text-secondary">Placing logs the plan in your journal. It sends no order.</p>

        <details className="fill-from">
          <summary>Fill from a line{state.vision ? ' or a screenshot' : ''}</summary>
          <div className="flex flex-col gap-2 pt-2">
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
