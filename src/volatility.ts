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
// So this is a timing read with no side. With live venue OI, funding and spot vs perp volume it makes the evidence line
// on BTC and ETH ideas (evidenceLine): numbers for the agent's verdict, read moment to moment. It blocks nothing and
// never changes score, side, stop or size.

import { hlCandles } from "./sources/hyperliquid.ts";
import type { Fetch } from "./http.ts";
import type { Bar, Features, Idea } from "./types.ts";
import { okxCandles1h } from "./sources/okx.ts";
import { okxInst, okxSpotInst } from "./sources/symbols.ts";
import { volumeZ6h } from "./watch/spot-perp.ts";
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
  /** Live OKX quote volume over the last 6 closed hours, robust z against the 7 days before (src/watch/spot-perp.ts):
   * spot, perp and the gap (spot minus perp). Absent when OKX could not be read this run. */
  volume?: { spotZ6h: number | null; perpZ6h: number | null; gap: number | null };
  note: string;
};

const mean = (a: number[]) => a.reduce((s, x) => s + x, 0) / a.length;
const sdPop = (a: number[]) => {
  const m = mean(a);
  return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / a.length);
};
export const sdSample = (a: number[]) => {
  const m = mean(a);
  return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / (a.length - 1));
};

/** Share (0–100) of the `lookback` values before index i that sit below series[i]. Null until there are enough. */
export function percentileAt(series: Array<number | null>, i: number, lookback: number): number | null {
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
        if (r) {
          // Spot vs perp volume from OKX: one spot and one swap candle call; a failure leaves the read without it.
          try {
            const [spot, perp] = await Promise.all([okxCandles1h(okxSpotInst(coin), f), okxCandles1h(okxInst(coin), f)]);
            const sz = volumeZ6h(spot, now).z;
            const pz = volumeZ6h(perp, now).z;
            if (sz != null || pz != null) r.volume = { spotZ6h: sz, perpZ6h: pz, gap: sz != null && pz != null ? Math.round((sz - pz) * 100) / 100 : null };
          } catch {
            /* OKX unread: the evidence line says so */
          }
          out[coin] = r;
        }
        else errs.push(`${coin}: too little history`);
      } catch (e) {
        errs.push(`${coin}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }),
  );
  venues.volatility = Object.keys(out).length ? (errs.length ? `partial (${errs[0]})` : "ok") : errs[0] ?? "no coins";
  return out;
}

/** The coin's read on an idea, as information: it never changes score, side, stop or size. */
export function tagVolatility(i: Idea, reads: Record<string, VolRead>): Idea {
  const r = reads[i.coin];
  return r && r.state !== "normal" ? { ...i, volatility: { state: r.state, note: r.note } } : i;
}

const sgn = (x: number, dp = 1) => `${x >= 0 ? "+" : ""}${x.toFixed(dp)}`;
const usdB = (x: number) => (x >= 1e9 ? `$${(x / 1e9).toFixed(2)}B` : `$${Math.round(x / 1e6)}M`);

/** The evidence line for an idea on a coin with a read: the squeeze state, live OI (its 4h and 24h change and size),
 * funding (Hyperliquid and the spread across venues) and spot vs perp volume. Numbers only, no verdict: the agent
 * weighs them against the chart (a fade is backed by high or building OI and crowded funding, a breakout by spot
 * volume leading with OI flat or lower). */
export function evidenceLine(r: VolRead, f: Pick<Features, "oiChg4h" | "oiChg24h" | "oiUsd" | "oiSource" | "fundingApr" | "fundingSpreadApr">): string {
  const fired = r.state === "fired" && r.firedBarsAgo != null ? ` ${r.firedBarsAgo} bar(s) ago` : "";
  const sq = `${r.tf} ${r.state}${fired} (BBWP ${r.bbwp}, HV pct ${r.hvp}, range ${px(r.range.lo)}–${px(r.range.hi)})`;
  const oiParts = [f.oiChg4h != null ? `4h ${sgn(f.oiChg4h * 100)}%` : null, f.oiChg24h != null ? `24h ${sgn(f.oiChg24h * 100)}%` : null].filter(Boolean);
  const size = f.oiUsd > 0 ? `, ${usdB(f.oiUsd)}` : "";
  const oi = oiParts.length ? `OI ${oiParts.join(", ")}${f.oiSource ? ` (${f.oiSource})` : ""}${size}` : `OI change unread${size}`;
  const fund = `funding ${sgn(f.fundingApr, 0)}% APR on Hyperliquid${f.fundingSpreadApr != null ? `, spread ${f.fundingSpreadApr.toFixed(0)}% across venues` : ""}`;
  const v = r.volume;
  const vol = v ? `volume 6h z spot ${v.spotZ6h ?? "n/a"} vs perp ${v.perpZ6h ?? "n/a"}${v.gap != null ? ` (gap ${sgn(v.gap, 2)})` : ""}` : "spot/perp volume unread";
  return `evidence: squeeze ${sq}; ${oi}; ${fund}; ${vol}`;
}

/** The read and its evidence line on an idea. A note for the verdict: never changes score, side, stop or size. */
export function withEvidence(i: Idea, reads: Record<string, VolRead>, f: Features | undefined): Idea {
  const r = reads[i.coin];
  if (!r) return i;
  const t = tagVolatility(i, reads);
  return f ? { ...t, evidence: evidenceLine(r, f) } : t;
}
