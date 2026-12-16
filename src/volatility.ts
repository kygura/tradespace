// Volatility compression on the 4h chart: TTM Squeeze Pro levels, BBWP and the historical-volatility percentile, read
// together. It says when a quiet range is likely to break, never which way.
//
// What it rests on (study of Dec 16 2026, BTC and ETH 4h bars Feb 2024 to Sep 2026, five days ahead, script and results
// in the project's trading/volatility-squeeze folder):
//   - compressed (all three agree): realized volatility beat the prior five days 80–89% of the time (about 52% on any
//     bar), at about 1.3–1.4×, and price closed outside its 20-bar range 93–95% of the time (76–84% on any bar);
//   - the move that followed was normal-sized (0.85–1.05× the average five-day range) and its side a coin flip (BTC 20 up,
//     24 down to 2×ATR first; ETH 28 up, 24 down);
//   - stretched (BBWP or HV percentile at 95+): volatility then fell (0.63–0.93×), after five days still 1.25–1.4× wider
//     than average.
// So it is a timing read with no side. It annotates ideas, and its gate (volGate, below) holds an idea whose setup bets
// against it: a breakout without a compression or fire, a fade while a break is due. It never changes score, stop or size.

import { hlCandles } from "./sources/hyperliquid.ts";
import type { Fetch } from "./http.ts";
import type { Bar, Idea } from "./types.ts";
import { formatTimeframe } from "./timeframe.ts";

/** The coins the study covered. */
export const VOL_COINS = ["BTC", "ETH"];

/** The timeframe the study tested. The daily chart had too few events in two years to say anything. */
export const VOL_TF_MIN = 240;
const TF_MS = VOL_TF_MIN * 60_000;

export const VOL = {
  /** Bollinger and Keltner length (bars), Bollinger width in standard deviations. */
  length: 20,
  bbMult: 2,
  /** Squeeze Pro Keltner multipliers of the 20-bar average true range: high, mid (the original TTM squeeze), low. */
  kc: { high: 1.0, mid: 1.5, low: 2.0 },
  /** Bars the BBWP and HV percentiles rank against (about 42 days of 4h bars, The_Caretaker's 252). */
  lookback: 252,
  /** Compressed: BBWP at or under this, HV percentile at or under `hvpMax`, and Bollinger inside the mid Keltner. */
  bbwpMax: 10,
  hvpMax: 20,
  /** Stretched: either percentile at or over this. */
  stretched: 95,
  /** A fire counts as following a compression when the compression held within this many bars before it. */
  fireWithin: 6,
  /** A fire stays news for this many bars (one day of 4h bars; the first 2×ATR move came within 4–6 bars). */
  fireFresh: 6,
} as const;

export type SqueezeLevel = "high" | "mid" | "low" | "none";
export type VolState = "compressed" | "fired" | "stretched" | "normal";

export type VolRead = {
  coin: string;
  tf: string;
  /** Open time of the last closed bar read. */
  at: number;
  close: number;
  state: VolState;
  /** Bollinger Band Width Percentile, 0–100. */
  bbwp: number;
  /** Percentile of 20-bar realized volatility, 0–100. */
  hvp: number;
  /** Tightest Keltner channel the Bollinger Bands sit inside (Squeeze Pro). */
  squeeze: SqueezeLevel;
  /** Bars since the squeeze fired out of a compression, when it did within `fireFresh` bars. */
  firedBarsAgo: number | null;
  /** The 20-bar range of closed bars: the edges a break would clear. */
  range: { lo: number; hi: number };
  note: string;
};

const mean = (a: number[]) => a.reduce((s, x) => s + x, 0) / a.length;
const sdPop = (a: number[]) => {
  const m = mean(a);
  return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / a.length);
};
const sdSample = (a: number[]) => {
  const m = mean(a);
  return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / (a.length - 1));
};

/** Share (0–100) of the `lookback` values before index i that sit below series[i]. Null until there are enough. */
function percentileAt(series: Array<number | null>, i: number, lookback: number): number | null {
  const v = series[i];
  if (v == null || i < lookback) return null;
  let n = 0;
  let below = 0;
  for (let j = i - lookback; j < i; j++) {
    const w = series[j];
    if (w == null) return null;
    n++;
    if (w < v) below++;
  }
  return n ? (100 * below) / n : null;
}

