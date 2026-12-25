// Where liquidation levels sit on a rail: a real price scale, high at the top, with the current price among them.

export interface RailLevel {
  price: number
  usd: number
}

export interface RailRow extends RailLevel {
  /** Where the price is on the scale, 0 at the top to 1 at the bottom, moved only as far as its label needs. */
  y: number
  /** The bar's length against the largest level shown. */
  share: number
  /** The largest on its side of the price. */
  big: boolean
}

export interface RailModel {
  rows: RailRow[]
  nowY: number
}

/** Levels this close (as a share of the range) are one level. */
const MERGE = 0.015
/** The room a label needs, as a share of the rail's height. */
const LABEL = 0.06

/** Joins neighbours that sit within MERGE of the range: the sum of both, at the larger one's price. */
export function mergeLevels(levels: readonly RailLevel[], range: number): RailLevel[] {
  const out: (RailLevel & { top: number })[] = []
  for (const l of [...levels].sort((a, b) => a.price - b.price)) {
    const last = out[out.length - 1]
    if (last && l.price - last.price < MERGE * range) {
      if (l.usd > last.top) Object.assign(last, { price: l.price, top: l.usd })
      last.usd += l.usd
    } else out.push({ ...l, top: l.usd })
  }
  return out.map(({ price, usd }) => ({ price, usd }))
}

export function railModel(levels: readonly RailLevel[], now: number, max = 5): RailModel {
  const good = levels.filter((l) => l.price > 0 && l.usd > 0 && Number.isFinite(l.price) && Number.isFinite(l.usd))
  if (!good.length || !(now > 0)) return { rows: [], nowY: 0.5 }
  const prices = [now, ...good.map((l) => l.price)]
  const range = Math.max(...prices) - Math.min(...prices)
  // Each side is merged by itself, so a level above the price never joins one below it. Nearest to the price first.
  const side = (above: boolean) => {
    const merged = mergeLevels(good.filter((l) => (above ? l.price >= now : l.price < now)), range)
    const kept = [...merged].sort((a, b) => b.usd - a.usd).slice(0, max)
    return kept.sort((a, b) => Math.abs(a.price - now) - Math.abs(b.price - now))
  }
  const up = side(true)
  const down = side(false)

  // Give each side at least the room its labels need, then scale prices into what is left.
  const far = (s: RailLevel[]) => (s.length ? Math.abs(s[s.length - 1]!.price - now) : 0)
  const total = far(up) + far(down) || 1
  const needUp = up.length * LABEL
  const needDown = down.length * LABEL
  const nowY = Math.min(Math.max(far(up) / total, needUp), 1 - needDown)
  const perPrice = Math.min(up.length ? nowY / (far(up) || 1) : Infinity, down.length ? (1 - nowY) / (far(down) || 1) : Infinity)

  // Distances from the price: pushed outward until labels clear each other, then back in from the edge.
  const spread = (s: RailLevel[], room: number) => {
    const d = s.map((l) => Math.abs(l.price - now) * perPrice)
    for (let i = 0; i < d.length; i++) d[i] = Math.max(d[i]!, (i ? d[i - 1]! : 0) + LABEL)
    for (let i = d.length - 1; i >= 0; i--) d[i] = Math.min(d[i]!, i === d.length - 1 ? room : d[i + 1]! - LABEL)
    return d
  }
  const top = Math.max(...[...up, ...down].map((l) => l.usd))
  const rows = (s: RailLevel[], sign: 1 | -1, room: number): RailRow[] => {
    const d = spread(s, room)
    const biggest = Math.max(...s.map((l) => l.usd))
    return s.map((l, i) => ({ ...l, y: nowY + sign * d[i]!, share: l.usd / top, big: l.usd === biggest }))
  }
  return { rows: [...rows(up, -1, nowY).reverse(), ...rows(down, 1, 1 - nowY)], nowY }
}
