// The thesis Levels the code reads, ported from propr-desk (agent/src/levels.ts, backend/src/guards.ts, agent/src/chase.ts).
// propr-desk had one THESIS.md split by asset with a Levels table whose header names the markets. Tradespace keeps its
// thesis in the HTF and LTF documents (frames.ts) plus the desk's own THESIS.md; every one of them is read the same way:
//
// - A Levels table names its coins either in the header (`| Level | BTC | ETH |`, propr-desk's shape) or per row (a
//   column headed coin/asset/market, or a first cell that is a coin). Every number in such a cell within ±25% of the
//   coin's mid is a level; "88,000-89,500" gives both edges and is also a zone.
// - BIAS: the newest "BIAS long|short|flat" line for a coin ("BTC: BIAS short", "BIAS ETH long"); a line naming no
//   coin applies to every coin that has none of its own.
// - Swings, touches and the EMA read candles, so a level can also be a real 4h or daily swing.
//
// Pure.
import type { Bar } from "../types.ts";
import type { Side } from "./types.ts";

export type LevelSource = "thesis" | "4h" | "1d";
export interface Level { coin: string; px: number; source: LevelSource; label?: string }
export interface Zone { coin: string; lo: number; hi: number; label: string }

const NUM = "\\d{1,3}(?:,\\d{3})+(?:\\.\\d+)?|\\d+(?:\\.\\d+)?";
const NUM_RE = new RegExp(`(?<![A-Za-z\\d.])(?:${NUM})(?![A-Za-z%\\d]|\\.\\d)`, "g");
const RANGE_RE = new RegExp(`(${NUM})\\s*(?:-|–|—|to)\\s*(${NUM})`, "g");
const COIN_COL = /^(coin|asset|market|ticker|symbol)$/i;
const num = (s: string) => Number(s.replace(/,/g, ""));

/** The coin a header or cell names: "BTC", "btc", "BTC-PERP", "xyz:BTC". */
function coinOf(cell: string, coins: ReadonlySet<string>): string | undefined {
  const t = cell.trim().toUpperCase().replace(/^[A-Z]+:/, "").replace(/[-/ ](PERP|USD|USDT|USDC)$/, "");
  return coins.has(t) ? t : undefined;
}

/** Every cell of the markdown tables that belongs to a coin, with its row's label (first non-coin cell). */
export function* coinCells(text: string, coinList: readonly string[]): Generator<{ coin: string; cell: string; label: string }> {
  const coins = new Set(coinList.map((c) => c.toUpperCase()));
  let head: string[] | null = null;
  let cols: (string | undefined)[] = [];
  let coinCol = -1;
  for (const line of text.split("\n")) {
    const t = line.trim();
    if (!t.startsWith("|")) { head = null; continue; }
    if (/^[\s|:-]+$/.test(t)) continue;
    const cells = t.replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
    if (!head) {
      head = cells;
      cols = cells.map((c) => coinOf(c, coins));
      coinCol = cells.findIndex((c) => COIN_COL.test(c));
      if (cols.some(Boolean)) continue;
      // a header that names no column as a coin and has no coin column: the rows may name it in the first cell
      if (coinCol < 0 && coinOf(cells[0] ?? "", coins)) { cols = []; coinCol = 0; head = cells.map(() => ""); }
      else continue;
    }
    if (cols.some(Boolean)) {
      for (const [i, cell] of cells.entries()) if (cols[i]) yield { coin: cols[i]!, cell, label: cells[0] ?? "" };
    } else if (coinCol >= 0) {
      const coin = coinOf(cells[coinCol] ?? "", coins);
      if (!coin) continue;
      const rest = cells.filter((_, i) => i !== coinCol);
      const label = rest.find((c) => !new RegExp(`^(?:${NUM})$`).test(c.replace(/\s/g, ""))) ?? "";
      for (const cell of rest) yield { coin, cell, label };
    }
  }
}

/** The thesis levels for the coins with a mid: numbers within ±25% of it (a percentage like 78.6% is not a price). */
export function thesisLevels(text: string, mids: Record<string, number>): Level[] {
  const out = new Map<string, Level>();
  for (const { coin, cell, label } of coinCells(text, Object.keys(mids))) {
    const mid = mids[coin];
    if (!mid) continue;
    for (const m of cell.matchAll(NUM_RE)) {
      const px = num(m[0]);
      if (px > 0 && Math.abs(px - mid) <= 0.25 * mid) out.set(`${coin}|${px}`, { coin, px, source: "thesis", label });
    }
  }
  return [...out.values()];
}

