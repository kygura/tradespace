import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  CandlestickSeries,
  ColorType,
  CrosshairMode,
  HistogramSeries,
  LineSeries,
  LineStyle,
  PriceScaleMode,
  createChart,
  type AutoscaleInfo,
  type IChartApi,
  type ISeriesApi,
  type MouseEventParams,
  type Time,
  type UTCTimestamp,
} from 'lightweight-charts'
import { fundingAprPct, INTERVALS, type Interval } from '../../../lib/hl'
import { useCandles, type ChartBar } from '../../../lib/hooks'
import type { PriceLevel } from '../../../lib/chart-levels'
import { PRICE_CADENCE_MS } from '../../../lib/ease'
import { useHlReconnect, useHlSubscription, type WsCandle } from '../../../lib/hlWs'
import { bp, compact, pct, px as fmtPrice } from '../../../lib/num'
import { useScheme } from '../../../lib/look'
import { HowToRead, type Term } from '../HowToRead'
import { Segmented } from '../Segmented'
import { Sheet } from '../Sheet'
import { AsyncBody, SkeletonRows } from '../state'
import { alpha, css } from './theme'

// Ported from hypertrade (src/ui/components/charts/MarketChart.tsx).
// MarketChart — docs/design/README.md §9.4. TradingView lightweight-charts (canvas), the
// one chart that isn't Recharts: it has to hold thousands of bars,
// pan/zoom, and stack panes on one time axis. Panes: price + volume, and a
// funding APR strip. Scrolling left pages in older history; the newest bar
// follows Hyperliquid's websocket, batched to one update every few seconds
// (calm desk: no per-tick movement).
//
// Trimmed for the desk: candles, funding and premium come straight from
// Hyperliquid's public API (lib/hl.ts), so there is one source and no
// open-interest pane; the premium pane reads fundingHistory's `premium`, the
// same call as funding. Added: `lines`, horizontal price lines for a trade's
// entry ladder, stop and targets, and `context`, the liquidation and stop
// clusters (GET /api/levels). The levels are named in a list under the chart,
// not on the canvas: names drawn there cover the candles and pile up.

type Timeframe = Interval
const TIMEFRAMES = INTERVALS
// Minutes stay lowercase so 1m and 1M (month) never read alike.
const TF_LABEL: Record<Timeframe, string> = { '5m': '5m', '15m': '15m', '1h': '1H', '4h': '4H', '1d': '1D', '1w': '1W' }
const TF_TITLE: Record<Timeframe, string> = { '5m': '5-minute candles', '15m': '15-minute candles', '1h': 'Hourly candles', '4h': '4-hour candles', '1d': 'Daily candles', '1w': 'Weekly candles' }
const TF_OPTIONS = TIMEFRAMES.map((v) => ({ value: v, title: TF_TITLE[v], label: TF_LABEL[v] }))

type Overlay = 'vol' | 'funding' | 'premium' | 'levels'
const OVERLAYS: { id: Overlay; label: string; title: string }[] = [
  { id: 'vol', label: 'Volume', title: 'Volume (base units)' },
  { id: 'funding', label: 'Funding', title: 'Funding, annualized (mean hourly rate per bar)' },
  { id: 'premium', label: 'Premium', title: 'Mark against oracle, basis points (mean hourly premium per bar)' },
  { id: 'levels', label: 'Liq / stops', title: 'Liquidation and stop clusters' },
]
/** Panes that need fundingHistory. */
const FUNDED: readonly Overlay[] = ['funding', 'premium']

export type { PriceLevel }

