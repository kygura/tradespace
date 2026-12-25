// The plan form: the only way an entry reaches the journal. Coin, side, a ladder of price and size, a stop and a
// target; the numbers below come from the same maths the server checks with (src/journal/plan-math.ts), then from
// the server's own check. Placing logs a journal trade; nothing here talks to an exchange.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Tag, Button, Panel, PanelBody, PanelHeader, StatCell } from '..'
import { ApiError, api, errText, plans } from '../../../lib/api'
import { usePress } from '../../../lib/press'
import { useDesk } from '../../../lib/desk'
import { prefersReducedMotion } from '../../../lib/ease'
import { fmt, parseNum, px, usd } from '../../../lib/num'
import { lockFor, sizeLadderToRisk, timeLeft } from '../../../lib/position'
import { planResearchView } from '../../../lib/research'
import type { AcctId, DeskState, GateResponse, PlanBody, PlanChecks, PlanMath, Side } from '../../../lib/types'
import { ThesisFitLine } from '../research/ThesisFitLine'
import { PlanResearchView } from '../research/PlanResearchView'
import { cleanLadder, planMath, stopValid } from '../../../../../src/journal/plan-math.ts'

export const FIRM: Record<AcctId, string> = { breakout: 'Breakout', propr: 'Propr' }

type RungF = { price: string; size: string }
type Form = { account: AcctId; pair: string; side: Side; ladder: RungF[]; stop: string; target: string; note: string }
const EMPTY_RUNG: RungF = { price: '', size: '' }
const BLANK: Form = { account: 'propr', pair: '', side: 'long', ladder: [EMPTY_RUNG], stop: '', target: '', note: '' }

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