/** The zones for one coin: a cell holding two distinct prices ("88,000-89,500", "88000 to 89500"). */
export function thesisZones(text: string, coin: string, coins: readonly string[] = [coin]): Zone[] {
  return [...coinCells(text, coins)].filter((c) => c.coin === coin).flatMap(({ cell, label }) =>
    [...cell.matchAll(RANGE_RE)].flatMap((m) => {
      const [a, b] = [num(m[1]!), num(m[2]!)];
      return a !== b ? [{ coin, lo: Math.min(a, b), hi: Math.max(a, b), label }] : [];
    }));
}

/** Does any document carry a Levels table that names at least one coin? */
export function namesACoin(text: string, coins: readonly string[]): boolean {
  for (const _ of coinCells(text, coins)) return true;
  return false;
}

// ---------- bias ----------

export type Bias = "long" | "short" | "flat";

/** The newest BIAS for `coin` across `texts` (newest first: the journal, then LTF, then HTF). A coin-specific line wins
 * over a coinless one in the same text; null when no text says. */
export function parseBias(texts: readonly string[], coin: string): Bias | null {
  const c = coin.toUpperCase();
  for (const text of texts) {
    let general: Bias | null = null;
    const lines = text.split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      const l = lines[i]!;
      const m = l.match(/\bBIAS\b\s*:?\s*(?:([A-Z][A-Z0-9]{1,9})\s*:?\s*)?(long|short|flat|neutral)\b/i);
      if (!m) continue;
      const named = m[1]?.toUpperCase() ?? l.match(/^\W*([A-Z][A-Z0-9]{1,9})\b\s*[:\-]/)?.[1]?.toUpperCase() ?? null;
      const b = (m[2]!.toLowerCase() === "neutral" ? "flat" : m[2]!.toLowerCase()) as Bias;
      if (named === c) return b;
      if (!named && !general) general = b;
    }
    if (general) return general;
  }
  return null;
}

// ---------- candles ----------

export const SWING_BARS = { "4h": 20, "1d": 10 } as const;
export const EXTREME_PCT = 0.1;
export const EMA_BARS = 20;

/** Swing highs and lows (a pivot beats the bar on each side) of the last `bars` candles, plus the window's high and low. */
export function swingLevels(closed: readonly Bar[], bars: number): number[] {
  const w = closed.slice(-bars);
  if (!w.length) return [];
  const out = [Math.max(...w.map((k) => k.h)), Math.min(...w.map((k) => k.l))];
  for (let i = 1; i < w.length - 1; i++) {
    if (w[i]!.h > w[i - 1]!.h && w[i]!.h > w[i + 1]!.h) out.push(w[i]!.h);
    if (w[i]!.l < w[i - 1]!.l && w[i]!.l < w[i + 1]!.l) out.push(w[i]!.l);
  }
  return out;
}

/** How many of the last `bars` candles touched `level` (high or low within `tolPct`). */
export function levelTouches(closed: readonly Bar[], bars: number, level: number, tolPct: number): number {
  const tol = (level * tolPct) / 100;
  return closed.slice(-bars).filter((k) => Math.abs(k.h - level) <= tol || Math.abs(k.l - level) <= tol).length;
}

export function ema(closed: readonly Bar[], n = EMA_BARS): number | null {
  if (closed.length < n) return null;
  const k = 2 / (n + 1);
  let e = closed.slice(0, n).reduce((s, c) => s + c.c, 0) / n;
  for (const c of closed.slice(n)) e = c.c * k + e * (1 - k);
  return e;
}

/** The 4h and the daily close are both on the side's side of their EMA20. */
export function htfAgrees(side: Side, closed4h: readonly Bar[], closed1d: readonly Bar[]): { ok: boolean; why: string } {
  const one = (name: string, rows: readonly Bar[]) => {
    const e = ema(rows), last = rows.at(-1)?.c;
    if (e === null || last === undefined) return { ok: false, why: `${name}: fewer than ${EMA_BARS} closed candles` };
    return { ok: side === "long" ? last > e : last < e, why: `${name} close ${+last.toPrecision(6)} ${last > e ? "above" : "below"} EMA${EMA_BARS} ${+e.toPrecision(6)}` };
  };
  const a = one("4h", closed4h), b = one("1d", closed1d);
  return { ok: a.ok && b.ok, why: `${a.why}; ${b.why}` };
}