const TERMS: readonly Term[] = [
  ['Candles', 'One bar per timeframe step, in UTC. Green closed at or above its open, red below. The newest bar updates every few seconds.'],
  ['Open, high, low, close', 'Of the bar under the cursor, or the latest one. Change is the close against the previous bar\'s close.'],
  ['Volume', 'Bars at the bottom of the price pane: amount traded in the bar, in coins, coloured like its candle.'],
  ['Funding', 'Its own strip under the price: the mean hourly funding rate during the bar, scaled to a yearly percent. Green above zero means longs paid shorts; red below zero means shorts paid longs.'],
  ['Premium', 'Its own strip when on: how far the perp traded from the oracle (spot) price during the bar, in basis points (1 bp = 0.01%), from the premium Hyperliquid set each hour\'s funding from. Above zero the perp is rich to spot.'],
  ['Log', 'Switches the price axis to a log scale: equal distances are equal percent moves.'],
  ['Footer line', 'Where the candles come from and how far back the funding history on screen goes.'],
]
const LEVEL_TERMS: readonly Term[] = [
  ['Entry lines', 'Dashed lines at each planned or filled entry price. A ladder shows one line per order.'],
  ['Stop line', 'Red line at the stop price: where the trade is wrong and closes at a loss.'],
  ['Target line', 'Green line at the target price; a ladder of take-profits shows one line per target (TP 1, TP 2).'],
  ['Source', 'After the dot in the list under the chart: inbox is your submitted setup, setups log the desk\'s sized entry.'],
]
const CONTEXT_TERMS: readonly Term[] = [
  ['Liq lines', 'Amber dashed lines: where positions on Hyperliquid get liquidated, nearest and biggest cluster each side. Longs\' liquidations sit below the price, shorts\' above. measured: summed from crawled positions\' liquidation prices (a sample, with its coverage on the server); estimated (~): modelled by the watch from open interest added at price.'],
  ['Stops lines', 'Dotted grey lines: where crawled wallets rest reduce-only stop orders (the stop map), nearest and biggest cluster each side.'],
]
const DEFAULT_OVERLAYS: Record<Overlay, boolean> = { vol: true, funding: true, premium: false, levels: true }
const PREFS_KEY = 'tradespace.chart.overlays'

/** Start loading the previous page when fewer than this many bars remain off the left edge. */
const PREFETCH_BARS = 150
/** Bars in view on first load. */
const INITIAL_VIEW = 180

function loadPrefs(): Record<Overlay, boolean> {
  try {
    const raw = localStorage.getItem(PREFS_KEY)
    return raw ? { ...DEFAULT_OVERLAYS, ...(JSON.parse(raw) as Partial<Record<Overlay, boolean>>) } : DEFAULT_OVERLAYS
  } catch {
    return DEFAULT_OVERLAYS
  }
}

function savePrefs(p: Record<Overlay, boolean>) {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(p))
  } catch {
    // blocked storage: prefs last for this visit
  }
}

const sec = (ms: number) => (ms / 1000) as UTCTimestamp

/** Decimals that resolve a price's last meaningful digits (HL quotes 5 significant figures). */
function precisionFor(price: number): number {
  if (!(price > 0)) return 2
  return Math.min(10, Math.max(0, 4 - Math.floor(Math.log10(price))))
}