type Row = { bbw: number | null; hv: number | null; squeeze: SqueezeLevel | null };

/** Per-bar Bollinger width, realized volatility and Squeeze Pro level. */
export function volRows(bars: Bar[], L = VOL.length): Row[] {
  const out: Row[] = [];
  for (let i = 0; i < bars.length; i++) {
    if (i < L) {
      out.push({ bbw: null, hv: null, squeeze: null });
      continue;
    }
    const closes = bars.slice(i - L + 1, i + 1).map((b) => b.c);
    const sma = mean(closes);
    const sd = sdPop(closes);
    const tr = bars.slice(i - L + 1, i + 1).map((b, k) => {
      const prev = bars[i - L + k]!.c;
      return Math.max(b.h - b.l, Math.abs(b.h - prev), Math.abs(b.l - prev));
    });
    const atr = mean(tr);
    const rets = bars.slice(i - L + 1, i + 1).map((b, k) => Math.log(b.c / bars[i - L + k]!.c));
    const inside = (m: number) => VOL.bbMult * sd < m * atr;
    const squeeze: SqueezeLevel = inside(VOL.kc.high) ? "high" : inside(VOL.kc.mid) ? "mid" : inside(VOL.kc.low) ? "low" : "none";
    out.push({ bbw: (2 * VOL.bbMult * sd) / sma, hv: sdSample(rets), squeeze });
  }
  return out;
}

const atLeastMid = (s: SqueezeLevel | null) => s === "high" || s === "mid";

/** The read on the last bar of closed `bars` (oldest first). Null when there is too little history to rank. */
export function volRead(coin: string, bars: Bar[]): VolRead | null {
  const L = VOL.length;
  if (bars.length < L + VOL.lookback + 1) return null;
  const rows = volRows(bars);
  const bbwSeries = rows.map((r) => r.bbw);
  const hvSeries = rows.map((r) => r.hv);
  const pct = (i: number) => ({ bbwp: percentileAt(bbwSeries, i, VOL.lookback), hvp: percentileAt(hvSeries, i, VOL.lookback) });
  const compressedAt = (i: number) => {
    const p = pct(i);
    return p.bbwp != null && p.hvp != null && p.bbwp <= VOL.bbwpMax && p.hvp <= VOL.hvpMax && atLeastMid(rows[i]!.squeeze);
  };
  const last = bars.length - 1;
  const now = pct(last);
  if (now.bbwp == null || now.hvp == null) return null;

  // The most recent fire (mid squeeze on, then off) within `fireFresh` bars that came out of a compression.
  let firedBarsAgo: number | null = null;
  for (let k = 0; k < VOL.fireFresh && last - k - 1 >= 0; k++) {
    const i = last - k;
    if (atLeastMid(rows[i - 1]!.squeeze) && !atLeastMid(rows[i]!.squeeze)) {
      let wasCompressed = false;
      for (let j = i - 1; j >= Math.max(0, i - VOL.fireWithin); j--) if (compressedAt(j)) wasCompressed = true;
      if (wasCompressed) firedBarsAgo = k;
      break;
    }
  }

  const recent = bars.slice(-L);
  const range = { lo: Math.min(...recent.map((b) => b.l)), hi: Math.max(...recent.map((b) => b.h)) };
  const state: VolState = compressedAt(last)
    ? "compressed"
    : firedBarsAgo != null
      ? "fired"
      : now.bbwp >= VOL.stretched || now.hvp >= VOL.stretched
        ? "stretched"
        : "normal";
  const read: Omit<VolRead, "note"> = {
    coin,
    tf: formatTimeframe(VOL_TF_MIN),
    at: bars[last]!.t,
    close: bars[last]!.c,
    state,
    bbwp: Math.round(now.bbwp),
    hvp: Math.round(now.hvp),
    squeeze: rows[last]!.squeeze ?? "none",
    firedBarsAgo,
    range,
  };
  return { ...read, note: volNote(read) };
}

