import { useRef, useState } from 'react'
import { Link, useNavigate } from 'react-router'
import { framesApi, thesisApi } from '../../lib/api'
import { useCoins } from '../../lib/coins'
import { nameOf, tickerOf } from '../../lib/markets'
import { useDesk } from '../../lib/desk'
import { frameGlance } from '../../lib/frames'
import { fundingAprPct, hlCandles, type Market } from '../../lib/hl'
import { useMedia, useVisiblePoll } from '../../lib/hooks'
import { useMarkets } from '../../lib/live'
import { ago, fmt, pct, px, signClass, spaced, usdCompact } from '../../lib/num'
import { leanOf, plainWords, sizeWords, wrongWords } from '../../lib/words'
import { STANCE_TEXT, openMarks } from '../../lib/thesis'
import { tradePath } from '../../lib/trade'
import { Button } from './Button'
import { DataTable, type Column } from './DataTable'
import { MarkdownLite } from './DeskThesis'
import { Panel, PanelHeader } from './Panel'
import { Sheet } from './Sheet'
import { Tag } from './Tag'
import { useDown } from './Down'
import { ErrorBlock, SkeletonRows } from './state'
import { Spark } from './charts/Spark'

// Briefing: the read of the market in one sentence, the higher and the lower time frame kept apart, and his coins.

const NAMES = { htf: 'Higher time frame', ltf: 'Lower time frame' } as const
/** The scan rewrites the read every 4 hours at most (vercel.json, schedules.scan), with an hour to finish. */
const DUE_MS = 5 * 3_600_000
/** Coins in the table, and in a window tall enough for more; the chart's list has them all. */
const COINS = 8
const COINS_TALL = 16

export function Briefing() {
  const { state, today } = useDesk()
  const frames = useVisiblePoll(() => framesApi.read().then((r) => r.frames), 300_000)
  const down = useDown()
  const [open, setOpen] = useState(false)
  const button = useRef<HTMLButtonElement>(null)
  const regime = today?.runs[0]?.report?.regime ?? null
  const asOf = regime?.asOf ?? state?.regime?.asOf
  const headline = regime?.stance?.text ?? regime?.headline ?? state?.regime?.headline
  const risk = regime?.changeRisk
  const written = (frames.data ?? []).filter((f) => f.doc)
  const late = !!asOf && Date.now() - Date.parse(asOf) > DUE_MS
  return (
    <Panel>
      <PanelHeader title="Briefing">
        {asOf && (late ? <Tag tone="amber">Read {ago(asOf)}, due again</Tag> : <span className="text-text-secondary">Read {ago(asOf)}</span>)}
        {written.length > 0 && (
          <button ref={button} type="button" className="btn" aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)}>
            Full note
          </button>
        )}
      </PanelHeader>
      <div className="p-[var(--panel-pad)] grid gap-3">
        <p className={`headline ${late ? 'headline--old' : ''}`}>
          {(headline && plainWords(headline)) ?? (state ? 'The regime hasn’t been read yet, so its caps aren’t applied.' : down ? 'The read of the market comes back with the desk.' : 'Reading the regime…')}
        </p>
        {regime && (
          <div className="flex flex-wrap gap-1.5">
            {regime.stance?.riskScale != null && <Tag>{sizeWords(regime.stance.riskScale)}</Tag>}
            {regime.stance?.maxLeverage != null && <Tag>Up to {fmt(regime.stance.maxLeverage, 0)}x</Tag>}
            {risk?.band && (
              <Tag tone={risk.band === 'high' ? 'amber' : 'gray'}>
                Change risk {risk.band}
                {risk.lean && risk.lean !== 'none' ? `, leaning ${risk.lean}` : ''}
              </Tag>
            )}
          </div>
        )}
        {frames.data && frames.data.length > 0 && (
          <div className="frames">
            {frames.data.map((f) => {
              const g = f.doc ? frameGlance(f.doc.markdown) : null
              const lean = f.doc ? leanOf(f.doc.markdown) : null
              return (
                <section key={f.frame} className="frame">
                  <div>
                    <h3>{NAMES[f.frame]}</h3>
                    {f.due ? <Tag tone="amber">{f.doc ? `Written ${ago(f.doc.at)}, due again` : 'Not written yet'}</Tag> : <Tag>Written {ago(f.doc?.at)}</Tag>}
                  </div>
                  <p>{(g?.read && plainWords(g.read, lean)) || 'The next routine run writes it.'}</p>
                  {!!g?.levels.length && (
                    <div className="!justify-start">
                      {g.levels.map((l) => (
                        <Tag key={l.name}>
                          {/^invalid/i.test(l.name) ? (/below|above/i.test(l.name) ? plainWords(l.name, lean) : wrongWords(lean)) : plainWords(l.name, lean)} {spaced(l.price)}
                        </Tag>
                      ))}
                    </div>
                  )}
                </section>
              )
            })}
          </div>
        )}
      </div>
      <CoinsTable />
      <Sheet open={open} onClose={() => setOpen(false)} anchor={button} label="Full note" width={560}>
        <div className="p-4 grid gap-4">
          <div className="flex items-center justify-between gap-3">
            <h2 className="m-0 text-lg font-semibold">Full note</h2>
            <Button onClick={() => setOpen(false)}>Close</Button>
          </div>
          {written.map((f) => (
            <section key={f.frame}>
              <h3 className="m-0 text-base font-semibold">{NAMES[f.frame]}</h3>
              <p className="m-0 mb-2 text-text-secondary">
                {plainWords(f.doc!.reason)} Written {ago(f.doc!.at)}.
              </p>
              <MarkdownLite text={plainWords(f.doc!.markdown)} />
            </section>
          ))}
        </div>
      </Sheet>
    </Panel>
  )
}