export function bodyOf(f: Form): PlanBody {
  return {
    account: f.account,
    pair: f.pair.trim().toUpperCase(),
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

/** The plan's numbers as a row of quiet stat cells. */
export function PlanNumbers({ m, pair }: { m: PlanMath; pair: string }) {
  return (
    <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
      <StatCell label="Total size">
        {fmt(m.totalSize, 6)} {pair}
      </StatCell>
      <StatCell label="Notional, all filled">{usd(m.notional)}</StatCell>
      <StatCell label="Average entry, all filled">{px(m.avgEntry)}</StatCell>
      <StatCell label="Loss at the stop">{m.lossUsd != null ? `${usd(m.lossUsd)} · ${fmt(m.lossPct)}%` : '—'}</StatCell>
      <StatCell label="R:R, all filled">{fmt(m.rrFull)}</StatCell>
      <StatCell label={`R:R, top rung only (${px(m.top.price)})`}>{fmt(m.rrTop)}</StatCell>
      <StatCell label="Of today’s loss room">{share(m.dayUsedPct)}</StatCell>
      <StatCell label="Of max drawdown">{share(m.ddUsedPct)}</StatCell>
    </div>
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

export function PlanForm({ state, now }: { state: DeskState; now: number }) {
  const { setState, refresh, refreshCount, handoff, researchPlan } = useDesk()
  const [f, setF] = useState<Form>(BLANK)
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
  const panelRef = useRef<HTMLDivElement>(null)

  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current)
      if (lineTimer.current) clearTimeout(lineTimer.current)
    },
    [],
  )

  const runCheck = useCallback(async (next: Form) => {
    const n = ++seq.current
    const b = bodyOf(next)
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
    if (bodyOf(fRef.current).ladder.length) void runCheck(fRef.current)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshCount, state.rows.length])

  // "Write a plan" from Today: the idea's ladder, stop and target go into the form.
  const handled = useRef(0)
  useEffect(() => {
    if (!handoff || handoff.n === handled.current) return
    handled.current = handoff.n
    const next: Form = {
      account: handoff.account,
      pair: handoff.pair,
      side: handoff.side,
      ladder: handoff.ladder.length ? handoff.ladder.map((r) => ({ price: str(r.price), size: r.size != null ? sizeStr(r.size) : '' })) : [EMPTY_RUNG],
      stop: str(handoff.stop),
      target: str(handoff.target),
      note: handoff.note ?? '',
    }
    setLine('')
    setSource('manual')
    setShot(null)
    press.clear()
    setF(next)
    void runCheck(next)
    panelRef.current?.scrollIntoView({ behavior: prefersReducedMotion() ? 'auto' : 'smooth', block: 'start' })
  }, [handoff, runCheck])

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
          account: d.account === 'breakout' || d.account === 'propr' ? d.account : prev.account,
          pair: str(d.pair) || prev.pair,
          side: d.side === 'long' || d.side === 'short' ? d.side : prev.side,
          ladder: [{ price: str(d.entry), size: prev.ladder[0]?.size ?? '' }],
          stop: str(d.stop),
          target: str(d.target),
        }
        setF(next)
        setSource('manual')
        schedule(next)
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
          account: x.firm === 'breakout' || x.firm === 'propr' ? x.firm : prev.account,
          pair: str(x.pair) || prev.pair,
          side: x.side === 'long' || x.side === 'short' ? x.side : prev.side,
          ladder: [{ price: str(x.entry), size: prev.ladder[0]?.size ?? '' }],
          stop: str(x.stop),
          target: str(x.target),
        }
        setF(next)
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
        void runCheck(next)
      } catch (e) {
        setShot({ text: `Couldn’t read the screenshot: ${errText(e)}. Type the fields instead.`, error: true })
      }
    },
    [runCheck],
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

  const body = useMemo(() => bodyOf(f), [f])
  const ctx = mathCtx(state, f.account)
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

  const resized = sizeLadderToRisk(
    body.side,
    f.ladder.flatMap((r) => {
      const price = num(r.price)
      return price != null && price > 0 ? [{ price, size: num(r.size) }] : []
    }),
    body.stop,
    (riskPct / 100) * ctx.account,
  )
  const sizeToRisk = () => {
    if (!resized) return
    let k = 0
    update({ ladder: f.ladder.map((r) => (num(r.price) != null && (num(r.price) as number) > 0 ? { ...r, size: sizeStr(resized[k++] ?? 0) } : r)) })
  }

  const reset = () => {
    seq.current++
    if (timer.current) clearTimeout(timer.current)
    setF((prev) => ({ ...BLANK, account: prev.account, side: prev.side }))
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
  const hint = !body.pair
    ? 'Write the coin and at least one rung to see the plan’s numbers.'
    : !hasRung
      ? 'Add a rung: a price and a size in coin units.'
      : !hasStop
        ? `Add a stop on the losing side of every rung. A plan can’t be placed without one.`
        : null

  return (
    <Panel>
      <div ref={panelRef} style={{ scrollMarginTop: 'calc(var(--topbar-h) + 8px)' }} />
      <PanelHeader title="Write a plan">
        <span className="text-xs text-text-secondary">Per-trade cap {fmt(riskPct)}% of the account</span>
      </PanelHeader>
      <PanelBody className="p-[var(--panel-pad)] flex flex-col gap-3">
        <label className="field">
          <span className="label">Fill from one line</span>
          <input
            aria-describedby="line-hint"
            value={line}
            onChange={(e) => onLine(e.target.value)}
            autoComplete="off"
            spellCheck={false}
            placeholder="propr eth long 1850 sl 1810 tp 1940"
          />
          <span id="line-hint" role="status" className="text-sm text-text-muted">
            {lineLost ? 'That line couldn’t be read, so nothing below changed. Fill in the fields instead.' : 'Fills one rung, the stop and the target. Spanish numbers are fine: 91.200 is 91200. The size stays yours to set.'}
          </span>
        </label>

        <div className="field-grid">
          <label className="field">
            <span className="label">Account</span>
            <select value={f.account} onChange={(e) => update({ account: e.target.value as AcctId })}>
              <option value="propr">Propr</option>
              <option value="breakout">Breakout</option>
            </select>
          </label>
          <label className="field">
            <span className="label">Coin</span>
            <input value={f.pair} onChange={(e) => update({ pair: e.target.value })} autoComplete="off" placeholder="BTC" />
          </label>
          <label className="field">
            <span className="label">Side</span>
            <select value={f.side} onChange={(e) => update({ side: e.target.value as Side })}>
              <option value="long">Long</option>
              <option value="short">Short</option>
            </select>
          </label>
          <label className="field">
            <span className="label">Stop</span>
            <input value={f.stop} onChange={(e) => update({ stop: e.target.value })} inputMode="decimal" />
          </label>
          <label className="field">
            <span className="label">Target</span>
            <input value={f.target} onChange={(e) => update({ target: e.target.value })} inputMode="decimal" />
          </label>
        </div>

        <fieldset className="m-0 p-0 border-0 flex flex-col gap-2">
          <legend className="label mb-1">Ladder: entry price and size per rung</legend>
          {f.ladder.map((r, i) => (
            <div key={i} className="flex flex-wrap items-end gap-2">
              <label className="field" style={{ width: 150 }}>
                <span className="label">Rung {i + 1} price</span>
                <input value={r.price} onChange={(e) => setRung(i, { price: e.target.value })} inputMode="decimal" />
              </label>
              <label className="field" style={{ width: 150 }}>
                <span className="label">Size{body.pair ? `, ${body.pair}` : ', coin units'}</span>
                <input value={r.size} onChange={(e) => setRung(i, { size: e.target.value })} inputMode="decimal" />
              </label>
              <Button tier="plain" disabled={f.ladder.length < 2} onClick={() => update({ ladder: f.ladder.filter((_, k) => k !== i) })} aria-label={`Remove rung ${i + 1}`}>
                Remove
              </Button>
            </div>
          ))}
          <div className="flex flex-wrap items-center gap-2">
            <Button tier="plain" disabled={f.ladder.length >= 10} onClick={() => update({ ladder: [...f.ladder, EMPTY_RUNG] })}>
              Add a rung
            </Button>
            <Button tier="plain" disabled={!resized} onClick={sizeToRisk} title="Scales the sizes, keeping their proportions, so the stop loses the per-trade cap at full fill.">
              Size to {fmt(riskPct)}% risk
            </Button>
          </div>
        </fieldset>

        <label className="field">
          <span className="label">Note: why this plan</span>
          <input value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} maxLength={500} autoComplete="off" />
        </label>

        {state.vision && (
          <div
            className={`drop text-base ${over ? 'drop--over' : ''}`}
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
            Fill from a screenshot of the position: drop it here, paste it, or{' '}
            <button type="button" className="link-btn" onClick={() => fileRef.current?.click()}>
              pick a file
            </button>
            .
            <input ref={fileRef} type="file" accept="image/png,image/jpeg,image/webp,image/gif" hidden onChange={(e) => (void readShot(e.target.files?.[0]), (e.target.value = ''))} />
          </div>
        )}
        {shot && (
          <p role={shot.error ? 'alert' : 'status'} className={`m-0 text-sm ${shot.error ? 'text-red-text' : 'text-text-muted'}`}>
            {shot.text}
          </p>
        )}

        <div className="flex flex-col gap-3 border-t border-border-subtle pt-3" role="status" aria-live="polite">
          {m ? <PlanNumbers m={m} pair={body.pair || 'coin'} /> : <p className="m-0 text-sm text-text-secondary">{hint}</p>}
          {m && hint && <p className="m-0 text-sm text-text-secondary">{hint}</p>}
          <ThesisFitLine state={state} pair={body.pair} side={body.side} server={checking ? null : checks?.thesis} now={now} />
          {lock && (
            <p className="m-0 text-sm text-text-primary">
              {lock.kind === 'day' ? 'New entries rest on every coin' : `New entries on ${body.pair} rest`}
              {lockLeft ? ` for ${lockLeft}` : ''}. The plan can be saved and placed afterwards.
            </p>
          )}
          {checkErr && <p className="m-0 text-sm text-text-secondary">{checkErr}</p>}
          {checks && !checking && (
            <>
              {checks.ok ? (
                <p className="m-0 text-sm text-text-primary">
                  <Tag tone="gray">Within the limits</Tag> The plan passes every check{setLev && body.account === 'propr' ? `. Set Propr to ${fmt(setLev, 1)}x.` : '.'}
                </p>
              ) : (
                <div className="flex flex-col gap-1">
                  <span className="text-sm text-text-secondary">Not placeable as written:</span>
                  <ul className="m-0 pl-5 list-disc text-sm text-text-primary">
                    {blocks.map((b) => (
                      <li key={b}>{b}</li>
                    ))}
                  </ul>
                </div>
              )}
            </>
          )}
          {checking && hasRung && !!body.pair && <p className="m-0 text-xs text-text-secondary">Checking the plan…</p>}
        </div>
        {saved && <SavedPlanResearch saved={saved} state={state} />}

        <div className="flex flex-wrap items-center gap-2">
          <Button tier="primary" disabled={!canPlace} onClick={() => save('place')}>
            {busy && doing === 'place' ? 'Placing…' : 'Place plan'}
          </Button>
          <Button tier="plain" disabled={!canSave} onClick={() => save('draft')}>
            {busy && doing === 'draft' ? 'Saving…' : 'Save plan'}
          </Button>
          <Button tier="plain" disabled={!canPlace} onClick={() => save('filled')} title="Places the plan and logs it as open: it has already filled.">
            {busy && doing === 'filled' ? 'Saving…' : 'Already filled'}
          </Button>
          {checks && !checks.ok && !checking && hasStop && !lock && (
            <Button tier="plain" disabled={busy} onClick={() => (armed ? recordEntered() : setArmed(true))}>
              {busy && doing === 'record' ? 'Recording…' : armed ? 'Tap again to record it: a record, not an order' : 'I already entered it'}
            </Button>
          )}
        </div>
        <p role="status" className={`m-0 text-sm empty:hidden ${press.state.phase === 'failed' ? 'text-red-text' : 'text-text-muted'}`}>
          {press.state.message}
        </p>
        <p className="m-0 text-xs text-text-secondary">
          Every plan is saved to the journal, placed or not. Placing logs it as a planned trade; no order is placed, changed or cancelled from this page.
        </p>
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
