import { useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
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
import { INTERVAL_MS, INTERVALS, type Bar, type Interval } from '../../../lib/hl'
import { endAt, useCandles } from '../../../lib/hooks'
import type { PriceLevel } from '../../../lib/chart-levels'
import { PRICE_CADENCE_MS } from '../../../lib/ease'
import { useHlReconnect, useHlSubscription, type WsCandle } from '../../../lib/hlWs'
import { closedRuns } from '../../../lib/hours'
import { INDICATORS, average, endsDay, hasVwap, isIndicators, rsi, vwap, type Indicator } from '../../../lib/indicators'
import { nameOf } from '../../../lib/markets'
import { compact, dayText, fmt, pct, px as fmtPrice, stampText } from '../../../lib/num'
import { usePainted } from '../../../lib/look'
import { useSaved } from '../../../lib/saved'
import { onTick } from '../../../lib/ticket'
import { Segmented } from '../Segmented'
import { Sheet } from '../Sheet'
import { AsyncBody, SkeletonRows } from '../state'
import { alpha, css, inkOn } from './theme'
import { PlanLines, type Hands, type OnChart } from './PlanLines'
import { TradeLayer, type Fill } from './tradeLayer'

// MarketChart: the chart on Trade, on TradingView's lightweight-charts (canvas): it holds thousands of bars, pans and
// zooms, and stacks panes on one time axis. Scrolling left pages in older history; the newest bar follows Hyperliquid's
// websocket, batched to one update every couple of seconds (calm desk: no movement per tick). Candles
// come straight from Hyperliquid's public API (lib/hl.ts); funding has a view of its own (FundingView.tsx). `lines` is the plan or trade on show and `context` the
// liquidation and stop clusters (GET /api/levels); tradeLayer.ts draws what sits over the candles.

type Timeframe = Interval
const TIMEFRAMES = INTERVALS
// Minutes stay lowercase so 1m and 1M (month) never read alike.
const TF_LABEL: Record<Timeframe, string> = { '1m': '1m', '3m': '3m', '5m': '5m', '15m': '15m', '30m': '30m', '1h': '1H', '2h': '2H', '4h': '4H', '12h': '12H', '1d': '1D', '1w': '1W' }
const TF_TITLE: Record<Timeframe, string> = { '1m': '1-minute candles', '3m': '3-minute candles', '5m': '5-minute candles', '15m': '15-minute candles', '30m': '30-minute candles', '1h': 'Hourly candles', '2h': '2-hour candles', '4h': '4-hour candles', '12h': '12-hour candles', '1d': 'Daily candles', '1w': 'Weekly candles' }
/** The six in the row; the rest are behind More. */
const ROW: readonly Timeframe[] = ['5m', '15m', '1h', '4h', '1d', '1w']
const options = (row: boolean) => TIMEFRAMES.filter((v) => ROW.includes(v) === row).map((v) => ({ value: v, title: TF_TITLE[v], label: TF_LABEL[v] }))
const TF_ROW = options(true)
const TF_MORE = options(false)

type Overlay = 'vol' | 'levels' | 'fills'
const OVERLAYS: { id: Overlay; label: string; title: string }[] = [
  { id: 'vol', label: 'Volume', title: 'Amount traded in each candle, in coins' },
  { id: 'levels', label: 'Liquidations', title: 'Dollars liquidated at each price: shorts above in green, longs below in red. Grey is resting stops.' },
  { id: 'fills', label: 'Your fills', title: 'Where your own trades opened and closed' },
]

export type { PriceLevel }

const DEFAULT_OVERLAYS: Record<Overlay, boolean> = { vol: true, levels: true, fills: true }
const PREFS_KEY = 'tradespace.chart.shown'
const isBool = (v: unknown): v is boolean => typeof v === 'boolean'

/** Start loading the previous page when fewer than this many bars remain off the left edge. */
const PREFETCH_BARS = 150
/** A candle and the gap after it. */
const barSpace = () => (window.innerWidth >= 1024 ? 8 : 6)
/** Free candles at the right, for the plan's area and the liquidation bars. */
const freeBars = () => (window.innerWidth >= 1024 ? 18 : 10)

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
  return tf === '1d' || tf === '1w' ? dayText(new Date(ms).toISOString()) : stampText(ms)
}