/** Candles whose period has ended by `now`. */
export function closedOnly(bars: readonly Bar[], periodMs: number, now: number): Bar[] {
  return bars.filter((b) => b.t + periodMs <= now);
}

/** A long limit within EXTREME_PCT of the last hour's high (a short's of its low) buys the top. */
export function extremeError(side: Side, entry: number, lastHour: readonly Bar[]): string | null {
  if (!lastHour.length) return null;
  const hi = Math.max(...lastHour.map((k) => k.h)), lo = Math.min(...lastHour.map((k) => k.l));
  if (side === "long" && entry >= hi * (1 - EXTREME_PCT / 100)) return `long limit ${entry} is within ${EXTREME_PCT}% of the last hour's high ${hi}: place it at a pullback`;
  if (side === "short" && entry <= lo * (1 + EXTREME_PCT / 100)) return `short limit ${entry} is within ${EXTREME_PCT}% of the last hour's low ${lo}: place it at a bounce`;
  return null;
}

/** A limit must rest at least `offsetPct` from the mid (a long below, a short above). */
export function restError(side: Side, entry: number, mid: number, offsetPct: number): string | null {
  const off = ((side === "long" ? mid - entry : entry - mid) / mid) * 100;
  return off >= offsetPct - 1e-9 ? null : `a ${side} limit at ${entry} is ${off <= 0 ? "marketable" : `only ${off.toFixed(3)}% from the mid`} (${mid}): it must rest at least ${offsetPct}% ${side === "long" ? "below" : "above"} it`;
}

const near = (a: number, b: number, tolPct: number) => Math.abs(a - b) <= (b * tolPct) / 100;

/** The real levels of one coin: the thesis's and the recent 4h and daily swings. */
export function levelPool(coin: string, thesis: readonly Level[], closed4h: readonly Bar[], closed1d: readonly Bar[]): Level[] {
  return [
    ...thesis.filter((l) => l.coin === coin),
    ...swingLevels(closed4h, SWING_BARS["4h"]).map((px): Level => ({ coin, px, source: "4h" })),
    ...swingLevels(closed1d, SWING_BARS["1d"]).map((px): Level => ({ coin, px, source: "1d" })),
  ];
}

/** The level an entry sits at (within `tolPct`), thesis first; null when it sits at none. */
export function anchorOf(entry: number, pool: readonly Level[], tolPct: number): Level | null {
  const at = pool.filter((l) => near(entry, l.px, tolPct));
  return at.find((l) => l.source === "thesis") ?? at.sort((a, b) => Math.abs(a.px - entry) - Math.abs(b.px - entry))[0] ?? null;
}

/** The nearest real level on the resting side of the mid (below for a long, above for a short), at least `minOffsetPct`
 * and at most `maxAwayPct` from it. Thesis levels win a tie within the tolerance. */
export function snapLevel(side: Side, mid: number, pool: readonly Level[], o: { minOffsetPct: number; maxAwayPct: number }): Level | null {
  const ok = pool.filter((l) => {
    const off = ((side === "long" ? mid - l.px : l.px - mid) / mid) * 100;
    return off >= o.minOffsetPct - 1e-9 && off <= o.maxAwayPct;
  });
  return ok.sort((a, b) => Math.abs(a.px - mid) - Math.abs(b.px - mid) || (a.source === "thesis" ? -1 : 1))[0] ?? null;
}

/** About 2 x the 1h ATR x sqrt(hours) of price is "within reach this session". */
export const reachAtr = (hours = 2) => 2 * Math.sqrt(hours);

/** The thesis levels within reach, nearest first, as one line; null when none. */
export function levelsInReach(levels: readonly Level[], mids: Record<string, number>, atr: Record<string, number | null | undefined>, max = 8): string | null {
  const reach = reachAtr();
  const rows = levels.flatMap((l) => {
    const [mid, a] = [mids[l.coin], atr[l.coin]];
    if (!mid || !a || Math.abs(l.px - mid) / a > reach) return [];
    const d = Math.abs(l.px - mid) / a;
    return [{ d, text: `${l.coin} ${l.px}${l.label ? ` (${l.label.slice(0, 30)})` : ""} ${d.toFixed(1)} ATR ${l.px > mid ? "above" : "below"}` }];
  });
  const top = rows.sort((x, y) => x.d - y.d).slice(0, max);
  return top.length ? `thesis levels in reach (<= ${reach.toFixed(1)} x 1h ATR): ${top.map((r) => r.text).join("; ")}` : null;
}
