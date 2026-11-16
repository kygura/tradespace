import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Badge, Button, DataTable, EmptyBlock, HowToRead, PageContainer, Panel, PanelBody, PanelHeader, StatCell, type Column, type Term } from '../components'
import { LazyMount } from '../components/LazyMount'
import { MarketChart, type PriceLevel } from '../components/charts/MarketChart'
import { api, errText } from '../../lib/api'
import { useDesk } from '../../lib/desk'
import type { Interval } from '../../lib/hl'
import { useMids } from '../../lib/hooks'
import { fmt, pct, px, rMult, signClass, usd, usdSigned, when } from '../../lib/num'
import type { AcctId, DeskState, DraftFields, GateResponse, Row } from '../../lib/types'

// Journal: the gate, open and planned trades with their charts, closed trades and the gate log. All maths and every
// gate check run on the server; this page shows them and sends what he types. Nothing here places an order.

const FIRM: Record<AcctId, string> = { breakout: 'Breakout', propr: 'Propr' }

type Fields = { account: AcctId; pair: string; side: 'long' | 'short'; entry: string; stop: string; target: string; risk_pct: string; leverage: string }
const BLANK: Fields = { account: 'propr', pair: '', side: 'long', entry: '', stop: '', target: '', risk_pct: '', leverage: '' }
const str = (v: unknown) => (v == null || v === '' ? '' : String(v))

/** The server's parsed draft back into the form; account and side keep their value when the draft has none. */
function fromDraft(d: Partial<Record<keyof DraftFields, unknown>>, prev: Fields): Fields {
  return {
    account: d.account === 'breakout' || d.account === 'propr' ? d.account : prev.account,
    pair: str(d.pair),
    side: d.side === 'long' || d.side === 'short' ? d.side : prev.side,
    entry: str(d.entry),
    stop: str(d.stop),
    target: str(d.target),
    risk_pct: str(d.risk_pct),
    leverage: str(d.leverage),
  }
}

const tradeLine = (r: Row) =>
  `${px(r.entry)} → stop ${px(r.stop)} · target ${px(r.target)} · ${fmt(r.risk_pct)}% risk · ${r.planned_rr != null ? 'R:R ' + fmt(r.planned_rr) : 'no R:R'}${r.leverage ? ' · ' + fmt(r.leverage, 1) + 'x' : ''}`

const SideBadge = ({ side }: { side: 'long' | 'short' }) => <Badge tone={side === 'long' ? 'green' : 'red'}>{side === 'long' ? '▲ Long' : '▼ Short'}</Badge>

export function Journal({ state }: { state: DeskState }) {
  return (
    <PageContainer className="py-3 flex flex-col gap-[var(--gutter)]">
      <Gate state={state} />
      <OpenTrades state={state} />
      <Closed state={state} />
      <GateLog state={state} />
    </PageContainer>
  )
}

// ---------- the draft and its gate ----------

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