/** Index of the bar opening at `ms` (bars ascending), or -1. */
function findBar(bars: Bar[], ms: number): number {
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
  layer: TradeLayer
  colors: { up: string; down: string; upText: string; downText: string; act: string; muted: string }
}

/** Each line drawn over the candles or under them, and its colour. */
const DRAWN: Record<Indicator, readonly { name: string; of: (bars: Bar[]) => (number | null)[]; color: string }[]> = {
  ma: [
    { name: 'MA 20', of: (b) => average(b, 20), color: '--color-bench-btc' },
    { name: 'MA 50', of: (b) => average(b, 50), color: '--color-amber' },
    { name: 'MA 200', of: (b) => average(b, 200), color: '--color-bench-usdc' },
  ],
  vwap: [{ name: 'VWAP', of: vwap, color: '--color-equity' }],
  rsi: [{ name: 'RSI', of: rsi, color: '--color-equity' }],
}
/** RSI's own scale, and how much of the chart's height it gets. */
const RSI_SCALE = () => ({ priceRange: { minValue: 0, maxValue: 100 } })
const RSI_SHARE = 0.28

/** How often the newest candles are read while the stream is silent. */
const FALLBACK_MS = 15_000

export function MarketChart({
  coin,
  price,
  slow = false,
  tf,
  onTfChange,
  lines,
  context,
  fills,
  hands,
  asking,
  onFill,
  onPlus,
  full,
  onFull,
  start,
  menu,
}: {
  coin: string
  /** The price every other part of the page shows: the running candle ends at it. */
  price: number | null
  /** The stream is silent, so the newest candles are read instead. */
  slow?: boolean
  tf: Timeframe
  onTfChange: (tf: Timeframe) => void
  /** Entry, stop and target of the plan or trade on show. */
  lines?: readonly PriceLevel[]
  /** Liquidation and stop clusters. */
  context?: readonly PriceLevel[]
  fills?: readonly Fill[]
  /** The ticket's draft, for the lines that can be dragged. */
  hands: RefObject<Hands | null>
  /** The price box he is in ("the stop"): a click on the chart fills it. */
  asking: string | null
  onFill: (price: string) => void
  /** The + at the price scale: sets the entry. */
  onPlus: (price: string) => void
  /** The chart covers the window. */
  full: boolean
  onFull: (on: boolean) => void
  /** At the start of the row, and at the top of what More opens on a phone. */
  start: ReactNode
  menu: ReactNode
}) {
  const [overlays, setOverlays] = useState(loadPrefs)
  const candles = useCandles(coin, tf)
  const bars = useMemo(() => endAt(candles.bars, price, tf), [candles.bars, price, tf])
  const data = { ...candles, bars }
  const painted = usePainted()
  const [logScale, setLogScale] = useSaved('chart.log', false, isBool)
  const [picked, setPicked] = useSaved<Indicator[]>('chart.indicators', [], isIndicators)
  const drawn = useMemo(
    () => INDICATORS.filter((i) => picked.includes(i.id) && (i.id !== 'vwap' || hasVwap(tf))).flatMap((i) => DRAWN[i.id].map((d) => ({ ...d, under: i.id === 'rsi', values: d.of(bars) }))),
    [picked, tf, bars],
  )
  const [viewOpen, setViewOpen] = useState(false)
  const viewRef = useRef<HTMLButtonElement>(null)
  const [tip, setTip] = useState<Fill | null>(null)
  const [hover, setHover] = useState<number | null>(null)

  const containerRef = useRef<HTMLDivElement>(null)
  const chartRef = useRef<IChartApi | null>(null)
  const seriesRef = useRef<Series | null>(null)
  const onChart = useRef<OnChart | null>(null)
  const plusRef = useRef<HTMLButtonElement>(null)
  const plusAt = useRef<number | null>(null)
  const askingRef = useRef(asking)
  askingRef.current = asking
  const onFillRef = useRef(onFill)
  onFillRef.current = onFill
  const [chartVersion, setChartVersion] = useState(0)
  const pushed = useRef<{ version: number; generation: number; first: number; last: number; len: number } | null>(null)
  /** Last visible time range, so a rebuild (dark or light, volume on or off) keeps the view. */
  const view = useRef<{ generation: number; range: { from: Time; to: Time } } | null>(null)

  // Latest values for imperative callbacks.
  const barsRef = useRef(data.bars)
  barsRef.current = data.bars
  const loadOlderRef = useRef(data.loadOlder)
  loadOlderRef.current = data.loadOlder
  const hasMoreRef = useRef(data.hasMore)
  hasMoreRef.current = data.hasMore

  const hasBars = data.bars.length > 0
  const lastPrice = data.bars[data.bars.length - 1]?.c ?? 0
  const precision = precisionFor(lastPrice)

  // ── chart lifecycle: rebuilt when the theme, dark or light, or the pane set changes ──
  useEffect(() => {
    const el = containerRef.current
    if (!el || !hasBars) return
    const text = css('--color-text-secondary', '#7f8590')
    const border = css('--color-border', 'rgba(255,255,255,0.07)')
    const up = css('--color-green', '#2eb57c')
    const down = css('--color-red', '#e24d5c')
    const colors = {
      up,
      down,
      upText: css('--color-green-text', '#3fcf8e'),
      downText: css('--color-red-text', '#f56a76'),
      act: css('--color-entry', '#5897d7'),
      muted: text,
    }
    const font = getComputedStyle(document.body).fontFamily
    const hollow = getComputedStyle(document.documentElement).getPropertyValue('--candles-up').trim() === 'hollow'

    const chart = createChart(el, {
      autoSize: true,
      layout: {
        background: { type: ColorType.Solid, color: 'transparent' },
        textColor: text,
        fontFamily: font,
        fontSize: 11,
        attributionLogo: false,
        panes: { separatorColor: border, separatorHoverColor: alpha(text, 0.2), enableResize: true },
      },
      grid: { vertLines: { color: alpha(border, 0.55) }, horzLines: { color: alpha(border, 0.55) } },
      crosshair: { mode: CrosshairMode.Normal },
      rightPriceScale: { borderColor: border },
      timeScale: {
        borderColor: border,
        timeVisible: tf !== '1d' && tf !== '1w',
        secondsVisible: false,
        rightOffset: freeBars(),
        barSpacing: barSpace(),
        minBarSpacing: 0.2,
      },
      localization: { timeFormatter: (t: Time) => fmtBarTime((t as number) * 1000, tf) },
    })

    const candle = chart.addSeries(CandlestickSeries, {
      upColor: hollow ? css('--color-canvas', '#191613') : up,
      downColor: down,
      wickUpColor: up,
      wickDownColor: down,
      borderVisible: hollow,
      borderUpColor: up,
      borderDownColor: down,
      lastValueVisible: false,
      priceLineVisible: false,
    })
    const layer = new TradeLayer({ ...colors, font, panel: css('--color-canvas', '#191613'), text: css('--color-text-primary', '#f4f5f7') })
    candle.attachPrimitive(layer)
    const series: Series = { candle, layer, colors }

    if (overlays.vol) {
      series.vol = chart.addSeries(HistogramSeries, {
        priceScaleId: 'vol',
        priceFormat: { type: 'custom', formatter: compact, minMove: 1e-8 },
        lastValueVisible: false,
        priceLineVisible: false,
      })
      chart.priceScale('vol').applyOptions({ scaleMargins: { top: 0.86, bottom: 0 } })
      chart.priceScale('right').applyOptions({ scaleMargins: { top: 0.09, bottom: 0.16 } })
    }

    chartRef.current = chart
    seriesRef.current = series
    onChart.current = { chart, candle, layer }
    pushed.current = null
    setChartVersion((v) => v + 1)

    const onCrosshair = (param: MouseEventParams) => {
      setHover(param.time == null ? null : (param.time as number) * 1000)
      setTip(param.point && !param.paneIndex ? layer.fillAt(param.point.x, param.point.y) : null)
      // The + stays where the cursor last was, so it can be reached.
      const plus = plusRef.current
      if (!plus || !param.point) return
      if (param.paneIndex) return void (plus.hidden = true)
      plusAt.current = param.point.y
      plus.hidden = !!param.paneIndex || param.point.y > chart.paneSize().height
      plus.style.transform = `translate(${chart.paneSize().width}px, ${param.point.y}px)`
    }
    const onClick = (param: MouseEventParams) => {
      // Under the candles there are no prices to pick.
      if (param.paneIndex) return
      if (param.point) setTip(layer.fillAt(param.point.x, param.point.y))
      if (!askingRef.current || !param.point) return
      const price = candle.coordinateToPrice(param.point.y)
      const level = layer.clusterAt(param.point.x, param.point.y)
      if (level) onFillRef.current(String(level.price))
      else if (price != null && price > 0) onFillRef.current(onTick(price))
    }
    chart.subscribeClick(onClick)
    chart.subscribeCrosshairMove(onCrosshair)
    // A canvas doesn't redraw when its font arrives. The library measures its text again only when the font's name changes.
    let odd = false
    const onFont = () => chart.applyOptions({ layout: { fontFamily: (odd = !odd) ? `${font}, sans-serif` : font } })
    document.fonts.addEventListener('loadingdone', onFont)

    // Page in older history as the left edge approaches.
    const onRange = (range: { from: number; to: number } | null) => {
      const t = chart.timeScale().getVisibleRange()
      if (t && pushed.current) view.current = { generation: pushed.current.generation, range: t }
      if (range && range.from < PREFETCH_BARS && hasMoreRef.current) loadOlderRef.current()
    }
    chart.timeScale().subscribeVisibleLogicalRangeChange(onRange)

    return () => {
      chart.timeScale().unsubscribeVisibleLogicalRangeChange(onRange)
      document.fonts.removeEventListener('loadingdone', onFont)
      chart.unsubscribeCrosshairMove(onCrosshair)
      chart.unsubscribeClick(onClick)
      chart.remove()
      chartRef.current = null
      seriesRef.current = null
      onChart.current = null
    }
    // tf is read for axis formatting; a tf change also swaps the data generation.
  }, [painted, overlays.vol, hasBars, tf]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    chartRef.current?.priceScale('right').applyOptions({ mode: logScale ? PriceScaleMode.Logarithmic : PriceScaleMode.Normal })
  }, [logScale, chartVersion])

  useEffect(() => {
    seriesRef.current?.candle.applyOptions({ priceFormat: { type: 'custom', formatter: (v: number) => v.toLocaleString('en-US', { minimumFractionDigits: precision, maximumFractionDigits: precision }), minMove: 1 / 10 ** precision } })
  }, [precision, chartVersion])

  // The hours its own market is closed, for one that follows a stock, an index or a commodity.
  const [firstBar, lastBar] = [data.bars[0]?.t, data.bars[data.bars.length - 1]?.t]
  const shut = useMemo(
    () => closedRuns(coin, barsRef.current.map((b) => b.t), INTERVAL_MS[tf]),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [coin, tf, firstBar, lastBar, data.bars.length],
  )

  // ── the plan's lines: dashed, with the price on the scale and its word at the left ──
  const plan = useMemo(() => (lines ?? []).filter((l) => Number.isFinite(l.price) && l.price > 0), [lines])
  const clusters = useMemo(() => (overlays.levels ? (context ?? []) : []), [overlays.levels, context])
  const mine = useMemo(() => plan.filter((l) => l.box), [plan])
  /** The prices the scale was making room for when a line was picked up. */
  const heldAt = useRef<number[] | null>(null)
  const [holding, setHolding] = useState(false)
  const planKey = plan.map((l) => `${l.kind}:${l.price}`).join('|')
  useEffect(() => {
    const s = seriesRef.current
    if (!s || !plan.length) return
    const { act, muted, downText, upText } = s.colors
    const color: Record<PriceLevel['kind'], string> = { entry: act, exit: muted, stop: downText, target: upText, tp: upText, liq: muted, stops: muted }
    const made = plan.map((l) => s.candle.createPriceLine({ price: l.price, color: color[l.kind], lineWidth: 1, lineStyle: LineStyle.LargeDashed, axisLabelVisible: true, axisLabelTextColor: inkOn(color[l.kind]), title: '' }))
    // The trade's own prices stay on the scale, unless one is so far off that the candles would go flat.
    const trade = heldAt.current ?? plan.map((l) => l.price)
    s.candle.applyOptions({
      autoscaleInfoProvider: (base: () => AutoscaleInfo | null) => {
        const info = base()
        if (!info?.priceRange) return info
        const { minValue, maxValue } = info.priceRange
        const span = maxValue - minValue
        const near = trade.filter((p) => p > minValue - span && p < maxValue + span)
        // Room over the highest line, so its name stays clear of the figures at the top.
        return { margins: { above: 26, below: 0 }, priceRange: { minValue: Math.min(minValue, ...near), maxValue: Math.max(maxValue, ...near) } }
      },
    })
    return () => {
      // The series is gone when the chart was rebuilt; its lines went with it.
      if (seriesRef.current !== s) return
      made.forEach((pl) => s.candle.removePriceLine(pl))
      s.candle.applyOptions({ autoscaleInfoProvider: null })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [planKey, chartVersion, holding])

  // The price now, drawn here because the library's own label can't be told the colour of its text.
  const last = data.bars[data.bars.length - 1]
  const lastUp = !!last && last.c >= last.o
  useEffect(() => {
    const s = seriesRef.current
    if (!s || !lastPrice) return
    const color = lastUp ? s.colors.up : s.colors.down
    const line = s.candle.createPriceLine({ price: lastPrice, color, lineWidth: 1, lineStyle: LineStyle.Dotted, axisLabelVisible: true, axisLabelTextColor: inkOn(color), title: '' })
    return () => {
      if (seriesRef.current === s) s.candle.removePriceLine(line)
    }
  }, [lastPrice, lastUp, chartVersion])

  useEffect(() => {
    seriesRef.current?.layer.set({ clusters, plan, fills: overlays.fills ? (fills ?? []) : [], shut, times: data.bars.map((b) => b.t) })
  }, [clusters, plan, fills, overlays.fills, data.bars, shut, chartVersion])

  // ── data: full set on replace/prepend, incremental update for the live bar ──
  useEffect(() => {
    const chart = chartRef.current
    const s = seriesRef.current
    const bars = data.bars
    if (!chart || !s || bars.length === 0) return
    const prev = pushed.current
    const first = bars[0]!.t
    const last = bars[bars.length - 1]!.t
    const volColor = (b: Bar) => alpha(b.c >= b.o ? s.colors.up : s.colors.down, 0.35)

    const liveOnly =
      prev != null &&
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
      if (keep) {
        ts.setVisibleRange(keep)
      } else {
        ts.applyOptions({ barSpacing: barSpace(), rightOffset: freeBars() })
        ts.scrollToPosition(freeBars(), false)
      }
      // A short page can leave the view still at the edge: keep paging.
      const range = ts.getVisibleLogicalRange()
      if (range && range.from < PREFETCH_BARS && data.hasMore) queueMicrotask(() => loadOlderRef.current())
    }
    pushed.current = { version: chartVersion, generation: data.generation, first, last, len: bars.length }
  }, [data.bars, data.generation, data.hasMore, chartVersion])

  // ── moving averages, VWAP and RSI: drawn, and read by nothing ──
  const made = useRef(new Map<string, ISeriesApi<'Line'>>())
  const drawnKey = drawn.map((d) => d.name).join()
  useEffect(() => {
    const chart = chartRef.current
    if (!chart || !drawn.length) return
    const map = made.current
    for (const d of drawn) {
      const s = chart.addSeries(LineSeries, { color: css(d.color, '#7f8590'), lineWidth: d.under || d.name === 'VWAP' ? 2 : 1, lastValueVisible: false, priceLineVisible: false, crosshairMarkerVisible: false, autoscaleInfoProvider: d.under ? RSI_SCALE : () => null }, d.under ? 1 : 0)
      if (d.under) {
        s.applyOptions({ title: d.name, lastValueVisible: true, priceFormat: { type: 'custom', formatter: (v: number) => String(Math.min(100, Math.max(0, Math.round(v)))), minMove: 1 } })
        s.priceScale().applyOptions({ scaleMargins: { top: 0.08, bottom: 0.08 } })
        for (const price of [70, 30]) s.createPriceLine({ price, color: css('--color-border-strong', '#7f8590'), lineWidth: 1, lineStyle: LineStyle.Dotted, axisLabelVisible: false, title: '' })
        const [main, own] = chart.panes()
        main?.setStretchFactor(1 - RSI_SHARE)
        own?.setStretchFactor(RSI_SHARE)
      }
      map.set(d.name, s)
    }
    return () => {
      // The pane goes with its last series.
      if (chartRef.current === chart) map.forEach((s) => chart.removeSeries(s))
      map.clear()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [drawnKey, chartVersion])
  // VWAP starts again at 00:00 UTC, so the piece between two days isn't drawn. The library joins across missing points;
  // a point's colour is the colour of the piece after it.
  useEffect(() => {
    for (const d of drawn) made.current.get(d.name)?.setData(data.bars.flatMap((b, i) => (d.values[i] == null ? [] : [{ time: sec(b.t), value: d.values[i], ...(d.name === 'VWAP' && endsDay(data.bars, i) && { color: 'rgba(0,0,0,0)' }) }])))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [drawn, chartVersion])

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
  const { refreshHead } = candles
  useEffect(() => {
    if (!slow) return
    const t = setInterval(() => document.visibilityState !== 'hidden' && refreshHead(), FALLBACK_MS)
    return () => clearInterval(t)
  }, [slow, refreshHead])

  const legendBar = useMemo(() => {
    const bars = data.bars
    if (bars.length === 0) return null
    const i = hover != null ? findBar(bars, hover) : -1
    const idx = i >= 0 ? i : bars.length - 1
    return { bar: bars[idx]!, prev: idx > 0 ? bars[idx - 1]! : null, own: drawn.map((d) => ({ name: d.name, under: d.under, color: d.color, text: d.values[idx] == null ? '—' : d.under ? fmt(d.values[idx], 0) : d.values[idx]!.toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: precision }) })) }
  }, [data.bars, hover, drawn, precision])

  const toggle = (id: Overlay) => {
    const next = { ...overlays, [id]: !overlays[id] }
    setOverlays(next)
    savePrefs(next)
  }

  const hold = (held: boolean) => {
    heldAt.current = held ? plan.map((l) => l.price) : null
    setHolding(held)
  }
  /** The library takes the focus out of any field when the chart is pressed. The box he is in gets it straight back. */
  const keepBox = () => {
    const at = document.activeElement
    if (asking && at instanceof HTMLInputElement) setTimeout(() => at.focus({ preventScroll: true }))
  }
  const plus = () => {
    const price = plusAt.current == null ? null : seriesRef.current?.candle.coordinateToPrice(plusAt.current)
    if (price != null && price > 0) onPlus(onTick(price))
  }

  const check = (on: boolean, label: string, title: string, press: () => void) => (
    <button key={label} type="button" role="checkbox" aria-checked={on} title={title} onClick={press}>
      {label}
    </button>
  )
  const indicators = INDICATORS.map((i) => {
    const none = i.id === 'vwap' && !hasVwap(tf)
    return (
      <button key={i.id} type="button" role="checkbox" aria-checked={picked.includes(i.id) && !none} disabled={none} title={i.title} onClick={() => setPicked(picked.includes(i.id) ? picked.filter((x) => x !== i.id) : [...picked, i.id])}>
        {i.label}
      </button>
    )
  })
  const toggles = OVERLAYS.map((o) => check(overlays[o.id], o.label, o.title, () => toggle(o.id)))

  return (
    <>
      <div className="chart-toolbar">
        {start}
        <Segmented label="Time frame" options={TF_ROW} value={tf} onChange={onTfChange} />
        <span className="bar-gap max-lg:hidden" aria-hidden="true" />
        <div className="max-lg:hidden">
          <div role="group" aria-label="Show on the chart" className="toggles">
            {toggles}
          </div>
        </div>
        <button ref={viewRef} type="button" className="app-nav-link ml-auto" aria-haspopup="dialog" aria-expanded={viewOpen} onClick={() => setViewOpen(true)}>
          {ROW.includes(tf) ? 'More' : <b>{TF_LABEL[tf]}</b>} <span className="chev" aria-hidden="true" />
        </button>
        <Sheet open={viewOpen} onClose={() => setViewOpen(false)} anchor={viewRef} label="Chart" width={300}>
          <div className="chart-menu">
            {menu}
            <h3>Time frame</h3>
            <Segmented label="More time frames" options={TF_MORE} value={tf} onChange={onTfChange} />
            <h3>On the chart</h3>
            <div className="lg:hidden">
              <div role="group" aria-label="Show on the chart" className="toggles">
                {toggles}
              </div>
            </div>
            <div role="group" aria-label="More on the chart" className="toggles">
              {check(logScale, 'Log scale', 'Equal distances are equal percent moves', () => setLogScale(!logScale))}
            </div>
            <h3>Indicators</h3>
            <div role="group" aria-label="Indicators" className="toggles">
              {indicators}
            </div>
            <button type="button" className="btn" onClick={() => (setViewOpen(false), onFull(!full))}>
              {full ? 'Leave full screen' : 'Full screen'}
            </button>
          </div>
        </Sheet>
      </div>

      {/* The body keeps the chart's height while candles load, so switching coin or timeframe moves nothing below it. */}
      <div className="trade-canvas" data-asking={asking ? true : undefined}>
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
          empty={{ label: `Hyperliquid has no ${TF_LABEL[tf]} candles for ${nameOf(coin)}.` }}
          onRetry={data.reload}
        >
          {() => (
            <div className="relative flex-1 min-h-0" onMouseLeave={() => plusRef.current && (plusRef.current.hidden = true)}>
              {legendBar && <BarLine {...legendBar} />}
              <div ref={containerRef} className="absolute inset-0" onMouseDownCapture={keepBox} onTouchStartCapture={keepBox} role="img" aria-label={`${nameOf(coin)} ${tf} price chart with ${OVERLAYS.filter((o) => overlays[o.id]).map((o) => o.label).join(', ')}`} />
              <PlanLines key={chartVersion} lines={mine} on={onChart} hands={hands} onHold={hold} />
              <button ref={plusRef} hidden type="button" tabIndex={-1} aria-hidden="true" className="chart-plus" title="Set the entry here" onMouseDown={(e) => e.preventDefault()} onClick={plus}>
                +
              </button>
              {tip && !asking && (
                <p className="chart-hint" role="status">
                  {tip.buy ? 'Bought' : 'Sold'} {tip.size != null && `${fmt(tip.size, 4)} ${nameOf(coin)} `}at {fmtPrice(tip.price)}
                </p>
              )}
              {asking && (
                <p className="chart-hint">
                  <span className="fine">Click</span>
                  <span className="coarse">Tap</span> the chart to set {asking}
                </p>
              )}
              {data.loadingOlder && <span className="absolute left-2 bottom-8 text-xs text-text-secondary busy-label">Loading history…</span>}
            </div>
          )}
        </AsyncBody>
      </div>
    </>
  )
}

/** The bar under the cursor in one line over the candles. The chart keeps its top free for it. */
function BarLine({ bar, prev, own }: { bar: Bar; prev: Bar | null; own: { name: string; under: boolean; color: string; text: string }[] }) {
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
    <dl className="chart-legend m-0 absolute top-1 left-3 right-16 z-10 pointer-events-none flex flex-wrap gap-x-2 text-xs tabular">
      <div className="max-sm:hidden">{cell('O', 'Open', fmtPrice(bar.o))}</div>
      {cell('H', 'High', fmtPrice(bar.h))}
      {cell('L', 'Low', fmtPrice(bar.l))}
      {cell('C', 'Close', fmtPrice(bar.c))}
      <dd className={`m-0 ${tone}`}>{pct(change)}</dd>
      {own.length > 0 && (
        <div className="own">
          {own.map((x) => (
            <div key={x.name} data-under={x.under || undefined} style={{ color: `var(${x.color})` }}>
              <dt>{x.name}</dt>
              <dd>{x.text}</dd>
            </div>
          ))}
        </div>
      )}
    </dl>
  )
}
