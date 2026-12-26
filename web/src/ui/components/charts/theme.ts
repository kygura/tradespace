// Colours for canvas charts: tokens as painted now, and tints of them.
export { paint as css } from '../../../lib/look'

/** Scales a hex or rgb(a) color's opacity by `a` (theme tokens may already carry alpha). */
export function alpha(color: string, a: number): string {
  if (color.startsWith('#') && color.length === 7) {
    const n = parseInt(color.slice(1), 16)
    return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`
  }
  const m = /rgba?\(([^)]+)\)/.exec(color)
  if (m) {
    const [r, g, b, a0] = m[1]!.split(',').map((x) => x.trim())
    return `rgba(${r},${g},${b},${(a0 == null ? 1 : Number(a0)) * a})`
  }
  return color
}

/** Black or white, whichever reads better on a painted colour. */
export function inkOn(color: string): string {
  const hex = /^#([0-9a-f]{6})$/i.exec(color)
  const rgb = hex ? [0, 2, 4].map((i) => parseInt(hex[1]!.slice(i, i + 2), 16)) : (/rgba?\(([^)]+)\)/.exec(color)?.[1] ?? '0,0,0').split(',').map(Number)
  const [r, g, b] = rgb.map((c) => (c / 255 <= 0.04045 ? c / 255 / 12.92 : ((c / 255 + 0.055) / 1.055) ** 2.4))
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b! > 0.179 ? 'black' : 'white'
}

/** A day on the axis of a simulated curve, month/day in UTC. */
export function fmtChartDate(ts: number): string {
  const d = new Date(ts)
  return `${String(d.getUTCMonth() + 1).padStart(2, '0')}/${String(d.getUTCDate()).padStart(2, '0')}`
}