function Gate({ state }: { state: DeskState }) {
  const { setState, refreshCount, handoff } = useDesk()
  const [line, setLine] = useState('')
  const [f, setF] = useState<Fields>(BLANK)
  const [res, setRes] = useState<GateResponse | null>(null)
  const [source, setSource] = useState<'manual' | 'screenshot'>('manual')
  const [armed, setArmed] = useState(false)
  const [status, setStatus] = useState<{ text: string; error?: boolean } | null>(null)
  const [shot, setShot] = useState<{ text: string; error?: boolean; busy?: boolean } | null>(null)
  const [saving, setSaving] = useState(false)
  // A check is scheduled or in flight: the verdict on screen may be for what he typed a moment ago.
  const [checking, setChecking] = useState(false)
  const [over, setOver] = useState(false)
  const seq = useRef(0)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const fRef = useRef(f)
  fRef.current = f
  const lineRef = useRef(line)
  lineRef.current = line
  const fileRef = useRef<HTMLInputElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)

  const runGate = useCallback(async (body: Record<string, unknown>, fromLine: boolean) => {
    const n = ++seq.current
    setChecking(true)
    try {
      const r = await api<GateResponse>('/api/gate', { body })
      if (n !== seq.current) return
      if (fromLine) setF((prev) => fromDraft(r.draft, prev))
      setRes(r.gate ? r : null)
      setArmed(false)
      setStatus(null)
    } catch (e) {
      if (n === seq.current) setStatus({ text: `The gate didn’t answer: ${errText(e)}`, error: true })
    } finally {
      if (n === seq.current) setChecking(false)
    }
  }, [])

  const schedule = (body: Record<string, unknown>, fromLine: boolean) => {
    if (timer.current) clearTimeout(timer.current)
    setChecking(true)
    timer.current = setTimeout(() => void runGate(body, fromLine), 180)
  }
  useEffect(() => () => void (timer.current && clearTimeout(timer.current)), [])

  const onLine = (v: string) => {
    setLine(v)
    schedule({ line: v }, true)
  }
  const onField = (patch: Partial<Fields>) => {
    const next = { ...f, ...patch }
    setF(next)
    schedule(next, false)
  }

  // The journal changed (a refresh, a close, a sync): re-check the draft on screen against it.
  const hasGate = res != null
  useEffect(() => {
    if (hasGate) void runGate(fRef.current, false)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshCount, state.rows.length])

  // "Gate it" from Today: the idea goes into the form and through the gate, sized for Propr.
  const handled = useRef(0)
  useEffect(() => {
    if (!handoff || handoff.n === handled.current) return
    handled.current = handoff.n
    const next = fromDraft(handoff, BLANK)
    setLine('')
    setF(next)
    setSource('manual')
    void runGate(next, false)
    panelRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }, [handoff, runGate])

  const readShot = useCallback(
    async (file: File | null | undefined) => {
      if (!file || !file.type.startsWith('image/')) return
      setShot({ text: 'Reading the screenshot…', busy: true })
      try {
        const fd = new FormData()
        fd.append('image', await shrink(file))
        const { fields: x } = await api<{ fields: Record<string, unknown> }>('/api/screenshot', { form: fd })
        const prev = fRef.current
        const next = fromDraft({ account: x.firm ?? prev.account, pair: x.pair, side: x.side ?? prev.side, entry: x.entry, stop: x.stop, target: x.target, risk_pct: '', leverage: x.leverage }, prev)
        setF(next)
        setLine('')
        setSource('screenshot')
        const missing = ['entry', 'stop', 'target'].filter((k) => x[k] == null)
        setShot({
          text:
            'Read from the screenshot. Check every field before you log it.' +
            (missing.length ? ` Not visible: ${missing.join(', ')}.` : '') +
            (x.status === 'closed' ? ' It looks closed: log it, then close it with its exit.' : '') +
            (typeof x.notes === 'string' && x.notes ? ' ' + x.notes : ''),
        })
        void runGate(next, false)
      } catch (e) {
        setShot({ text: `Couldn’t read the screenshot: ${errText(e)}. Type the fields instead.`, error: true })
      }
    },
    [runGate],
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

  const addTrade = async (kind: 'open' | 'planned' | 'attempt' | 'override') => {
    if (!res) return
    setSaving(true)
    setStatus({ text: 'Saving…' })
    try {
      const r = await api<{ saved: string; state: DeskState }>('/api/trades', { body: { ...f, line, source, kind } })
      setState(r.state)
      setStatus({
        text: r.saved === 'blocked' ? 'Recorded as a blocked attempt.' : r.saved === 'planned' ? 'Saved as planned.' : kind === 'override' ? 'Logged as open, against the gate.' : 'Logged as open.',
      })
      setLine('')
      setF((prev) => ({ ...BLANK, account: prev.account, side: prev.side }))
      setSource('manual')
      setShot(null)
      setRes(null)
      setArmed(false)
      seq.current++
      setChecking(false)
    } catch (e) {
      setStatus({ text: `Not saved: ${errText(e)}`, error: true })
    } finally {
      setSaving(false)
    }
  }

  const d = res?.draft
  const g = res?.gate
  const m = d && g ? g.per[d.account] : null
  const go = m?.go ?? false

  return (
    <Panel>
      <div ref={panelRef} style={{ scrollMarginTop: 'calc(var(--topbar-h) + 8px)' }} />
      <PanelHeader title="New trade: the gate" />
      <PanelBody className="p-[var(--panel-pad)] flex flex-col gap-3">
        <label className="field">
          <span className="label">One line</span>
          <input
            aria-describedby="line-hint"
            value={line}
            onChange={(e) => onLine(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && res && !saving && !checking) void addTrade(go ? 'open' : 'attempt')
            }}
            autoComplete="off"
            spellCheck={false}
            placeholder="breakout btc long 91.200 sl 90.400 tp 93.000"
            style={{ minHeight: 'var(--control-lg)' }}
          />
          <span id="line-hint" className="text-sm text-text-muted">
            For example <code>propr eth long 1850 sl 1810 tp 1940 5x</code>. Spanish numbers are fine: 91.200 is 91200. Or fill the fields below.
          </span>
        </label>
        <div className="field-grid">
          <label className="field">
            <span className="label">Account</span>
            <select value={f.account} onChange={(e) => onField({ account: e.target.value as AcctId })}>
              <option value="propr">Propr</option>
              <option value="breakout">Breakout</option>
            </select>
          </label>
          <label className="field">
            <span className="label">Coin</span>
            <input value={f.pair} onChange={(e) => onField({ pair: e.target.value })} autoComplete="off" placeholder="BTC" />
          </label>
          <label className="field">
            <span className="label">Side</span>
            <select value={f.side} onChange={(e) => onField({ side: e.target.value as 'long' | 'short' })}>
              <option value="long">Long</option>
              <option value="short">Short</option>
            </select>
          </label>
          <label className="field">
            <span className="label">Entry</span>
            <input value={f.entry} onChange={(e) => onField({ entry: e.target.value })} inputMode="decimal" />
          </label>
          <label className="field">
            <span className="label">Stop</span>
            <input value={f.stop} onChange={(e) => onField({ stop: e.target.value })} inputMode="decimal" />
          </label>
          <label className="field">
            <span className="label">Target</span>
            <input value={f.target} onChange={(e) => onField({ target: e.target.value })} inputMode="decimal" />
          </label>
          <label className="field">
            <span className="label">Risk %</span>
            <input value={f.risk_pct} onChange={(e) => onField({ risk_pct: e.target.value })} inputMode="decimal" placeholder="cap" />
          </label>
          {f.account === 'propr' && (
            <label className="field">
              <span className="label">Propr leverage</span>
              <input value={f.leverage} onChange={(e) => onField({ leverage: e.target.value })} inputMode="decimal" placeholder="auto" />
            </label>
          )}
        </div>

        {state.vision && (
          <div
            className={`drop text-md ${over ? 'drop--over' : ''}`}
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
            Screenshot of the Breakout position: drop it here, paste it, or{' '}
            <button type="button" className="link-btn" onClick={() => fileRef.current?.click()}>
              pick a file
            </button>
            .
            <input ref={fileRef} type="file" accept="image/png,image/jpeg,image/webp,image/gif" hidden onChange={(e) => (void readShot(e.target.files?.[0]), (e.target.value = ''))} />
          </div>
        )}
        {shot && (
          <p role={shot.error ? 'alert' : 'status'} className={`m-0 text-sm ${shot.error ? 'text-red-text' : 'text-text-muted'} ${shot.busy ? 'pulse-label' : ''}`}>
            {shot.text}
          </p>
        )}

        {d && g && m && (
          <div className={`verdict ${go ? 'verdict--go' : 'verdict--block'} flex flex-col gap-3`} role="status" aria-live="polite">
            <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
              <span className={`text-lg font-bold ${go ? 'text-green-text' : 'text-red-text'}`}>{go ? '✓ GO' : '✕ BLOCK'}</span>
              <span className="text-md text-text-primary">
                {d.pair} {d.side} on {FIRM[d.account]}
              </span>
            </div>
            {go ? (
              <p className="m-0 text-md text-text-primary">
                Inside every limit: yours, {FIRM[d.account]}’s{g.regime ? ' and the regime’s' : ''}.{d.account === 'propr' && m.setLev ? ` Set Propr to ${fmt(m.setLev, 1)}x.` : ''}
              </p>
            ) : (
              <ul className="m-0 pl-5 list-disc text-md text-text-primary">
                {m.blocks.map((b) => (
                  <li key={b}>{b}</li>
                ))}
              </ul>
            )}
            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
              <StatCell label="R:R planned">{g.rr != null ? fmt(g.rr) : '—'}</StatCell>
              <StatCell label={`${usd(m.riskUsd)} at risk`}>{fmt(m.risk)}%</StatCell>
              <StatCell label="Stop distance">{g.stopPct != null ? fmt(g.stopPct) + '%' : '—'}</StatCell>
              <StatCell label={`${d.pair} to ${d.side === 'long' ? 'buy' : 'sell'}`}>{px(m.units)}</StatCell>
              <StatCell label={`Size, ${m.levNeed != null ? fmt(m.levNeed) : '—'}x of ${m.firmLev}x`}>{usd(m.notional)}</StatCell>
            </div>
            <p className="m-0 text-sm text-text-muted">{g.regime ? g.regime.note : 'Regime not read yet, so its caps aren’t applied.'}</p>
            <div className="table-scroll">
              <table className="dt w-full text-sm tabular border-collapse">
                <thead>
                  <tr className="border-b border-border">
                    {['Account', 'Risk', 'Size', 'Units', 'Leverage', 'Gate'].map((h, i) => (
                      <th key={h} className={`px-2 py-1.5 label ${i === 0 || i === 5 ? 'text-left' : 'text-right'}`} style={{ background: 'transparent' }}>
                        {h}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {(['propr', 'breakout'] as const).map((id) => {
                    const x = g.per[id]
                    return (
                      <tr key={id} className="border-b border-border-subtle" style={{ height: 'var(--row-h)' }}>
                        <td className="px-2 text-left">
                          {FIRM[id]}
                          {id === d.account ? ' · this trade' : ''}
                        </td>
                        <td className="px-2 text-right">
                          {fmt(x.risk)}% · {usd(x.riskUsd)}
                        </td>
                        <td className="px-2 text-right">{usd(x.notional)}</td>
                        <td className="px-2 text-right">{px(x.units)}</td>
                        <td className="px-2 text-right">
                          {x.levNeed != null ? fmt(x.levNeed) + 'x' : '—'}
                          {id === 'propr' && x.setLev ? ` · set ${fmt(x.setLev, 1)}x` : ''}
                        </td>
                        <td className="px-2 text-left">
                          <Badge tone={x.go ? 'green' : 'red'}>{x.go ? '✓ GO' : '✕ BLOCK'}</Badge>
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          </div>
        )}

        <div className="flex flex-wrap items-center gap-2">
          <Button tier="neutral" disabled={!res || saving || checking} onClick={() => void addTrade(go ? 'open' : 'attempt')}>
            {res && !go ? 'Record the attempt' : 'Log as open'}
          </Button>
          <Button tier="ghost" disabled={!res || !go || saving || checking} onClick={() => void addTrade('planned')}>
            Save as planned
          </Button>
          {res && !go && (
            <Button tier="danger" disabled={saving || checking} onClick={() => (armed ? void addTrade('override') : setArmed(true))}>
              {armed ? 'Tap again: it’s already on the exchange' : 'I already entered it'}
            </Button>
          )}
          <span aria-live="polite" className={`text-sm ${status?.error ? 'text-red-text' : 'text-text-secondary'}`}>
            {status?.text ?? (!res ? 'Type a coin and an entry to see the verdict. Leave risk empty to size at your cap.' : '')}
          </span>
        </div>
        <p className="m-0 text-xs text-text-secondary">Logging writes to the journal only. No order is placed, changed or cancelled from this page.</p>
      </PanelBody>
    </Panel>
  )
}

// ---------- open and planned ----------

const TRADE_CHART_TERMS: readonly Term[] = [
  ['Entry line', 'dashed line at the logged entry price.'],
  ['Stop line', 'red line at the stop. No line means the trade was logged without one.'],
  ['Target line', 'green line at the target.'],
  ['Now', 'Hyperliquid’s mid price, refreshed every 15 seconds, and the open result it implies in R and in dollars. Propr’s or Breakout’s own fill and fees are not in it.'],
]

function levelsOf(r: Row): PriceLevel[] {
  const out: PriceLevel[] = []
  if (r.entry != null) out.push({ price: r.entry, label: 'Entry', kind: 'entry' })
  if (r.stop != null) out.push({ price: r.stop, label: 'Stop', kind: 'stop' })
  if (r.target != null) out.push({ price: r.target, label: 'Target', kind: 'target' })
  return out
}

function OpenTrades({ state }: { state: DeskState }) {
  const list = useMemo(() => state.rows.filter((r) => r.status === 'open' || r.status === 'planned'), [state.rows])
  const mids = useMids(list.length > 0)
  return (
    <Panel>
      <PanelHeader title="Open and planned">
        <span className="text-xs text-text-secondary tabular">{list.length}</span>
      </PanelHeader>
      <PanelBody>
        {list.length === 0 ? (
          <EmptyBlock label="Nothing open. A trade you log above shows here with its chart." />
        ) : (
          <>
            <div className="grid grid-cols-1 xl:grid-cols-2 gap-[var(--gutter)] p-[var(--panel-pad)]">
              {list.map((r) => (
                <TradeCard key={r.id} r={r} mid={mids?.[r.pair] ?? null} />
              ))}
            </div>
            <HowToRead className="px-[var(--panel-pad)] py-2 border-t border-border" terms={TRADE_CHART_TERMS}>
              Each open or planned trade on its coin’s Hyperliquid price chart, with its entry, stop and target drawn as lines. The chart shows where
              price sits between the stop and the target.
            </HowToRead>
          </>
        )}
      </PanelBody>
    </Panel>
  )
}

function TradeCard({ r, mid }: { r: Row; mid: number | null }) {
  const { setState } = useDesk()
  const [tf, setTf] = useState<Interval>('1h')
  const [exit, setExit] = useState('')
  const [resultUsd, setResultUsd] = useState('')
  const [note, setNote] = useState(r.note)
  const [noting, setNoting] = useState(false)
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<{ text: string; error?: boolean } | null>(null)

  const act = async (path: string, body: unknown, method = 'POST') => {
    setBusy(true)
    setMsg(null)
    try {
      const res = await api<{ state: DeskState; blocked?: boolean; reasons?: string[] }>(path, { method, body })
      if (res.blocked) setMsg({ text: `Filled against the gate: ${(res.reasons ?? []).join(' ')}`, error: true })
      setState(res.state)
      return true
    } catch (e) {
      setMsg({ text: errText(e), error: true })
      return false
    } finally {
      setBusy(false)
    }
  }

  const dir = r.side === 'long' ? 1 : -1
  const openR = mid != null && r.entry != null && r.stop != null && r.entry !== r.stop ? ((mid - r.entry) * dir) / Math.abs(r.entry - r.stop) : null
  const openUsd = mid != null && r.entry != null && r.entry > 0 && r.size_usd != null ? r.size_usd * (mid / r.entry - 1) * dir : null

  return (
    <article className="border border-border rounded-panel overflow-hidden flex flex-col min-w-0 bg-panel">
      <div className="p-3 flex flex-col gap-1.5">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-md font-medium text-text-primary">
            {FIRM[r.account]} · {r.pair}
          </span>
          <SideBadge side={r.side} />
          <Badge tone="gray">{r.status === 'planned' ? 'Planned' : r.source === 'propr' ? 'From Propr' : 'Open'}</Badge>
          {r.gate?.override && <Badge tone="red">✕ Against the gate</Badge>}
        </div>
        <div className="text-sm tabular text-text-primary">{tradeLine(r)}</div>
        <div className="text-xs text-text-secondary">
          {when(r.opened)}
          {r.note && !noting ? ` · ${r.note}` : ''}
        </div>
        {r.status === 'open' && mid != null && (
          <div className="text-sm tabular">
            <span className="text-text-secondary">Now </span>
            <span className="text-text-primary">{px(mid)}</span>
            {openR != null && <span className={signClass(openR)}> · {rMult(openR)}</span>}
            {openUsd != null && <span className={signClass(openUsd)}> · {usdSigned(openUsd)}</span>}
          </div>
        )}
        {r.flags.length > 0 && <p className="m-0 text-sm text-red-text">Rules broken: {r.flags.join(' · ')}</p>}
      </div>

      <LazyMount minHeight={300}>
        <div className="border-t border-border">
          <MarketChart coin={r.pair} tf={tf} onTfChange={setTf} lines={levelsOf(r)} funding={false} height={220} title={`${r.pair} price`} guide={false} />
        </div>
      </LazyMount>

      <div className="p-3 border-t border-border flex flex-col gap-2">
        <div className="flex flex-wrap items-end gap-2">
          {r.status === 'planned' ? (
            <>
              <Button tier="neutral" disabled={busy} onClick={() => void act(`/api/trades/${r.id}/fill`, {})}>
                Filled
              </Button>
              <Button tier="ghost" disabled={busy} onClick={() => void act(`/api/trades/${r.id}/cancel`, {})}>
                Cancel
              </Button>
            </>
          ) : r.source === 'propr' ? (
            <span className="text-sm text-text-secondary">Closes by itself when the position is gone on Propr.</span>
          ) : (
            <>
              <label className="field" style={{ width: 130 }}>
                <span className="label">Exit price</span>
                <input value={exit} onChange={(e) => setExit(e.target.value)} inputMode="decimal" />
              </label>
              <label className="field" style={{ width: 130 }}>
                <span className="label">or result $</span>
                <input value={resultUsd} onChange={(e) => setResultUsd(e.target.value)} inputMode="decimal" placeholder="-120" />
              </label>
              <Button tier="neutral" disabled={busy || (!exit.trim() && !resultUsd.trim())} onClick={() => void act(`/api/trades/${r.id}/close`, { exit: exit.trim(), result_usd: resultUsd.trim() })}>
                Close
              </Button>
              <Button tier="ghost" disabled={busy} onClick={() => void act(`/api/trades/${r.id}/cancel`, {})}>
                Didn’t fill
              </Button>
            </>
          )}
          <Button tier="ghost" disabled={busy} onClick={() => (setNote(r.note), setNoting((v) => !v))}>
            {noting ? 'Close note' : r.note ? 'Edit note' : 'Add note'}
          </Button>
        </div>
        {noting && (
          <div className="flex flex-wrap items-end gap-2">
            <label className="field grow" style={{ minWidth: 180 }}>
              <span className="label">Note (prices and risk stay as the gate judged them)</span>
              <input value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} />
            </label>
            <Button tier="neutral" disabled={busy} onClick={async () => (await act(`/api/trades/${r.id}/edit`, { note })) && setNoting(false)}>
              Save note
            </Button>
          </div>
        )}
        {msg && (
          <p role="alert" className={`m-0 text-sm ${msg.error ? 'text-red-text' : 'text-text-secondary'}`}>
            {msg.text}
          </p>
        )}
      </div>
    </article>
  )
}

// ---------- closed ----------

function Closed({ state }: { state: DeskState }) {
  const a = state.stats.all
  const list = useMemo(() => state.rows.filter((r) => r.status === 'closed'), [state.rows])
  const cols: Column<Row>[] = [
    { key: 'when', label: 'Closed', priority: 1, sortValue: (r) => r.closed ?? '', render: (r) => <span className="whitespace-nowrap">{when(r.closed)}</span> },
    { key: 'acct', label: 'Account', priority: 3, sortValue: (r) => r.account, render: (r) => FIRM[r.account] },
    { key: 'pair', label: 'Coin', priority: 1, sortValue: (r) => r.pair, render: (r) => <span className="font-medium text-text-primary">{r.pair}</span> },
    { key: 'side', label: 'Side', priority: 2, sortValue: (r) => r.side, render: (r) => <SideBadge side={r.side} /> },
    { key: 'entry', label: 'Entry', priority: 3, align: 'right', render: (r) => px(r.entry) },
    { key: 'exit', label: 'Exit', priority: 3, align: 'right', render: (r) => px(r.exit) },
    { key: 'r', label: 'R', priority: 1, align: 'right', sortValue: (r) => r.realized_r ?? -Infinity, render: (r) => <span className={signClass(r.realized_r)}>{rMult(r.realized_r)}</span> },
    { key: 'pnl', label: 'P&L', priority: 1, align: 'right', sortValue: (r) => r.pnl_usd ?? -Infinity, render: (r) => <span className={signClass(r.pnl_usd)}>{usdSigned(r.pnl_usd)}</span> },
    { key: 'pct', label: 'P&L %', priority: 4, align: 'right', sortValue: (r) => r.pnl_pct ?? -Infinity, render: (r) => <span className={signClass(r.pnl_pct)}>{pct(r.pnl_pct)}</span> },
    {
      key: 'flags',
      label: 'Rules',
      priority: 2,
      render: (r) =>
        r.flags.length ? (
          <span title={r.flags.join(' · ')}>
            <Badge tone="red">✕ {r.flags.length} broken</Badge>
          </span>
        ) : (
          <span className="text-text-secondary">—</span>
        ),
    },
  ]
  return (
    <Panel>
      <PanelHeader title="Closed">
        <span className="text-xs text-text-secondary tabular">{list.length}</span>
      </PanelHeader>
      <PanelBody>
        {list.length === 0 ? (
          <EmptyBlock label="No closed trades yet. Close an open trade with its exit price or its result and it lands here." />
        ) : (
          <>
            <p className="m-0 px-[var(--panel-pad)] py-2 text-sm text-text-muted tabular">
              {a.closed} closed · {fmt(a.win_rate, 0)}% won · average {rMult(a.avg_r)} · total {rMult(a.total_r)} · worst run {a.worst_streak} · {usdSigned(a.pnl_usd)}
            </p>
            <DataTable columns={cols} rows={list} rowKey={(r) => r.id} sortable defaultSort={{ key: 'when', dir: 'desc' }} />
          </>
        )}
      </PanelBody>
    </Panel>
  )
}

// ---------- gate log ----------

function GateLog({ state }: { state: DeskState }) {
  const { setState } = useDesk()
  const a = state.stats.all
  const list = useMemo(() => state.rows.filter((r) => r.status === 'blocked' || r.gate?.override).slice(0, 30), [state.rows])
  const [error, setError] = useState<string | null>(null)
  const remove = async (id: string) => {
    setError(null)
    try {
      setState((await api<{ state: DeskState }>(`/api/trades/${id}`, { method: 'DELETE' })).state)
    } catch (e) {
      setError(`Not removed: ${errText(e)}`)
    }
  }
  return (
    <Panel>
      <PanelHeader title="Gate log" />
      <PanelBody>
        <p className="m-0 px-[var(--panel-pad)] py-2 text-sm text-text-muted">
          This week: {a.blocked_week} blocked, {a.override_week} entered against the gate.
        </p>
        {error && (
          <p role="alert" className="m-0 px-[var(--panel-pad)] pb-2 text-sm text-red-text">
            {error}
          </p>
        )}
        {list.length === 0 ? (
          <EmptyBlock label="Nothing blocked yet." />
        ) : (
          <ul className="m-0 p-0 list-none">
            {list.map((r) => (
              <li key={r.id} className="px-[var(--panel-pad)] py-2.5 border-t border-border-subtle flex flex-col gap-1">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge tone="red">{r.status === 'blocked' ? '✕ Blocked' : '✕ Entered anyway'}</Badge>
                  <span className="text-md text-text-primary">
                    {FIRM[r.account]} · {r.pair} {r.side}
                  </span>
                  <span className="text-xs text-text-secondary">{when(r.opened)}</span>
                </div>
                <div className="text-sm tabular text-text-muted">{tradeLine(r)}</div>
                {(r.gate?.reasons ?? []).length > 0 && <p className="m-0 text-sm text-red-text">{r.gate!.reasons.join(' · ')}</p>}
                <div>
                  <button type="button" className="link-btn text-sm" onClick={() => void remove(r.id)}>
                    Remove
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </PanelBody>
    </Panel>
  )
}
