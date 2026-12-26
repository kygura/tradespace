import { useState } from 'react'
import { Tag, Button, DataTable, EmptyBlock, ErrorBlock, Panel, PanelBody, PanelHeader, Segmented, SkeletonRows, StatCell, type Column } from '../components'
import { GapChart } from '../components/charts/GapChart'
import { SaveButton } from './SaveButton'
import { errText } from '../../lib/api'
import { reasonText } from '../../lib/errors'
import { fmt, pct, px, signClass, usd, usdCompact, usdSigned } from '../../lib/num'
import { cashedPct, EXAMPLE, runLiquidity, toInput, type CashOutForm, type LiquidityResult, type LiquidityRun } from '../../lib/liquidity'

// Cash out: one long perp trade at several sizes and leverages (src/branches/liquidity.ts). Per run the paper gain, the
// gain after getting in and out through the volume that traded, and what took the difference.

const signed = (n: number) => <span className={signClass(Math.round(n))}>{usdSigned(n)}</span>
const plain = (n: number | null | undefined, d = 0) => (n == null ? '—' : `${fmt(n, d)}%`)
const days = (n: number | undefined) => (n === undefined ? '—' : `${n}d`)
const down = (n: number | undefined) => (n === undefined ? '—' : pct(-n, 1))
/** A cashed-out gain; struck through when no venue could have held the position. */
const cashed = (n: number, ghost: boolean | undefined) =>
  ghost ? (
    <span className="text-text-muted line-through" title="No venue here could hold this position">
      {usdSigned(n)}
    </span>
  ) : (
    signed(n)
  )

const COLUMNS: Column<LiquidityRun>[] = [
  { key: 'run', label: 'Run', priority: 1, render: (r) => <span className="whitespace-nowrap">{`${usdCompact(r.positionUsd).replace('.0', '')} ${r.leverage}x`}</span> },
  { key: 'venue', label: 'Venue', priority: 3, render: (r) => r.venue ?? 'none' },
  { key: 'paper', label: 'On paper', priority: 1, align: 'right', render: (r) => (r.paper ? signed(r.paper.pnlUsd) : '—') },
  {
    key: 'real',
    label: 'Cashed out',
    priority: 1,
    align: 'right',
    render: (r) => (r.real ? cashed(r.real.pnlUsd, r.ghost) : '—'),
  },
  { key: 'kept', label: 'Kept', priority: 3, align: 'right', render: (r) => plain(cashedPct(r)) },
  { key: 'dd', label: 'Max DD', priority: 3, align: 'right', render: (r) => down(r.drawdown?.pct) },
  { key: 'in', label: 'Days in', priority: 3, align: 'right', render: (r) => days(r.real?.entry?.days) },
  { key: 'out', label: 'Days out', priority: 3, align: 'right', render: (r) => days(r.real?.exit?.days) },
  { key: 'oi', label: 'Of open interest', priority: 3, align: 'right', render: (r) => plain(r.size?.oiPct) },
]

type Level = LiquidityResult['levels'][number]['runs'][number]
const LEVEL_COLUMNS: Column<Level>[] = [
  { key: 'lev', label: 'Lev', priority: 1, render: (r) => `${r.leverage}x` },
  { key: 'venue', label: 'Venue', priority: 3, render: (r) => r.venue ?? 'none' },
  { key: 'paper', label: 'On paper', priority: 3, align: 'right', render: (r) => (r.paperUsd === undefined ? '—' : signed(r.paperUsd)) },
  { key: 'real', label: 'Cashed out', priority: 1, align: 'right', render: (r) => (r.realUsd === undefined ? '—' : cashed(r.realUsd, r.ghost)) },
  { key: 'dd', label: 'Max DD', priority: 1, align: 'right', render: (r) => down(r.drawdown?.pct) },
  { key: 'liq', label: 'Closed by a fall of', priority: 3, align: 'right', render: (r) => (r.liquidationDropPct === undefined ? '—' : r.liquidationDropPct >= 100 ? 'never' : `${plain(r.liquidationDropPct)}${r.liquidatedOn ? `, on ${r.liquidatedOn}` : ''}`) },
  { key: 'ok', label: 'Survives', priority: 1, align: 'right', render: (r) => plain(r.survivalPct) },
]

