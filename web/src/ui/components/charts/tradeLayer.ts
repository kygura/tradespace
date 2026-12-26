// What is drawn over the candles: how much gets liquidated at each price, as bars against the price scale; the plan's
// area from its entry to its stop and target at the right; a word on each of its lines at the left; and his own fills.
import type { ISeriesPrimitive, IPrimitivePaneView, IPrimitivePaneRenderer, PrimitivePaneViewZOrder, SeriesAttachedParameter, Time, UTCTimestamp } from 'lightweight-charts'
import type { PriceLevel } from '../../../lib/chart-levels'
import { usdCompact } from '../../../lib/num'
import { alpha } from './theme'

export interface Fill {
  /** Milliseconds. */
  t: number
  price: number
  buy: boolean
  /** In coins; null when it isn't known. */
  size: number | null
}
export interface LayerColors {
  up: string
  down: string
  upText: string
  downText: string
  act: string
  panel: string
  font: string
  text: string
  muted: string
}
export interface LayerData {
  clusters: readonly PriceLevel[]
  plan: readonly PriceLevel[]
  fills: readonly Fill[]
  /** The candles in closed hours, first and last of each run. */
  shut: readonly (readonly [number, number])[]
  /** Opening times of the candles, to place a fill on its own. */
  times: readonly number[]
}

const WORD: Record<PriceLevel['kind'], string> = { entry: 'Entry', exit: 'Exit', stop: 'Stop', target: 'Target', tp: 'Target', liq: '', stops: '' }
const BAR = 9
const TAG = 20
/** How far the longest bar reaches in from the price scale. */
const reachOf = (w: number) => Math.min(120, w * 0.22)

/** The candle a moment falls in, or null when it is older than what is loaded. */
export function barAt(times: readonly number[], t: number): number | null {
  if (!times.length || t < times[0]!) return null
  let lo = 0
  let hi = times.length - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (times[mid]! <= t) lo = mid
    else hi = mid - 1
  }
  return times[lo]!
}

/** Moves labels apart so none covers another, keeping their order. */
export function spread(ys: readonly number[], gap: number): number[] {
  const order = ys.map((y, i) => ({ y, i })).sort((a, b) => a.y - b.y)
  for (let pass = 0; pass < 8; pass++) {
    let moved = false
    for (let k = 1; k < order.length; k++) {
      const over = gap - (order[k]!.y - order[k - 1]!.y)
      if (over <= 0.5) continue
      order[k - 1]!.y -= over / 2
      order[k]!.y += over / 2
      moved = true
    }
    if (!moved) break
  }
  const out: number[] = []
  for (const o of order) out[o.i] = o.y
  return out
}

export class TradeLayer implements ISeriesPrimitive<Time> {
  private on: SeriesAttachedParameter<Time> | null = null
  /** Called whenever the chart draws: what stands over it in the page follows the scale. */
  onDraw: (() => void) | null = null
  private data: LayerData = { clusters: [], plan: [], fills: [], shut: [], times: [] }
  constructor(private readonly c: LayerColors) {}

  attached(p: SeriesAttachedParameter<Time>) {
    this.on = p
  }
  detached() {
    this.on = null
  }
  set(data: LayerData) {
    this.data = data
    this.on?.requestUpdate()
  }
  /** Where each word was drawn, for what it says when pointed at. */
  private words: { f: Fill; x: number; y: number; w: number }[] = []
  fillAt(x: number, y: number): Fill | null {
    return this.words.find((r) => x >= r.x - 4 && x <= r.x + r.w + 4 && y >= r.y - 12 && y <= r.y + 26)?.f ?? null
  }
  updateAllViews() {
    this.onDraw?.()
  }
  /** The liquidation or stop bar under a point, for its exact price. */
  clusterAt(x: number, y: number): PriceLevel | null {
    const w = this.on?.chart.paneSize().width ?? 0
    if (x < w - reachOf(w)) return null
    const far = (l: PriceLevel) => Math.abs((this.y(l.price) ?? Infinity) - y)
    const near = [...this.data.clusters].sort((a, b) => far(a) - far(b))[0]
    return near && far(near) <= BAR ? near : null
  }
  paneViews(): readonly IPrimitivePaneView[] {
    return this.views
  }
  private view(zOrder: PrimitivePaneViewZOrder, draw: (ctx: CanvasRenderingContext2D, w: number, h: number) => void): IPrimitivePaneView {
    const renderer: IPrimitivePaneRenderer = {
      draw: (target) =>
        target.useMediaCoordinateSpace(({ context, mediaSize }) => {
          context.save()
          draw(context, mediaSize.width, mediaSize.height)
          context.restore()
        }),
    }
    return { zOrder: () => zOrder, renderer: () => renderer }
  }
  private readonly views = [this.view('bottom', (x, w, h) => this.under(x, w, h)), this.view('top', (x, w, h) => this.over(x, w, h))]

  private y(price: number) {
    return this.on?.series.priceToCoordinate(price) ?? null
  }