function fmtBarTime(ms: number, tf: Timeframe): string {
  const iso = new Date(ms).toISOString()
  if (tf === '1d' || tf === '1w') return iso.slice(0, 10)
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)}`
}

/** Index of the bar opening at `ms` (bars ascending), or -1. */
function findBar(bars: ChartBar[], ms: number): number {
  let lo = 0
  let hi = bars.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const t = bars[mid]!.t
    if (t === ms) return mid
    if (t < ms) lo = mid + 1
    else hi = mid - 1
  }
  return -1
}

interface Series {
  candle: ISeriesApi<'Candlestick'>
  vol?: ISeriesApi<'Histogram'>
  funding?: ISeriesApi<'Histogram'>
  premium?: ISeriesApi<'Line'>
  colors: { up: string; down: string; muted: string; text: string; amber: string }
}

export function MarketChart({
  coin,
  tf,
  onTfChange,
  lines,
  context,
  funding = true,
  height,
  title,
  header,
  guide = true,
  fill = false,
}: {
  coin: string
  tf: Timeframe
  onTfChange: (tf: Timeframe) => void
  /** Entry, stop and target levels drawn as price lines. */
  lines?: readonly PriceLevel[]
  /** Liquidation and stop clusters, drawn under `lines` while the Liq / stops toggle is on. */
  context?: readonly PriceLevel[]
  /** false: no funding or premium strip and no funding request (a trade's card only needs price). */
  funding?: boolean
  /** Price pane height in px; default 340 desktop / 240 mobile. */
  height?: number
  /** Words after the coin in the header, e.g. "price" or "long idea". */
  title?: string
  /** Shown between the title and the toolbar (Today's perp header and setup picker). */
  header?: ReactNode
  /** false hides the reading guide (the caller prints one for several charts). */
  guide?: boolean
  /** The chart takes the height its tile gives it (.trade-canvas), with its bar line over the candles; the tile's header names the coin, and
   * the levels are listed beside it. */
  fill?: boolean
}) {
  const [prefs, setOverlays] = useState(loadPrefs)
  const overlays = useMemo(() => ({ ...prefs, funding: funding && prefs.funding, premium: funding && prefs.premium, levels: !!context?.length && prefs.levels }), [prefs, funding, context?.length])
  const data = useCandles(coin, tf, overlays.funding || overlays.premium)
  const scheme = useScheme()
  const [logScale, setLogScale] = useState(false)
  const [viewOpen, setViewOpen] = useState(false)
  const viewRef = useRef<HTMLButtonElement>(null)
  const [hover, setHover] = useState<number | null>(null)

  const containerRef = useRef<HTMLDivElement>(null)
  const chartRef = useRef<IChartApi | null>(null)
  const seriesRef = useRef<Series | null>(null)
  const [chartVersion, setChartVersion] = useState(0)
  const pushed = useRef<{ version: number; generation: number; first: number; last: number; len: number; funded: boolean } | null>(null)
  /** Last visible time range, so a rebuild (dark or light, pane toggle) keeps the view. */
  const view = useRef<{ generation: number; range: { from: Time; to: Time } } | null>(null)

  // Latest values for imperative callbacks.
  const barsRef = useRef(data.bars)
  barsRef.current = data.bars
  const loadOlderRef = useRef(data.loadOlder)
  loadOlderRef.current = data.loadOlder
  const hasMoreRef = useRef(data.hasMore)
  hasMoreRef.current = data.hasMore

  const hasBars = data.bars.length > 0
  // The chart is rebuilt when a pane comes or goes; the level lines are redrawn without a rebuild.
  const overlayKey = OVERLAYS.filter((o) => o.id !== 'levels').map((o) => (overlays[o.id] ? o.id : '')).join(',')
  const lastPrice = data.bars[data.bars.length - 1]?.c ?? 0
  const precision = precisionFor(lastPrice)

  // ── chart lifecycle: rebuilt when the scheme or the pane set changes ──
  useEffect(() => {
    const el = containerRef.current
    if (!el || !hasBars) return
    const text = css('--color-text-secondary', '#8f9896')
    const border = css('--color-border', '#2c3233')
    const up = css('--color-green', '#81ba9b')
    const down = css('--color-red', '#d29592')
    const primary = css('--color-text-primary', '#eceeed')
    const amber = css('--color-amber', '#dcb862')
    const font = 'Geist, system-ui, sans-serif'

    const chart = createChart(el, {
      autoSize: true,
      layout: {
        background: { type: ColorType.Solid, color: 'transparent' },
        textColor: text,
        fontFamily: font,
        fontSize: 12,
        attributionLogo: false,
        panes: { separatorColor: border, separatorHoverColor: alpha(text, 0.2), enableResize: true },
      },
      grid: { vertLines: { color: alpha(border, 0.6) }, horzLines: { color: alpha(border, 0.6) } },
      crosshair: { mode: CrosshairMode.Normal },
      rightPriceScale: { borderColor: border },
      timeScale: {
        borderColor: border,
        timeVisible: tf !== '1d' && tf !== '1w',
        secondsVisible: false,
        rightOffset: 6,
        minBarSpacing: 0.2,
      },
      localization: { timeFormatter: (t: Time) => fmtBarTime((t as number) * 1000, tf) },
    })

    const candle = chart.addSeries(CandlestickSeries, {
      priceLineColor: css('--color-accent', '#8fb2ff'),
      upColor: up,
      downColor: down,
      wickUpColor: up,
      wickDownColor: down,
      borderVisible: false,
    })
    const series: Series = { candle, colors: { up, down, muted: text, text: primary, amber } }

    if (overlays.vol) {
      series.vol = chart.addSeries(HistogramSeries, {
        priceScaleId: 'vol',
        priceFormat: { type: 'custom', formatter: compact, minMove: 1e-8 },
        lastValueVisible: false,
        priceLineVisible: false,
      })
      chart.priceScale('vol').applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } })
      chart.priceScale('right').applyOptions({ scaleMargins: { top: 0.16, bottom: 0.2 } })
    }

    let pane = 1 // the funding strip, when on
    const paneFactors: number[] = [fill ? 5 : 3]
    if (overlays.funding) {
      series.funding = chart.addSeries(
        HistogramSeries,
        {
          title: 'Funding APR',
          priceLineVisible: false,
          priceFormat: { type: 'custom', formatter: (v: number) => pct(v, 1), minMove: 0.01 },
        },
        pane++,
      )
      series.funding.createPriceLine({ price: 0, color: border, lineWidth: 1, lineStyle: 0, axisLabelVisible: false, title: '' })
      paneFactors.push(1)
    }
    if (overlays.premium) {
      series.premium = chart.addSeries(
        LineSeries,
        {
          title: 'Premium bp',
          color: text,
          lineWidth: 1,
          priceLineVisible: false,
          priceFormat: { type: 'custom', formatter: (v: number) => bp(v / 1e4), minMove: 0.01 },
        },
        pane++,
      )
      series.premium.createPriceLine({ price: 0, color: border, lineWidth: 1, lineStyle: 0, axisLabelVisible: false, title: '' })
      paneFactors.push(1)
    }
    chart.panes().forEach((p, i) => p.setStretchFactor(paneFactors[i] ?? 1))

    chartRef.current = chart
    seriesRef.current = series
    pushed.current = null
    setChartVersion((v) => v + 1)

    const onCrosshair = (param: MouseEventParams) => {
      setHover(param.time == null ? null : (param.time as number) * 1000)
    }
    chart.subscribeCrosshairMove(onCrosshair)

    // Page in older history as the left edge approaches.
    const onRange = (range: { from: number; to: number } | null) => {
      const t = chart.timeScale().getVisibleRange()
      if (t && pushed.current) view.current = { generation: pushed.current.generation, range: t }
      if (range && range.from < PREFETCH_BARS && hasMoreRef.current) loadOlderRef.current()
    }
    chart.timeScale().subscribeVisibleLogicalRangeChange(onRange)

    return () => {
      chart.timeScale().unsubscribeVisibleLogicalRangeChange(onRange)
      chart.unsubscribeCrosshairMove(onCrosshair)
      chart.remove()
      chartRef.current = null
      seriesRef.current = null
    }
    // tf is read for axis formatting; a tf change also swaps the data generation.
  }, [scheme, overlayKey, hasBars, tf]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    chartRef.current?.priceScale('right').applyOptions({ mode: logScale ? PriceScaleMode.Logarithmic : PriceScaleMode.Normal })
  }, [logScale, chartVersion])

  useEffect(() => {
    seriesRef.current?.candle.applyOptions({ priceFormat: { type: 'price', precision, minMove: 1 / 10 ** precision } })
  }, [precision, chartVersion])

  // ── price levels: entry ladder, stop, targets; under them the liquidation and stop clusters ──
  const drawn = useMemo(() => [...(overlays.levels ? (context ?? []) : []), ...(lines ?? [])].filter((l) => Number.isFinite(l.price) && l.price > 0), [overlays.levels, context, lines])
  const linesKey = drawn.map((l) => `${l.kind}:${l.price}:${l.label}`).join('|')
  useEffect(() => {
    const s = seriesRef.current
    if (!s || !drawn.length) return
    const color: Record<PriceLevel['kind'], string> = { entry: s.colors.text, exit: s.colors.muted, stop: s.colors.down, target: s.colors.up, tp: s.colors.up, liq: alpha(s.colors.amber, 0.8), stops: alpha(s.colors.muted, 0.8) }
    const style: Record<PriceLevel['kind'], LineStyle> = { entry: LineStyle.Dashed, exit: LineStyle.Dashed, stop: LineStyle.Solid, target: LineStyle.Solid, tp: LineStyle.Solid, liq: LineStyle.LargeDashed, stops: LineStyle.Dotted }
    // The axis carries one price per kind of trade level, so labels never pile up there; the list has every one.
    const labelled = new Set<string>()
    const made = drawn.map((l) => {
      const onAxis = l.kind !== 'liq' && l.kind !== 'stops' && !labelled.has(l.kind)
      if (onAxis) labelled.add(l.kind)
      return s.candle.createPriceLine({ price: l.price, color: color[l.kind], lineWidth: 1, lineStyle: style[l.kind], axisLabelVisible: onAxis, title: fill && onAxis ? AXIS[l.kind] : '' })
    })
    // The trade's own prices stay on the scale, unless one is so far off that the candles would go flat.
    const trade = drawn.filter((l) => l.kind === 'entry' || l.kind === 'stop' || l.kind === 'target').map((l) => l.price)
    s.candle.applyOptions({
      autoscaleInfoProvider: (base: () => AutoscaleInfo | null) => {
        const info = base()
        if (!info?.priceRange) return info
        const { minValue, maxValue } = info.priceRange
        const span = maxValue - minValue
        const near = trade.filter((p) => p > minValue - span && p < maxValue + span)
        return { ...info, priceRange: { minValue: Math.min(minValue, ...near), maxValue: Math.max(maxValue, ...near) } }
      },
    })
    return () => {
      // The series is gone when the chart was rebuilt; its lines went with it.
      if (seriesRef.current !== s) return
      made.forEach((pl) => s.candle.removePriceLine(pl))
      s.candle.applyOptions({ autoscaleInfoProvider: null })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [linesKey, chartVersion])

  // ── data: full set on replace/prepend, incremental update for the live bar ──
  useEffect(() => {
    const chart = chartRef.current
    const s = seriesRef.current
    const bars = data.bars
    if (!chart || !s || bars.length === 0) return
    const prev = pushed.current
    const first = bars[0]!.t
    const last = bars[bars.length - 1]!.t
    const volColor = (b: ChartBar) => alpha(b.c >= b.o ? s.colors.up : s.colors.down, 0.35)
    const fundColor = (v: number) => alpha(v >= 0 ? s.colors.up : s.colors.down, 0.6)

    const liveOnly =
      prev != null &&
      prev.funded === (data.fundingFrom != null) &&
      prev.version === chartVersion &&
      prev.generation === data.generation &&
      prev.first === first &&
      (prev.len === bars.length || (prev.len + 1 === bars.length && prev.last < last))

    if (liveOnly) {
      // A batch can close one bar and open the next: settle the closed bar (still the series' last) before adding the new one.
      const fresh = bars.length > prev.len ? bars.slice(-2) : bars.slice(-1)
      for (const b of fresh) {
        s.candle.update({ time: sec(b.t), open: b.o, high: b.h, low: b.l, close: b.c })
        s.vol?.update({ time: sec(b.t), value: b.v, color: volColor(b) })
      }
    } else {
      const ts = chart.timeScale()
      const keep =
        prev && prev.version === chartVersion && prev.generation === data.generation
          ? ts.getVisibleRange()
          : view.current?.generation === data.generation
            ? view.current.range
            : null
      s.candle.setData(bars.map((b) => ({ time: sec(b.t), open: b.o, high: b.h, low: b.l, close: b.c })))
      s.vol?.setData(bars.map((b) => ({ time: sec(b.t), value: b.v, color: volColor(b) })))
      s.funding?.setData(
        bars.map((b) => (b.f == null ? { time: sec(b.t) } : { time: sec(b.t), value: fundingAprPct(b.f), color: fundColor(b.f) })),
      )
      s.premium?.setData(bars.map((b) => (b.p == null ? { time: sec(b.t) } : { time: sec(b.t), value: b.p * 1e4 })))

      if (keep) {
        ts.setVisibleRange(keep)
      } else {
        ts.setVisibleLogicalRange({ from: Math.max(0, bars.length - INITIAL_VIEW), to: bars.length + 6 })
      }
      // A short page can leave the view still at the edge: keep paging.
      const range = ts.getVisibleLogicalRange()
      if (range && range.from < PREFETCH_BARS && data.hasMore) queueMicrotask(() => loadOlderRef.current())
    }
    pushed.current = { version: chartVersion, generation: data.generation, first, last, len: bars.length, funded: data.fundingFrom != null }
  }, [data.bars, data.generation, data.hasMore, data.fundingFrom, chartVersion])

  // ── live: newest bar over the websocket, one batch per PRICE_CADENCE_MS (the latest value of each bar, so a bar
  // that closes inside a window keeps its close); refetch the head after a drop ──
  useHlSubscription<WsCandle>(
    coin ? { type: 'candle', coin, interval: tf } : null,
    (c) => {
      data.applyLive({ t: c.t, o: Number(c.o), h: Number(c.h), l: Number(c.l), c: Number(c.c), v: Number(c.v) })
    },
    { everyMs: PRICE_CADENCE_MS, keyOf: (c) => c.t },
  )
  useHlReconnect(data.refreshHead)

  const legendBar = useMemo(() => {
    const bars = data.bars
    if (bars.length === 0) return null
    const i = hover != null ? findBar(bars, hover) : -1
    const idx = i >= 0 ? i : bars.length - 1
    return { bar: bars[idx]!, prev: idx > 0 ? bars[idx - 1]! : null }
  }, [data.bars, hover])

  const toggle = (id: Overlay) => {
    const next = { ...prefs, [id]: !prefs[id] }
    setOverlays(next)
    savePrefs(next)
  }

  const toggles = (
        <div role="group" aria-label="chart panes" className="toggles">
          {OVERLAYS.filter((o) => (funding || !FUNDED.includes(o.id)) && (o.id !== 'levels' || !!context?.length)).map((o) => (
            <button key={o.id} type="button" role="checkbox" aria-checked={overlays[o.id]} title={o.title} onClick={() => toggle(o.id)}>
              {o.label}
            </button>
          ))}
          <button type="button" role="checkbox" aria-checked={logScale} title="Logarithmic price scale" onClick={() => setLogScale((v) => !v)}>
            Log
          </button>
        </div>
  )

  return (
    <div className={fill ? 'flex flex-col flex-1 min-h-0' : 'flex flex-col'}>
      {!fill && (
        <div className="panel-header flex-shrink-0">
          <h2 className="panel-title">
            {coin}
            {title ? ` · ${title}` : ''}
          </h2>
        </div>
      )}
      {header}
      {/* Timeframes on the left, panes on the right; on a phone the panes go under the timeframes. */}
      <div className="chart-toolbar flex-shrink-0 flex flex-wrap items-center justify-between gap-x-2 px-1 py-px border-b border-border">
        <Segmented className="seg--wrap" label="timeframe" options={TF_OPTIONS} value={tf} onChange={onTfChange} />
        {fill && (
          <>
            <div className="sm:hidden">
              <button ref={viewRef} type="button" className="app-nav-link" aria-haspopup="dialog" aria-expanded={viewOpen} onClick={() => setViewOpen(true)}>
                Show <span aria-hidden="true">▾</span>
              </button>
            </div>
            <Sheet open={viewOpen} onClose={() => setViewOpen(false)} anchor={viewRef} label="Show on the chart" width={240}>
              <div className="p-4">{toggles}</div>
            </Sheet>
          </>
        )}
        {!fill ? toggles : <div className="max-sm:hidden">{toggles}</div>}
      </div>

      {/* The body keeps the chart's height while candles load, so switching coin or timeframe moves nothing below it. */}
      <div className={fill ? 'relative trade-canvas flex flex-col' : undefined} style={fill ? undefined : { minHeight: chartHeight(overlays, height) }}>
        <AsyncBody
          loading={data.loading}
          data={hasBars ? data : null}
          error={data.error}
          staleError={false}
          skeleton={
            <div className="flex flex-col gap-2 p-[var(--panel-pad)]">
              <SkeletonRows />
              <span className="text-xs text-text-secondary text-center busy-label">Loading candles…</span>
            </div>
          }
          empty={{ label: `Hyperliquid has no ${TF_LABEL[tf]} candles for ${coin}. Check the ticker: it must be a perp listed there.` }}
          onRetry={data.reload}
        >
          {() => (
            <>
              {legendBar && (fill ? <BarLine {...legendBar} /> : <Legend tf={tf} {...legendBar} overlays={overlays} />)}
              <div className={fill ? 'relative flex-1 min-h-0' : 'relative'}>
                <div
                  ref={containerRef}
                  className={fill ? 'absolute inset-0' : 'w-full'}
                  style={fill ? undefined : { height: chartHeight(overlays, height) }}
                  role="img"
                  aria-label={`${coin} ${tf} price chart with ${OVERLAYS.filter((o) => overlays[o.id]).map((o) => o.title).join(', ')}`}
                />
                {data.loadingOlder && <span className="absolute left-2 bottom-8 text-xs text-text-secondary busy-label">Loading history…</span>}
              </div>
            </>
          )}
        </AsyncBody>
      </div>
      {!fill && <LevelList levels={drawn} last={lastPrice} />}
      {!fill && <Footnote first={data.bars[0]?.t ?? null} hasMore={data.hasMore} fundingFrom={data.fundingFrom} overlays={overlays} />}
      {guide && (
        <HowToRead className="px-[var(--panel-pad)] py-2 border-t border-border" terms={[...TERMS, ...(lines?.length ? LEVEL_TERMS : []), ...(context?.length ? CONTEXT_TERMS : [])]}>
          Price candles from Hyperliquid with volume{funding ? ' and a funding strip on the same time axis' : ''}.
          {lines?.length ? ' The solid and dashed lines are this trade’s entry, stop and targets.' : ' Look at where price moved while funding was far from zero.'}
          {context?.length ? ' Amber and dotted lines are where liquidations and resting stops sit; the list under the chart names each one.' : ''}
        </HowToRead>
      )}
    </div>
  )
}

/** What an axis label says beside its price. */
const AXIS: Record<PriceLevel['kind'], string> = { entry: 'Entry', exit: 'Exit', stop: 'Stop', target: 'Target', tp: 'Target', liq: '', stops: '' }

/** The bar under the cursor in one line over the candles. The chart keeps its top free for it. */
function BarLine({ bar, prev }: { bar: ChartBar; prev: ChartBar | null }) {
  const change = prev && prev.c > 0 ? (bar.c / prev.c - 1) * 100 : 0
  const tone = change > 0 ? 'text-green-text' : change < 0 ? 'text-red-text' : 'text-text-secondary'
  const cell = (label: string, title: string, value: string) => (
    <div className="flex gap-1">
      <dt className="text-text-secondary" title={title}>
        {label}
      </dt>
      <dd className={`m-0 ${tone}`}>{value}</dd>
    </div>
  )
  return (
    <dl className="chart-legend m-0 absolute top-1 left-2 right-16 z-10 pointer-events-none flex flex-wrap gap-x-2 text-xs tabular">
      <div className="max-sm:hidden">{cell('O', 'Open', fmtPrice(bar.o))}</div>
      {cell('H', 'High', fmtPrice(bar.h))}
      {cell('L', 'Low', fmtPrice(bar.l))}
      {cell('C', 'Close', fmtPrice(bar.c))}
      <dd className={`m-0 ${tone}`}>{pct(change)}</dd>
    </dl>
  )
}

function chartHeight(o: Record<Overlay, boolean>, price?: number): string {
  // docs/design/README.md §4.5: price area 240px mobile / 340px desktop, plus the funding strip.
  const base = price ?? (typeof window !== 'undefined' && window.innerWidth >= 1024 ? 340 : 240)
  return `${base + (o.funding ? 96 : 0) + (o.premium ? 96 : 0)}px`
}

function Legend({
  tf,
  bar,
  prev,
  overlays,
}: {
  tf: Timeframe
  bar: ChartBar
  prev: ChartBar | null
  overlays: Record<Overlay, boolean>
}) {
  const change = prev && prev.c > 0 ? (bar.c / prev.c - 1) * 100 : bar.o > 0 ? (bar.c / bar.o - 1) * 100 : 0
  const tone = change > 0 ? 'text-green-text' : change < 0 ? 'text-red-text' : 'text-text-secondary'
  // Its own strip above the candles. The cells keep their places while the numbers change, so moving the cursor never
  // pushes the chart around.
  const cell = (label: string, value: string, cls = 'text-text-primary') => (
    <div className="min-w-0 sm:flex sm:gap-2">
      <dt className="text-text-secondary">{label}</dt>
      <dd className={`m-0 whitespace-nowrap sm:min-w-[9ch] ${cls}`}>{value}</dd>
    </div>
  )
  return (
    <div className="chart-legend px-2 pt-2 pb-1 text-xs leading-snug tabular">
      <div className="text-text-secondary">{fmtBarTime(bar.t, tf)} UTC</div>
      <dl className="m-0 mt-1 grid grid-cols-4 gap-x-2 gap-y-1 sm:flex sm:flex-wrap sm:gap-x-3">
        {cell('Open', fmtPrice(bar.o))}
        {cell('High', fmtPrice(bar.h))}
        {cell('Low', fmtPrice(bar.l))}
        {cell('Close', fmtPrice(bar.c), tone)}
        {cell('Change', pct(change), tone)}
        {overlays.vol && cell('Volume', compact(bar.v))}
        {overlays.funding && cell('Funding', bar.f == null ? '—' : pct(fundingAprPct(bar.f), 1))}
        {overlays.premium && cell('Premium', bar.p == null ? '—' : bp(bar.p))}
      </dl>
    </div>
  )
}

const SWATCH: Record<PriceLevel['kind'], string> = {
  entry: 'border-dashed border-text-primary',
  exit: 'border-dashed border-text-muted',
  stop: 'border-solid border-red',
  target: 'border-solid border-green',
  tp: 'border-solid border-green',
  liq: 'border-dashed border-amber',
  stops: 'border-dotted border-text-secondary',
}

/** Every level drawn on the chart, highest price first, with its line, its name and how far it is from the last price. */
function LevelList({ levels, last }: { levels: readonly PriceLevel[]; last: number }) {
  if (!levels.length) return null
  const rows = [...levels].sort((a, b) => b.price - a.price)
  return (
    <ul aria-label="Levels on the chart" className="m-0 list-none px-2 py-2 border-t border-border grid grid-cols-[repeat(auto-fill,minmax(min(100%,300px),1fr))] gap-x-6 gap-y-1 text-xs tabular">
      {rows.map((l, i) => (
        <li key={`${l.kind} ${l.price} ${i}`} className="flex items-center gap-2 min-w-0">
          <span aria-hidden="true" className={`w-4 flex-shrink-0 border-t-2 ${SWATCH[l.kind]}`} />
          <span className="min-w-0 break-words text-text-secondary">{l.label}</span>
          <span className="ml-auto whitespace-nowrap text-text-primary">{fmtPrice(l.price)}</span>
          {last > 0 && <span className="w-[7ch] text-right whitespace-nowrap text-text-secondary">{pct((l.price / last - 1) * 100, 1)}</span>}
        </li>
      ))}
    </ul>
  )
}

function Footnote({ first, hasMore, fundingFrom, overlays }: { first: number | null; hasMore: boolean; fundingFrom: number | null; overlays: Record<Overlay, boolean> }) {
  const date = (ms: number) => new Date(ms).toISOString().slice(0, 10)
  const parts: string[] = []
  parts.push(first != null ? `Candles from ${date(first)}${hasMore ? ', drag left for more' : ', the full history'}` : 'Candles from Hyperliquid')
  if (overlays.funding || overlays.premium) parts.push(fundingFrom != null ? `${overlays.funding && overlays.premium ? 'Funding and premium' : overlays.funding ? 'Funding' : 'Premium'} from ${date(fundingFrom)}` : 'Funding loading')
  return (
    <div className="px-2 py-2 border-t border-border text-xs text-text-secondary flex flex-wrap gap-x-4 gap-y-1">
      {parts.map((p) => (
        <span key={p}>{p}</span>
      ))}
    </div>
  )
}