const px = (x: number) => (x >= 1000 ? x.toLocaleString("en-US", { maximumFractionDigits: 0 }) : String(Number(x.toPrecision(5))));

/** One line for the desk: the state, the numbers behind it and what it does and doesn't say. */
export function volNote(r: Omit<VolRead, "note">): string {
  const nums = `BBWP ${r.bbwp}, HV pct ${r.hvp}, squeeze ${r.squeeze}`;
  const rng = `20-bar range ${px(r.range.lo)}–${px(r.range.hi)}`;
  switch (r.state) {
    case "compressed":
      return `${r.tf} compressed (${nums}): a break of the ${rng} is likely, side open`;
    case "fired":
      return `${r.tf} squeeze fired ${r.firedBarsAgo === 0 ? "on the last bar" : `${r.firedBarsAgo} bar${r.firedBarsAgo === 1 ? "" : "s"} ago`} (${nums}): expansion under way, side open; ${rng}`;
    case "stretched":
      return `${r.tf} stretched (${nums}): volatility tends to cool from here, after more chop`;
    default:
      return `${r.tf} normal (${nums})`;
  }
}

/** Closed 4h bars from Hyperliquid for each coin, read into VolReads. Never throws: a coin without data is left out. */
export async function readVolatility(coins: string[], f: Fetch, now: number, venues: Record<string, string>): Promise<Record<string, VolRead>> {
  const out: Record<string, VolRead> = {};
  const errs: string[] = [];
  // Enough closed bars for the 20-bar bands plus the 252-bar ranking, with a few to spare.
  const hours = ((VOL.length + VOL.lookback + 10) * VOL_TF_MIN) / 60;
  await Promise.all(
    coins.map(async (coin) => {
      try {
        const bars = (await hlCandles(coin, formatTimeframe(VOL_TF_MIN), hours, f, now)).filter((b) => b.t + TF_MS <= now);
        const r = volRead(coin, bars);
        if (r) out[coin] = r;
        else errs.push(`${coin}: too little history`);
      } catch (e) {
        errs.push(`${coin}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }),
  );
  venues.volatility = Object.keys(out).length ? (errs.length ? `partial (${errs[0]})` : "ok") : errs[0] ?? "no coins";
  return out;
}

/** The coin's read on an idea, as a note: it never changes score, side, stop or size (the gate is volGate). */
export function tagVolatility(i: Idea, reads: Record<string, VolRead>): Idea {
  const r = reads[i.coin];
  return r && r.state !== "normal" ? { ...i, volatility: { state: r.state, note: r.note } } : i;
}

/** What each setup bets on, for the gate. A breakout setup bets the range breaks, so it needs a compression or a fresh
 * fire. A fade bets the move reverses, which a break that is due works against, so it is held while one is due. A
 * sweep reclaim bets on a level, not on volatility, and is left alone. */
const BREAKOUT: ReadonlySet<Idea["setup"]> = new Set(["short_squeeze_loading", "long_squeeze_loading"]);
const FADE: ReadonlySet<Idea["setup"]> = new Set(["fade_extension", "flush_reversion", "squeeze_exhaustion"]);
const BREAK_DUE: ReadonlySet<VolState> = new Set(["compressed", "fired"]);

/** The squeeze gate (his pick, Dec 16: match by setup). Deterministic: null means the idea passes; a string says why it
 * is held. A coin without a read (not BTC or ETH, or no 4h data this run) is not gated. */
export function volGate(i: Pick<Idea, "coin" | "setup">, reads: Record<string, VolRead> | undefined): string | null {
  const r = reads?.[i.coin];
  if (!r) return null;
  const due = BREAK_DUE.has(r.state);
  if (BREAKOUT.has(i.setup) && !due) return `volatility gate: ${i.setup.replace(/_/g, " ")} needs a 4h compression or a fresh fire, the read is ${r.state}`;
  if (FADE.has(i.setup) && due) return `volatility gate: no fade while a 4h range break is due (${r.state})`;
  return null;
}