function RunDetail({ run, account }: { run: LiquidityRun; account: number }) {
  if (run.error || !run.paper || !run.real || !run.gap) return <ErrorBlock message={reasonText(run.error, 'This run has no result.')} />
  const { paper, real, gap, size } = run
  const causes: [string, number][] = [
    ['Days spent getting in and out', gap.timingUsd],
    ['Slippage', gap.slippageUsd],
    ['Funding', gap.fundingUsd],
    ['Fees', gap.feesUsd],
    ...(Math.round(gap.uncashedUsd) !== 0 ? [['Could not be sold', gap.uncashedUsd] as [string, number]] : []),
  ]
  return (
    <div className="flex flex-col gap-3">
      <div className="text-xs text-text-secondary">
        {run.name} on {run.venue} · {usd(run.marginUsd)} margin ({fmt((run.marginUsd / account) * 100, 2)}% of the account), {usd(run.notionalUsd)} position
      </div>
      {(run.warnings ?? []).length > 0 && (
        <ul className="flex flex-col gap-1 text-sm text-text-primary list-disc pl-4">
          {run.warnings!.map((w) => (
            <li key={w}>{w}</li>
          ))}
        </ul>
      )}
      <GapChart run={run} />
      <div className="grid gap-3 md:grid-cols-2">
        <table className="text-sm tabular w-full self-start">
          <tbody>
            <tr>
              <td className="py-1">Gain on paper</td>
              <td className="py-1 text-right">{signed(paper.pnlUsd)}</td>
            </tr>
            {causes.map(([label, n]) => (
              <tr key={label} className="border-t border-border text-text-secondary">
                <td className="py-1">{label}</td>
                <td className="py-1 text-right">{signed(n)}</td>
              </tr>
            ))}
            <tr className="border-t border-border">
              <td className="py-1">Gain cashed out</td>
              <td className="py-1 text-right">{signed(real.pnlUsd)}</td>
            </tr>
            <tr className="border-t border-border text-text-secondary">
              <td className="py-1">Account at the end, paper / cashed out</td>
              <td className="py-1 text-right">
                {usd(paper.finalUsd)} / {usd(real.finalUsd)}
              </td>
            </tr>
          </tbody>
        </table>
        <table className="text-sm tabular w-full self-start">
          <thead>
            <tr className="text-text-secondary">
              <th />
              <th className="label text-right py-1">Entry</th>
              <th className="label text-right py-1">Exit</th>
            </tr>
          </thead>
          <tbody>
            {(
              [
                ['Dates', real.entry && `${real.entry.from.slice(2)} → ${real.entry.to.slice(5)}`, real.exit && `${real.exit.from.slice(2)} → ${real.exit.to.slice(5)}`],
                ['Days', days(real.entry?.days), days(real.exit?.days)],
                ['Average price', real.entry && `$${px(real.entry.avgPx)}`, real.exit && `$${px(real.exit.avgPx)}`],
                ['Slippage', plain(real.entry?.slipPct, 1), plain(real.exit?.slipPct, 1)],
                ['Most of a day’s volume', plain(real.entry?.peakSharePct, 1), plain(real.exit?.peakSharePct, 1)],
                ['All at once, of one day’s volume', plain(size?.entryDayPct), plain(size?.exitDayPct)],
              ] as const
            ).map(([label, a, b]) => (
              <tr key={label} className="border-t border-border">
                <td className="py-1 text-text-secondary">{label}</td>
                <td className="py-1 pl-3 text-right">{a ?? '—'}</td>
                <td className="py-1 pl-3 text-right">{b ?? '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {(run.falls ?? []).length > 0 && (
        <table className="text-sm tabular w-full">
          <thead>
            <tr className="text-text-secondary">
              <th className="label text-left py-1">Falls on the way</th>
              <th className="label text-right py-1">Price</th>
              <th className="label text-right py-1">Account lost</th>
              <th className="label text-right py-1">Of its profit</th>
            </tr>
          </thead>
          <tbody>
            {run.falls!.map((f) => (
              <tr key={f.from} className="border-t border-border">
                <td className="py-1 text-text-secondary">
                  {f.from.slice(2)} → {f.to.slice(5)}
                </td>
                <td className="py-1 text-right">{down(f.pricePct)}</td>
                <td className="py-1 text-right">{signed(-f.lostUsd)}</td>
                <td className="py-1 text-right">{plain(f.ofProfitPct)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {run.config && (
        <div className="flex items-center gap-2">
          <SaveButton key={run.name} branch={{ name: `${run.name} (paper)`, config: run.config }} />
          <span className="text-xs text-text-muted">Saves the paper version; saved branches replay without volume.</span>
        </div>
      )}
    </div>
  )
}

function Results({ res }: { res: LiquidityResult }) {
  const [pick, setPick] = useState(res.runs[0]?.name ?? '')
  const run = res.runs.find((r) => r.name === pick) ?? res.runs[0]!
  const low = res.monthLow
  const levels = res.levels.find((l) => l.positionUsd === run.positionUsd)
  return (
    <Panel>
      <PanelHeader title={`${res.coin} from ${res.input.startDate} to ${res.input.endDate ?? 'today'}`}>
        <Tag tone="gray">Historical simulation</Tag>
      </PanelHeader>
      <PanelBody className="p-[var(--panel-pad)] flex flex-col gap-3">
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
          {res.venues.map((v) => (
            <StatCell key={v.name} label={`${v.name}, start day`}>
              ${px(v.startPx)} · {usdCompact(v.startVolumeUsd)} traded
            </StatCell>
          ))}
          {res.venues.map((v) => (
            <StatCell key={`${v.name}-now`} label={`${v.name}, now`}>
              {v.oiUsd == null ? 'open interest unknown' : `${usdCompact(v.oiUsd)} open`}
              {v.maxLeverage != null && ` · max ${v.maxLeverage}x`}
            </StatCell>
          ))}
        </div>
        <DataTable columns={COLUMNS} rows={res.runs} rowKey={(r) => r.name} onRowClick={(r) => setPick(r.name)} isSelected={(r) => r.name === run.name} />
        <RunDetail run={run} account={res.input.accountUsd} />
        {levels && (
          <div className="flex flex-col gap-2">
            <div className="text-sm text-text-primary">
              {usd(levels.positionUsd)} {res.input.sizeIs === 'margin' ? 'of margin' : 'position'} at each leverage
            </div>
            <DataTable columns={LEVEL_COLUMNS} rows={levels.runs} rowKey={(r) => r.name} isSelected={(r) => r.leverage === run.leverage} />
            <div className="text-xs text-text-secondary">
              Survives: of all the days in this window, the share you could have bought on and held to the end without being liquidated. Max DD is the whole account's.
            </div>
          </div>
        )}
        <ul className="flex flex-col gap-1 text-xs text-text-secondary list-disc pl-4">
          {low && low.date !== res.input.startDate && (
            <li>
              The lowest close of that month was ${px(low.px)} on {low.date}, not on the start date.
            </li>
          )}
          {res.notes.map((n) => (
            <li key={n}>{n}</li>
          ))}
          {res.venues.map((v) => (
            <li key={v.name}>
              {v.name} leverage today: {v.tiers.length ? v.tiers.map((t) => `${t.leverage}x${t.toUsd == null ? '' : ` to ${usdCompact(t.toUsd).replace('.0', '')}`}`).join(', ') : 'unknown'}
              {v.tiers.some((t) => t.toUsd != null) && ' of position'}.
            </li>
          ))}
          <li>
            Each day the trade is at most {fmt(res.input.sharePct)}% of the volume, at the day's average price. Slippage is an estimate: {fmt(res.input.slippageX)} × daily volatility × √(share of the day). It starts fresh every
            day, so a long exit would likely cost more.
          </li>
          <li>Fees are taker: {res.venues.map((v) => `${v.name} ${fmt(v.feeBps)} bps`).join(', ')}. Funding is each day's real rate; longs were often paid.</li>
        </ul>
      </PanelBody>
    </Panel>
  )
}

export function CashOut() {
  const [form, setForm] = useState<CashOutForm>(EXAMPLE)
  const [res, setRes] = useState<LiquidityResult | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const edit = (p: Partial<CashOutForm>) => setForm((f) => ({ ...f, ...p }))
  const text = (key: 'coin' | 'account' | 'positions' | 'leverages' | 'share' | 'slippage', label: string, title?: string) => (
    <label className="field" title={title}>
      <span className="label">{label}</span>
      <input value={form[key]} onChange={(e) => edit({ [key]: e.target.value })} required />
    </label>
  )

  async function run() {
    const input = toInput(form)
    if (typeof input === 'string') return setError(input)
    setBusy(true)
    setError(null)
    try {
      setRes(await runLiquidity(input))
    } catch (e) {
      setError(errText(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <Panel>
        <PanelHeader title="Cash out" />
        <PanelBody className="p-[var(--panel-pad)]">
          <form
            className="flex flex-col gap-3"
            onSubmit={(e) => {
              e.preventDefault()
              if (!busy) void run()
            }}
          >
            <p className="text-sm text-text-secondary">A long perp trade, valued twice: on paper, and after buying and selling through the volume that traded each day.</p>
            <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
              {text('coin', 'Coin')}
              {text('account', 'Account $')}
              {text('positions', 'Position sizes $', 'Separate with commas. Each size runs at each leverage.')}
              {text('leverages', 'Leverage', 'Separate with commas')}
              <label className="field">
                <span className="label">Start</span>
                <input type="date" value={form.start} onChange={(e) => edit({ start: e.target.value })} required />
              </label>
              <label className="field">
                <span className="label">End (empty: today)</span>
                <input type="date" value={form.end} onChange={(e) => edit({ end: e.target.value })} />
              </label>
              {text('share', 'Max % of daily volume')}
              {text('slippage', 'Slippage ×', '1 is the standard square-root estimate; 2 doubles it; 0 turns it off')}
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Segmented
                label="What position size means"
                value={form.sizeIs}
                onChange={(sizeIs) => edit({ sizeIs })}
                options={[
                  { value: 'margin', label: 'Size is margin', title: '$100k at 3x holds $300k' },
                  { value: 'notional', label: 'Size is the position', title: '$100k at 3x holds $100k on $33k of margin' },
                ]}
              />
              <Button tier="primary" type="submit" disabled={busy}>
                {busy ? 'Running…' : 'Run'}
              </Button>
            </div>
          </form>
        </PanelBody>
      </Panel>
      {error && <ErrorBlock message={error} />}
      {busy && (
        <Panel>
          <PanelBody className="p-[var(--panel-pad)]">
            <SkeletonRows rows={5} />
          </PanelBody>
        </Panel>
      )}
      {!busy && res && <Results key={res.computed_at} res={res} />}
      {!busy && !res && !error && <EmptyBlock label="Nothing run yet. The form holds the VVV trade." />}
    </>
  )
}
