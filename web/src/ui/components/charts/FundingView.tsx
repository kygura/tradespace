import { useEffect, useMemo, useRef, useState } from 'react'
import { BaselineSeries, ColorType, HistogramSeries, createChart, type ISeriesApi, type MouseEventParams, type Time, type UTCTimestamp } from 'lightweight-charts'
import { fundingAprPct, hlFunding } from '../../../lib/hl'
import { useVisiblePoll } from '../../../lib/hooks'
import { usePainted } from '../../../lib/look'
import { isXyz, nameOf } from '../../../lib/markets'
import { bp, fmtUtcStamp, pct, signClass } from '../../../lib/num'
import { oneOf, useSaved } from '../../../lib/saved'
import { Segmented } from '../Segmented'
import { AsyncBody, SkeletonRows } from '../state'
import { alpha, css } from './theme'

// Funding instead of the candles: what holding costs a year and how far the perp trades from the price it follows, hour by
// hour on one time axis. Straight from Hyperliquid, which keeps no history of open interest, so that isn't here.

const RANGES = [
  { value: '1d', label: '1D', days: 1 },
  { value: '1w', label: '1W', days: 7 },
  { value: '1m', label: '1M', days: 30 },
  { value: '3m', label: '3M', days: 90 },
] as const
type Range = (typeof RANGES)[number]['value']
const HOUR = 3_600_000

export function useFundingRange() {
  const [range, setRange] = useSaved<Range>('chart.funding', '1w', oneOf(RANGES.map((r) => r.value)))
  return { range, picker: <Segmented label="Range" options={RANGES} value={range} onChange={setRange} /> }
}

export function FundingView({ coin, range }: { coin: string; range: Range }) {
  const days = RANGES.find((r) => r.value === range)!.days
  const q = useVisiblePoll(() => hlFunding(coin, Date.now() - days * 24 * HOUR, 5), 10 * 60_000, [coin, days])
  const painted = usePainted()
  const box = useRef<HTMLDivElement>(null)
  const [hover, setHover] = useState<number | null>(null)
  const pts = useMemo(() => {
    // One a full hour: the exchange stamps them some milliseconds after it.
    const by = new Map((q.data ?? []).map((p) => [Math.round(p.t / HOUR) * HOUR, p]))
    return [...by].map(([t, p]) => ({ t, apr: fundingAprPct(p.rate), gap: p.premium })).sort((a, b) => a.t - b.t)
  }, [q.data])

  useEffect(() => {
    const el = box.current
    if (!el || !pts.length) return
    const text = css('--color-text-secondary', '#7f8590')
    const border = css('--color-border', 'rgba(255,255,255,0.07)')
    const [up, down] = [css('--color-green', '#2eb57c'), css('--color-red', '#e24d5c')]
    const chart = createChart(el, {
      autoSize: true,
      layout: { background: { type: ColorType.Solid, color: 'transparent' }, textColor: text, fontFamily: getComputedStyle(document.body).fontFamily, fontSize: 11, attributionLogo: false, panes: { separatorColor: border, enableResize: false } },
      grid: { vertLines: { color: alpha(border, 0.55) }, horzLines: { color: alpha(border, 0.55) } },
      rightPriceScale: { borderColor: border, scaleMargins: { top: 0.24, bottom: 0.08 } },
      timeScale: { borderColor: border, timeVisible: days <= 7, secondsVisible: false, minBarSpacing: 0.1, fixLeftEdge: true, fixRightEdge: true },
      localization: { timeFormatter: (t: Time) => fmtUtcStamp(new Date((t as number) * 1000).toISOString()) },
    })
    const sec = (t: number) => (t / 1000) as UTCTimestamp
    const base = { priceLineVisible: false, lastValueVisible: false } as const
    const funding: ISeriesApi<'Histogram'> = chart.addSeries(HistogramSeries, { ...base, priceFormat: { type: 'custom', formatter: (v: number) => pct(v, 1), minMove: 0.01 } })
    funding.setData(pts.map((p) => ({ time: sec(p.t), value: p.apr, color: alpha(p.apr >= 0 ? up : down, 0.7) })))
    if (pts.some((p) => p.gap != null)) {
      const gap = chart.addSeries(
        BaselineSeries,
        { ...base, lineWidth: 1, baseValue: { type: 'price', price: 0 }, topLineColor: up, topFillColor1: alpha(up, 0.2), topFillColor2: alpha(up, 0.02), bottomLineColor: down, bottomFillColor1: alpha(down, 0.02), bottomFillColor2: alpha(down, 0.2), priceFormat: { type: 'custom', formatter: (v: number) => bp(v / 1e4), minMove: 0.01 } },
        1,
      )
      gap.setData(pts.map((p) => (p.gap == null ? { time: sec(p.t) } : { time: sec(p.t), value: p.gap * 1e4 })))
      gap.priceScale().applyOptions({ scaleMargins: { top: 0.24, bottom: 0.08 } })
      chart.panes().forEach((p) => p.setStretchFactor(1))
    }
    chart.timeScale().fitContent()
    const move = (p: MouseEventParams) => setHover(p.time == null ? null : (p.time as number) * 1000)
    chart.subscribeCrosshairMove(move)
    return () => {
      chart.unsubscribeCrosshairMove(move)
      chart.remove()
    }
  }, [pts, painted, days])

  const at = pts.find((p) => p.t === hover) ?? pts[pts.length - 1]
  const lane = (name: string, of: (p: (typeof pts)[number]) => number | null, write: (x: number | null) => string) => {
    const all = pts.flatMap((p) => of(p) ?? [])
    if (!all.length || !at) return null
    return (
      <dl className="lane">
        <div>
          <dt>{name}</dt>
          <dd className={signClass(of(at))}>{write(of(at))}</dd>
        </div>
        <div>
          <dt>High</dt>
          <dd>{write(Math.max(...all))}</dd>
        </div>
        <div>
          <dt>Low</dt>
          <dd>{write(Math.min(...all))}</dd>
        </div>
      </dl>
    )
  }
  return (
    <div className="trade-canvas">
      <AsyncBody
        loading={q.loading}
        data={pts.length ? pts : null}
        error={q.error}
        staleError={false}
        skeleton={<SkeletonRows />}
        empty={{ label: `Hyperliquid has no funding for ${nameOf(coin)} in this time.` }}
        onRetry={q.refetch}
      >
        {() => (
          <div className="relative flex-1 min-h-0">
            <div ref={box} className="absolute inset-0" role="img" aria-label={`Funding of ${nameOf(coin)} over ${days === 1 ? 'one day' : `${days} days`}`} />
            <div className="lanes">
              {lane('Funding a year', (p) => p.apr, (x) => pct(x, 1))}
              {lane(isXyz(coin) ? 'Against its index' : 'Against spot', (p) => p.gap, bp)}
            </div>
          </div>
        )}
      </AsyncBody>
    </div>
  )
}