  private under(x: CanvasRenderingContext2D, w: number, h: number) {
    const { c, data } = this
    const scale = this.on?.chart.timeScale()
    const half = (scale?.options().barSpacing ?? 0) / 2
    x.fillStyle = alpha(c.muted, 0.1)
    for (const [a, b] of data.shut) {
      const [l, r] = [a, b].map((t) => scale?.timeToCoordinate((t / 1000) as UTCTimestamp) ?? null)
      if (l != null && r != null && r + half > 0 && l - half < w) x.fillRect(l - half, 0, r - l + 2 * half, h)
    }
    // The plan: what it risks and what it aims for, in the free space right of the last candle.
    const of = (...k: PriceLevel['kind'][]) => data.plan.filter((l) => k.includes(l.kind)).map((l) => l.price)
    const entries = of('entry')
    const ends = data.plan.filter((l) => l.kind === 'entry' && (l.box === 'first' || l.box === 'last')).map((l) => this.y(l.price))
    if (ends.length === 2 && ends[0] != null && ends[1] != null) {
      x.fillStyle = alpha(c.act, 0.1)
      x.fillRect(0, Math.min(ends[0], ends[1]), w, Math.abs(ends[0] - ends[1]))
    }
    if (entries.length) {
      const from = this.y(entries.reduce((a, b) => a + b, 0) / entries.length)
      const width = Math.min(160, w * 0.3)
      const area = (to: number | null, color: string) => {
        if (from == null || to == null) return
        x.fillStyle = alpha(color, 0.12)
        x.fillRect(w - width, Math.max(0, Math.min(from, to)), width, Math.min(h, Math.max(from, to)) - Math.max(0, Math.min(from, to)))
      }
      const stop = of('stop')[0]
      const targets = of('target', 'tp')
      if (stop != null) area(this.y(stop), c.down)
      if (targets.length) {
        const far = targets.reduce((a, b) => (Math.abs(b - entries[0]!) > Math.abs(a - entries[0]!) ? b : a))
        area(this.y(far), c.up)
      }
    }
    // Liquidations and stops: the bigger, the longer. Longs' sit under the price in red, shorts' above in green.
    const rows = data.clusters.flatMap((l) => {
      const y = this.y(l.price)
      return y != null && y > -BAR && y < h + BAR && (l.usd ?? 0) > 0 ? [{ y, l }] : []
    })
    const most = Math.max(...rows.map((r) => r.l.usd!), 1)
    const reach = reachOf(w)
    const biggest = (side: PriceLevel['side']) => rows.filter((r) => r.l.side === side && r.l.kind === 'liq').sort((a, b) => b.l.usd! - a.l.usd!)[0]
    const big = [biggest('long'), biggest('short')]
    x.font = `600 11px ${c.font}`
    x.textAlign = 'right'
    x.textBaseline = 'middle'
    for (const r of rows) {
      const long = r.l.side === 'long'
      const len = Math.max(6, (r.l.usd! / most) * reach)
      const liq = r.l.kind === 'liq'
      x.fillStyle = liq ? alpha(long ? c.down : c.up, big.includes(r) ? 0.7 : 0.4) : alpha(c.muted, 0.35)
      x.fillRect(w - len, r.y - BAR / 2, len, BAR)
      if (big.includes(r)) {
        x.fillStyle = long ? c.downText : c.upText
        x.fillText(usdCompact(r.l.usd).replace('.0', ''), w - len - 5, r.y)
      }
    }
  }

  private over(x: CanvasRenderingContext2D, w: number, h: number) {
    const { c, data } = this
    x.font = `600 11px ${c.font}`
    x.textBaseline = 'middle'
    const scale = this.on?.chart.timeScale()
    x.textAlign = 'center'
    this.words = []
    for (const f of data.fills) {
      const t = barAt(data.times, f.t)
      const at = t == null ? null : (scale?.timeToCoordinate((t / 1000) as UTCTimestamp) ?? null)
      const y = this.y(f.price)
      if (at == null || y == null || at < 0 || at > w) continue
      const word = f.buy ? 'Bought' : 'Sold'
      const wide = x.measureText(word).width + 10
      const top = f.buy ? y + 8 : y - 26
      if (top < 0 || top + 18 > h) continue
      // Whole words only, also at the left edge.
      const left = Math.max(2, at - wide / 2)
      this.words.push({ f, x: left, y: top, w: wide })
      x.fillStyle = f.buy ? c.up : c.down
      x.fillRect(at - 4, y - 1, 8, 2)
      pill(x, left, top, wide, 18, c.panel, f.buy ? c.up : c.down)
      x.fillStyle = f.buy ? c.upText : c.downText
      x.fillText(word, left + wide / 2, top + 9.5)
    }
    const tags = data.plan.flatMap((l) => {
      // A line of the draft has its name in the page (PlanLines.tsx), where it can be taken hold of.
      if (l.box) return []
      const y = this.y(l.price)
      return y != null && y > 0 && y < h ? [{ l, y }] : []
    })
    const ys = spread(tags.map((t) => t.y), TAG + 2)
    x.textAlign = 'left'
    tags.forEach(({ l }, i) => {
      const color = l.kind === 'stop' ? c.downText : l.kind === 'target' || l.kind === 'tp' ? c.upText : l.kind === 'exit' ? c.muted : c.act
      const word = l.tag ?? WORD[l.kind]
      const top = Math.max(1, Math.min(h - TAG - 1, ys[i]! - TAG / 2))
      // Beside the names of the draft's own lines, which are in the page and would cover it.
      const left = data.plan.some((q) => q.box) ? (w > 420 ? 144 : 68) : 12
      pill(x, left, top, x.measureText(word).width + 16, TAG, c.panel, color)
      x.fillStyle = c.text
      x.fillText(word, left + 8, top + TAG / 2 + 0.5)
    })
  }
}

function pill(x: CanvasRenderingContext2D, left: number, top: number, w: number, h: number, fill: string, line: string) {
  x.beginPath()
  x.roundRect(left + 0.5, top + 0.5, w, h - 1, 5)
  x.fillStyle = fill
  x.fill()
  x.strokeStyle = line
  x.lineWidth = 1
  x.stroke()
}
