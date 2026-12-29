// Number parsing and printing for the desk. parseNum is the server's own (Spanish and English separators), so a
// number typed here reads the same on both sides.
export { parseNum } from '../../../src/journal/util.ts'

export const MINUS = '−'
const DASH = '—'
const ok = (x: number | null | undefined): x is number => x != null && Number.isFinite(x)

/** 1,234.5: up to `d` decimals, no trailing zeros. */
export function fmt(x: number | null | undefined, d = 2): string {
  return ok(x) ? x.toLocaleString('en-US', { maximumFractionDigits: d, minimumFractionDigits: 0 }) : DASH
}

/** Whole dollars with a typographic minus: −$1,204. */
export function usd(x: number | null | undefined): string {
  return ok(x) ? (x < 0 ? MINUS + '$' : '$') + Math.abs(Math.round(x)).toLocaleString('en-US') : DASH
}

/** Signed whole dollars: +$120, −$80, $0. */
export function usdSigned(x: number | null | undefined): string {
  if (!ok(x)) return DASH
  const r = Math.round(x)
  return (r > 0 ? '+' : r < 0 ? MINUS : '') + '$' + Math.abs(r).toLocaleString('en-US')
}

/** 1.45B, 13.2M, 2.8K: a size where the exact figure doesn't matter. */
export function compact(x: number | null | undefined): string {
  if (!ok(x)) return DASH
  const a = Math.abs(x)
  const sign = x < 0 ? MINUS : ''
  // From where it would round up to a thousand of the smaller unit: 999.96M is 1.00B, not 1000.0M.
  if (a >= 999.95e6) return `${sign}${(a / 1e9).toFixed(2)}B`
  if (a >= 999.95e3) return `${sign}${(a / 1e6).toFixed(1)}M`
  if (a >= 999.5) return `${sign}${(a / 1e3).toFixed(1)}K`
  return `${sign}${a.toFixed(0)}`
}

/** The same in dollars: $1.45B, −$2.8K. */
export function usdCompact(x: number | null | undefined): string {
  if (!ok(x)) return DASH
  return (x < 0 ? MINUS : '') + '$' + compact(Math.abs(x))
}

/** Always `d` decimals, for figures compared down a column: 1.20. */
export function fixed(x: number | null | undefined, d = 2): string {
  return ok(x) ? (x < 0 ? MINUS : '') + Math.abs(x).toFixed(d) : DASH
}

/** A fraction in basis points, signed: +3.2 bp. */
export function bp(frac: number | null | undefined): string {
  if (!ok(frac)) return DASH
  return (frac > 0 ? '+' : frac < 0 ? MINUS : '') + Math.abs(frac * 1e4).toFixed(1) + ' bp'
}

/** A level or a model's figure at a sensible precision for its size: 48,960, 61.5, 0.843. */
export function level(x: number | null | undefined): string {
  return !ok(x) ? DASH : Math.abs(x) >= 1000 ? fmt(x, 0) : fixed(x, Math.abs(x) >= 10 ? 1 : 3)
}

/** A percent that is already in percent units, signed: +1.2%, −0.4%. */
export function pct(x: number | null | undefined, d = 2): string {
  if (!ok(x)) return DASH
  // Sign from the rounded value, so −0.001% reads 0%, not −0%.
  const shown = fmt(Math.abs(x), d)
  return (shown === '0' ? '' : x > 0 ? '+' : MINUS) + shown + '%'
}

/** R multiples, signed: +1.8R, −1R. */
export function rMult(x: number | null | undefined, d = 2): string {
  if (!ok(x)) return DASH
  // Sign from the rounded value, so −0.01R at one decimal reads 0R, not −0R.
  const r = Number(x.toFixed(d))
  return (r > 0 ? '+' : r < 0 ? MINUS : '') + fmt(Math.abs(x), d) + 'R'
}

/** A price at up to 6 significant digits. */
export function px(x: number | null | undefined): string {
  return ok(x) ? x.toLocaleString('en-US', { maximumSignificantDigits: 6 }) : DASH
}

/** Tailwind text class for a signed value; zero and missing are neutral. */
export function signClass(n: number | null | undefined): string {
  if (!ok(n) || n === 0) return 'text-text-secondary'
  return n > 0 ? 'text-green-text' : 'text-red-text'
}

export function ago(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return ''
  const s = (now - Date.parse(iso)) / 1000
  if (!Number.isFinite(s)) return ''
  return s < 90 ? 'just now' : s < 5400 ? Math.round(s / 60) + ' min ago' : s < 129600 ? Math.round(s / 3600) + ' h ago' : Math.round(s / 86400) + ' d ago'
}

/** "Dec 26, 09:40" on this device's clock, the same in a browser of any language. */
export function when(iso: string | null | undefined): string {
  return iso ? new Date(iso).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }) : ''
}
/** "Sat, Dec 26" on this device's clock. */
export const weekday = (iso: string) => new Date(iso).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' })

/** `2026-09-23 08:05 UTC`; the input back when it does not parse. */
export function fmtUtcStamp(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return d.toISOString().replace('T', ' ').slice(0, 16) + ' UTC'
}

/** The same with its seconds: "14:05:09". */
export const clockSec = (ms: number) => new Date(ms).toLocaleTimeString('en-GB')
/** A time of day on this device: "14:05". */
export const clock = (ms: number) => new Date(ms).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })

/** "Dec 31" for a day or a time ("2026-12-31"), with the year when it isn't this one; what came in when it isn't a date. */
export function dayText(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return ''
  const d = new Date(iso.length === 10 ? `${iso}T00:00:00Z` : iso)
  if (Number.isNaN(d.getTime())) return iso
  const year = d.getUTCFullYear() === new Date(now).getUTCFullYear() ? undefined : 'numeric'
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year, timeZone: 'UTC' })
}

/** "Dec 25, 10:00" in UTC, for a chart whose axis is; with the year when it isn't this one. */
export const stampText = (ms: number, now = Date.now()) => `${dayText(new Date(ms).toISOString(), now)}, ${new Date(ms).toISOString().slice(11, 16)}`

/** Written levels with their thousands apart: "~66560" is "~66,560". Four digits stay as they are, so a year isn't touched. */
export const spaced = (text: string) => text.replace(/(?<![\d.,])\d{5,}(?!,?\d)/g, (n) => Number(n).toLocaleString('en-US'))

/** A typed price with its thousands apart: "63981" is "63,981". Anything that isn't a plain number stays as it was typed. */
export const grouped = (typed: string) => (/^\d{4,}(\.\d*)?$/.test(typed) ? typed.replace(/^\d+/, (n) => Number(n).toLocaleString('en-US')) : typed)

/** Server sentences with their days written as everywhere else: "until 2027-02-27" is "until Feb 27, 2027". */
export const datesIn = (text: string, now = Date.now()) => text.replace(/\b\d{4}-\d{2}-\d{2}\b/g, (d) => dayText(d, now))