function CoinsTable() {
  const navigate = useNavigate()
  const { coins } = useCoins()
  const markets = useMarkets()
  const tall = useMedia('(min-width: 1024px) and (min-height: 1200px)')
  const shown = coins.slice(0, tall ? COINS_TALL : COINS)
  const week = useVisiblePoll(
    async () => Object.fromEntries(await Promise.all(shown.map(async (c) => [c, await hlCandles(c, '4h', 42).then((b) => b.map((x) => x.c), () => [])] as const))) as Record<string, number[]>,
    1_800_000,
    [shown.join()],
  )
  const marks = openMarks(useVisiblePoll(() => thesisApi.list('open').then((r) => r.items), 120_000).data)
  const by = new Map((markets.data ?? []).map((m) => [m.coin, m]))
  const rows = shown.flatMap((c) => by.get(c) ?? [])
  if (!markets.data) return markets.loading ? <SkeletonRows rows={6} /> : <ErrorBlock message={markets.error ?? 'Hyperliquid isn’t answering right now.'} onRetry={markets.refetch} />
  const seven = (m: Market) => {
    const w = week.data?.[m.coin]
    return w?.length ? (m.px / w[0]! - 1) * 100 : null
  }
  const cols: Column<Market>[] = [
    { key: 'coin', label: 'Coin', priority: 1, sortValue: (m) => m.coin, render: (m) => <span className="font-semibold">{nameOf(m.coin)}</span> },
    { key: 'last', label: 'Last', priority: 1, align: 'right', render: (m) => <span className="font-semibold">{px(m.px)}</span>, list: 'end' },
    { key: 'day', label: '24 hours', priority: 1, align: 'right', sortValue: (m) => m.changePct, render: (m) => <span className={signClass(m.changePct)}>{pct(m.changePct)}</span>, list: 'end' },
    { key: 'spark', label: '7 days', priority: 1, render: (m) => <Spark values={week.data?.[m.coin] ?? []} label={`${nameOf(m.coin)}, last 7 days: ${pct(seven(m))}`} />, list: 'head' },
    { key: 'week', label: '', priority: 2, align: 'right', render: (m) => <span className={signClass(seven(m))}>{pct(seven(m))}</span>, list: 'hide' },
    {
      key: 'thesis',
      label: 'Thesis',
      priority: 2,
      render: (m) => {
        const t = marks.get(tickerOf(m.coin).toUpperCase())
        return t ? (
          <Link to={t.href} className={t.warn ? 'text-amber' : 'text-text-primary'} onClick={(e) => e.stopPropagation()}>
            {STANCE_TEXT[t.stance]}
            {t.warn ? ', a claim broke' : ''}
          </Link>
        ) : (
          <span className="text-text-secondary">None</span>
        )
      },
      list: 'hide',
    },
    { key: 'vol', label: 'Volume', priority: 3, align: 'right', sortValue: (m) => m.volumeUsd, render: (m) => usdCompact(m.volumeUsd), list: 'hide' },
    { key: 'fund', label: 'Funding a year', priority: 2, align: 'right', sortValue: (m) => m.funding, render: (m) => pct(fundingAprPct(m.funding), 1), list: 'hide' },
    { key: 'oi', label: 'Open interest', priority: 3, align: 'right', sortValue: (m) => m.oiUsd, render: (m) => usdCompact(m.oiUsd), list: 'hide' },
  ]
  return (
    <div className="coins border-t border-border">
      <p className="coins-head" aria-hidden="true">
        <span>7 days</span>
        <span>Last, 24 hours</span>
      </p>
      <DataTable columns={cols} rows={rows} rowKey={(m) => m.coin} sortable={false} onRowClick={(m) => navigate(tradePath(m.coin))} />
    </div>
  )
}
