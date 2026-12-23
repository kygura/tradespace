// The Perps Tape read for BTC and ETH, ported from the Perps Tape widget so the agent sees the same numbers the phone
// shows: OKX's own tape plus Binance and Bybit through perps-relay (Frankfurt), Deribit's options board through the
// relay (OKX options when it has none), Deribit DVOL and Coinbase spot. Evidence for the agent's verdict: nothing here
// blocks a trade or changes an idea's score, side, stop or size.
//
//   tape by timeframe   price change against combined OI change (OKX + Binance) over 4h, 1D and 1W, each
//                       against that coin's own usual change over the same length (MOVE_SIGMA). 4h is the low
//                       timeframe, 1D and 1W the high; the line keeps them apart.
//   OI in coins         every OI change, percentile and liquidation level below is computed on OI in coins. In dollars a
//                       price move alone changes OI, which mislabelled 35-46% of BTC and ETH hours
//                       (docs/perps-framework/research.md). Only the combined size is quoted in dollars.
//   setup context       OKX's hourly OI against its own last 30 days, as a percentile: how much leverage is open. No side
//                       and no label: fading a move at high OI lost money on BTC and ETH, 2023-2026 (same file).
//   funding and OI      funding weighted by each venue's OI (OKX, Binance, Bybit) and their OI summed
//   liquidations (est.) each hour's new OI at that hour's typical price, split long/short by that hour's taker buy share
//                       (OKX and Binance), spread over a leverage mix; OI that leaves shrinks every open level; a level
//                       price traded through is gone. Runs beside src/watch/clusters.ts (50/50 split) and the measured
//                       Hyperliquid map; it replaces neither.
//   options             max pain, call and put walls, put/call, 25-delta skew and ATM IV for the largest expiry within
//                       10 days; DVOL and its 24h change
//   Coinbase premium    Coinbase spot against OKX spot, live (spot against spot, so no perp basis in it)
import { getJson, settle, type Fetch } from "../http.ts";
import { deribitDvol } from "../sources/deribit.ts";
import { okxBars1h, okxFunding, okxOiUsd1H, okxOptionExpiries, okxOptionStrikes, okxTakerShare1H, okxTicker, type OkxBar } from "../sources/okx.ts";
import { relayDesk, type RelayReply } from "../sources/relay.ts";
import { robustSigma } from "../stats.ts";
import { okxInst, okxSpotInst } from "../sources/symbols.ts";

type Env = Record<string, string | undefined>;
const H = 3_600_000;

export const TAPE_COINS = ["BTC", "ETH"] as const;

/** Per timeframe: hours back, and the liquidation map's range (± share of price). */
export const TAPE_TF = {
  "4h": { h: 4, r: 0.03 },
  "1D": { h: 24, r: 0.06 },
  "1W": { h: 168, r: 0.15 },
} as const;
export type TapeTf = keyof typeof TAPE_TF;
export const TAPE_TFS = Object.keys(TAPE_TF) as TapeTf[];

/** Leverage mix of new positions (leverage, share), maintenance margin, bins across the range. */
export const LIQ_MODEL = { lev: [[10, 0.3], [25, 0.3], [50, 0.25], [100, 0.15]] as Array<[number, number]>, mmr: 0.005, bins: 24, big: 0.4 };
/** A change counts as a move from this many robust sigmas of the coin's own changes of the same length. */
export const MOVE_SIGMA = 0.5;
/** The 30-day percentile needs a price for at least this share of the OI hours. */
const PCT_COVER = 0.9;
/** Taker buy share is clamped to this band, so one lopsided hour cannot put all its OI on one side. */
const BUY_CLAMP = [0.3, 0.7] as const;

export type TapeVerdict = "Shorts adding" | "Longs unwinding" | "Longs adding" | "Shorts covering" | "Up on flat OI" | "Down on flat OI" | "OI building" | "OI falling" | "Quiet range" | "No history to size the move";

/** What counts as a move over `h` hours for this series: MOVE_SIGMA of its own changes of that length, in percent.
 * Newest first. Null under 48 samples. Pure. */
export function moveSize(newestFirst: number[], h: number): number | null {
  const ch = newestFirst.flatMap((v, i) => { const a = newestFirst[i + h]; return i > 0 && a && a > 0 && v > 0 ? [(v / a - 1) * 100] : []; });
  return ch.length >= 48 ? MOVE_SIGMA * robustSigma(ch, 0.01) : null;
}

/** Price change against OI change (percent), given what counts as a move for each. Pure. */
export function tapeVerdict(chg: number, oiChg: number, k: { p: number | null; o: number | null }): TapeVerdict {
  if (k.p == null || k.o == null) return "No history to size the move";
  const up = chg >= k.p, dn = chg <= -k.p, oiUp = oiChg >= k.o, oiDn = oiChg <= -k.o;
  if (dn && oiUp) return "Shorts adding";
  if (dn && oiDn) return "Longs unwinding";
  if (up && oiUp) return "Longs adding";
  if (up && oiDn) return "Shorts covering";
  if (up) return "Up on flat OI";
  if (dn) return "Down on flat OI";
  if (oiUp) return "OI building";
  if (oiDn) return "OI falling";
  return "Quiet range";
}

/** Share (0–100) of the series below its newest value. Pure. */
export function oiPercentile(series: number[]): number | null {
  if (series.length < 24) return null;
  const last = series.at(-1)!;
  return Math.round((series.filter((v) => v < last).length / series.length) * 100);
}

/** Hourly USD OI (oldest first) in coins. A row stamped `t` is priced at either the open or the close of the bar opening
 * at `t`, whichever leaves the smaller hour-to-hour changes over the last week: Binance stamps the start of the hour,
 * and OKX moved from the start to the end on 2026-12-10. Priced an hour off, the coin series would still carry the
 * price move. Rows with no bar are dropped. Pure. */
export function oiInCoins(rows: Array<{ t: number; usd: number }>, bars: Array<{ t: number; o: number; c: number }>): Array<{ t: number; oi: number }> {
  const byTs = new Map(bars.map((b) => [b.t, b]));
  const at = (k: "o" | "c") => rows.flatMap((r) => {
    const p = byTs.get(r.t)?.[k] ?? 0;
    return p > 0 && r.usd > 0 ? [{ t: r.t, oi: r.usd / p }] : [];
  });
  const rough = (s: Array<{ oi: number }>) => s.slice(-168).reduce((a, p, i, w) => (i ? a + Math.log(p.oi / w[i - 1]!.oi) ** 2 : 0), 0);
  const open = at("o"), close = at("c");
  return rough(open) < rough(close) ? open : close;
}

export type LiqBins = { long: number[]; short: number[]; lo: number; step: number };

/** The estimated liquidation map over ±r of price, newest-first inputs as the widget reads them: `ois[i]` the OI at hour
 * i in coins (0 newest), `buy[i]` that hour's taker buy share, `bar(i)` the hour's 1h bar, `n` hours back. The bins are in dollars, each hour's new
 * coins at that hour's typical price. Pure. */
export function liqMap(px: number, ois: number[], buy: number[], bar: (i: number) => { h: number; l: number; c: number } | null, n: number, r: number): LiqBins {
  const levels: Array<{ p: number; v: number; long: boolean }> = [];
  for (let i = n - 1; i >= 0; i--) {
    const k = bar(i);
    if (!k) continue;
    const d = ois[i]! - ois[i + 1]!, b = buy[i] ?? 0.5;
    for (const x of levels) if ((x.long && k.l <= x.p) || (!x.long && k.h >= x.p)) x.v = 0;
    if (d < 0 && ois[i + 1]! > 0) {
      const f = ois[i]! / ois[i + 1]!;
      for (const x of levels) x.v *= f;
    } else if (d > 0) {
      const c = (k.h + k.l + k.c) / 3;
      for (const [L, s] of LIQ_MODEL.lev) levels.push({ p: c * (1 - 1 / L + LIQ_MODEL.mmr), v: d * c * s * b, long: true }, { p: c * (1 + 1 / L - LIQ_MODEL.mmr), v: d * c * s * (1 - b), long: false });
    }
  }
  const B = LIQ_MODEL.bins, lo = px * (1 - r), step = (2 * px * r) / B;
  const long = Array<number>(B).fill(0), short = Array<number>(B).fill(0);
  for (const x of levels) {
    if (x.v <= 0 || (x.long && x.p >= px) || (!x.long && x.p <= px)) continue;
    const q = Math.floor((x.p - lo) / step);
    if (q >= 0 && q < B) {
      const side = x.long ? long : short;
      side[q] = side[q]! + x.v;
    }
  }
  return { long: long.map(Math.round), short: short.map(Math.round), lo, step };
}

export type LiqCluster = { px: number; distPct: number; usd: number };

/** The nearest bin on each side, from price outwards, holding at least 40% of that side's largest bin. Pure. */
export function nearestClusters(m: LiqBins, px: number): { long: LiqCluster | null; short: LiqCluster | null } {
  const B = m.long.length, mxL = Math.max(0, ...m.long), mxS = Math.max(0, ...m.short);
  const at = (i: number, usd: number): LiqCluster => {
    const p = m.lo + (i + 0.5) * m.step;
    return { px: p, distPct: Math.round((p / px - 1) * 10_000) / 100, usd };
  };
  let long: LiqCluster | null = null, short: LiqCluster | null = null;
  for (let i = B / 2 - 1; i >= 0; i--) if (mxL > 0 && m.long[i]! >= LIQ_MODEL.big * mxL) { long = at(i, m.long[i]!); break; }
  for (let i = B / 2; i < B; i++) if (mxS > 0 && m.short[i]! >= LIQ_MODEL.big * mxS) { short = at(i, m.short[i]!); break; }
  return { long, short };
}

export type VenueRow = { venue: "okx" | "binance" | "bybit"; oiUsd: number; apr: number };

/** Funding weighted by OI across the venues that gave both, and their OI summed. Pure. */
export function venueFunding(rows: VenueRow[]): { apr: number; per8hPct: number; oiUsd: number; venues: string[] } | null {
  const ok = rows.filter((v) => v.oiUsd > 0 && Number.isFinite(v.apr));
  const oi = ok.reduce((a, v) => a + v.oiUsd, 0);
  if (!oi) return null;
  const apr = ok.reduce((a, v) => a + v.apr * v.oiUsd, 0) / oi;
  return { apr: Math.round(apr * 100) / 100, per8hPct: Math.round((apr / (3 * 365)) * 1e4) / 1e4, oiUsd: Math.round(oi), venues: ok.map((v) => v.venue) };
}

export type OptionLevels = { source: "deribit" | "okx"; exp: number; pain: number; callWall: number | null; putWall: number | null; pc: number | null; skew25d: number | null; atmIv: number | null };

/** OKX options for the largest expiry within 10 days: max pain, the call wall above price, the put wall below, put/call
 * by OI. The fallback when the relay has no Deribit read (no skew or IV from this one). Pure over the two reads. */
export function okxOptionLevels(expiries: Array<{ exp: string; call: number; put: number }>, strikesOf: Array<{ k: number; call: number; put: number }> | null, px: number, now: number): { exp: string; levels: OptionLevels | null } | null {
  const when = (e: string) => Date.UTC(+e.slice(0, 4), +e.slice(4, 6) - 1, +e.slice(6, 8), 8);
  const pick = expiries.filter((e) => when(e.exp) > now && when(e.exp) <= now + 240 * H).sort((a, b) => b.call + b.put - (a.call + a.put))[0];
  if (!pick) return null;
  if (!strikesOf?.length) return { exp: pick.exp, levels: null };
  const st = strikesOf;
  const pain = (x: number) => st.reduce((t, o) => t + o.call * Math.max(0, x - o.k) + o.put * Math.max(0, o.k - x), 0);
  const up = st.filter((o) => o.k > px).sort((a, b) => b.call - a.call)[0];
  const dn = st.filter((o) => o.k < px).sort((a, b) => b.put - a.put)[0];
  const sc = st.reduce((t, o) => t + o.call, 0), sp = st.reduce((t, o) => t + o.put, 0);
  const best = st.reduce((b, o) => (pain(o.k) < pain(b.k) ? o : b), st[0]!);
  return { exp: pick.exp, levels: { source: "okx", exp: when(pick.exp), pain: best.k, callWall: up?.k ?? null, putWall: dn?.k ?? null, pc: sc ? Math.round((sp / sc) * 1000) / 1000 : null, skew25d: null, atmIv: null } };
}

export type TapeFrame = { chg: number; oiChg: number; read: TapeVerdict; liq: { long: LiqCluster | null; short: LiqCluster | null } };

export type TapeRead = {
  coin: string;
  at: number;
  price: number;
  /** Venues in the OI series the tape and liquidation map read: okx alone, or okx+binance. */
  oiVenues: string;
  /** The unit of every OI change, percentile and liquidation input here. */
  oiUnit: "coins";
  tf: Record<TapeTf, TapeFrame>;
  /** OKX hourly OI against its last 30 days: how much leverage is open, no side. Null when bars don't cover it. */
  setup: { oiPct30d: number | null };
  funding: ReturnType<typeof venueFunding>;
  options: OptionLevels | null;
  dvol: { now: number; chg24h: number | null } | null;
  /** Coinbase spot over OKX spot, percent. */
  cbPremiumPct: number | null;
  /** What could not be read this time. */
  gaps: string[];
};

const r2 = (x: number) => Math.round(x * 100) / 100;

/** The inputs one read needs, newest last as the clients return them. Pure assembly of the read from them. */
export type TapeInputs = {
  coin: string;
  now: number;
  price: number;
  okxOi: Array<{ t: number; usd: number }>;
  /** 1h swap bars; the 30-day percentile needs them to reach back as far as okxOi. */
  bars: OkxBar[];
  okxTaker: Array<{ t: number; buy: number }>;
  okxFundingApr: number | null;
  relay: RelayReply | null;
  spotLast: number | null;
  coinbase: number | null;
  dvol: { now: number; chg24h: number | null } | null;
  okxOptions: OptionLevels | null;
  gaps: string[];
};

export function buildTape(x: TapeInputs): TapeRead | null {
  const okxCoins = oiInCoins(x.okxOi, x.bars);
  if (okxCoins.length < 25 || x.bars.length < 25) return null;
  // Newest first, as the widget reads: the last 169 hours of OKX OI in coins and the bars by open time.
  const rows = okxCoins.slice(-169).reverse();
  const tss = rows.map((r) => r.t);
  const okx = rows.map((r) => r.oi);
  const byTs = new Map(x.bars.map((b) => [b.t, b]));
  const hours = [...x.bars].reverse();
  // Binance OI by hour (relay, in coins too), carried over a missing hour, summed with OKX when it covers enough of the span.
  const bMap = new Map(oiInCoins((x.relay?.binance?.oi ?? []).map(([t, usd]) => ({ t, usd })), x.bars).map((p) => [p.t, p.oi]));
  const bVals = tss.map((t) => bMap.get(t));
  const haveB = bVals.filter((v) => (v ?? 0) > 0).length >= Math.min(25, tss.length) / 2;
  let carry = bVals.find((v) => (v ?? 0) > 0) ?? 0;
  const ois = okx.map((v, i) => {
    if ((bVals[i] ?? 0) > 0) carry = bVals[i]!;
    return v + (haveB ? carry : 0);
  });
  // Taker buy share by hour: the mean of OKX and Binance where known, clamped; 0.5 where neither is.
  const oT = new Map(x.okxTaker.map((r) => [r.t, r.buy]));
  const bT = new Map((x.relay?.binance?.taker ?? []).map(([t, v]) => [t, v]));
  const buy = tss.map((t) => {
    const v = [oT.get(t), bT.get(t)].filter((y): y is number => y != null && y > 0);
    return Math.min(BUY_CLAMP[1], Math.max(BUY_CLAMP[0], v.length ? v.reduce((a, b) => a + b, 0) / v.length : 0.5));
  });
  // The whole month each source answered with, not only the week read, to say what a move is.
  const allPx = hours.map((b) => b.c), allOi = x.okxOi.map((r) => r.usd).reverse();
  const tf = {} as Record<TapeTf, TapeFrame>;
  for (const name of TAPE_TFS) {
    const k = TAPE_TF[name];
    const n = Math.min(k.h, ois.length - 1, hours.length - 1);
    const ref = hours[n]!.c;
    const chg = (x.price / ref - 1) * 100;
    const oiChg = (ois[0]! / ois[n]! - 1) * 100;
    const m = liqMap(x.price, ois, buy, (i) => byTs.get(tss[i]!) ?? null, n, k.r);
    tf[name] = { chg: r2(chg), oiChg: r2(oiChg), read: tapeVerdict(chg, oiChg, { p: moveSize(allPx, k.h), o: moveSize(allOi, k.h) }), liq: nearestClusters(m, x.price) };
  }
  const pct = okxCoins.length >= PCT_COVER * x.okxOi.length ? oiPercentile(okxCoins.map((r) => r.oi)) : null;
  const venues: VenueRow[] = [];
  if (x.okxFundingApr != null) venues.push({ venue: "okx", oiUsd: x.okxOi.at(-1)!.usd, apr: x.okxFundingApr });
  const bLast = (x.relay?.binance?.oi ?? []).at(-1)?.[1];
  if (haveB && bLast && x.relay?.binance?.fund != null) venues.push({ venue: "binance", oiUsd: bLast, apr: (x.relay.binance.fund / 8) * 24 * 365 * 100 });
  if ((x.relay?.bybit?.oi ?? 0) > 0 && x.relay?.bybit?.fund != null) venues.push({ venue: "bybit", oiUsd: x.relay.bybit.oi!, apr: (x.relay.bybit.fund / 8) * 24 * 365 * 100 });
  const o = x.relay?.options;
  const options: OptionLevels | null = o?.pain ? { source: "deribit", exp: o.exp, pain: o.pain, callWall: o.call, putWall: o.put, pc: o.pc, skew25d: o.skew, atmIv: o.atmIv } : x.okxOptions;
  return {
    coin: x.coin,
    at: x.now,
    price: x.price,
    oiVenues: haveB ? "okx+binance" : "okx",
    oiUnit: "coins",
    tf,
    setup: { oiPct30d: pct },
    funding: venueFunding(venues),
    options,
    dvol: x.dvol,
    cbPremiumPct: x.coinbase && x.spotLast ? Math.round((x.coinbase / x.spotLast - 1) * 10_000) / 100 : null,
    gaps: x.gaps,
  };
}

/** One coin's read: every call settled, a failed optional source becomes a gap. Null when OKX's tape itself failed. */
export async function readTape(coin: string, f: Fetch, now: number, env: Env = {}): Promise<{ read: TapeRead | null; gaps: string[] }> {
  const gaps: string[] = [];
  const inst = okxInst(coin), hour = Math.floor(now / H) * H;
  const [tk, oi, bars, older, oldest, taker, fund, relay, spot, cb, dv, exps] = await Promise.all([
    settle(okxTicker(coin, f)),
    settle(okxOiUsd1H(coin, f)),
    settle(okxBars1h(inst, 300, f)),
    // The other 420 of the 720 hours the 30-day percentile needs (300 bars a call).
    settle(okxBars1h(inst, 300, f, hour - 299 * H)),
    settle(okxBars1h(inst, 130, f, hour - 599 * H)),
    settle(okxTakerShare1H(coin, f)),
    settle(okxFunding(coin, f)),
    settle(relayDesk(coin, f, env)),
    settle(okxBars1h(okxSpotInst(coin), 2, f)),
    settle(getJson<{ price?: string }>(`https://api.exchange.coinbase.com/products/${coin}-USD/ticker`, {}, f)),
    settle(deribitDvol(coin, now, f)),
    settle(okxOptionExpiries(coin, f)),
  ]);
  const gap = (name: string, r: { ok: boolean; error?: string }) => void (!r.ok && gaps.push(`${name}: ${r.error}`));
  gap("okx ticker", tk), gap("okx oi", oi), gap("okx bars", bars), gap("okx bars 13-25d", older), gap("okx bars 25-30d", oldest), gap("okx taker", taker), gap("okx funding", fund);
  gap("perps-relay", relay), gap("okx spot", spot), gap("coinbase", cb), gap("deribit dvol", dv);
  if (!tk.ok || !oi.ok || !bars.ok) return { read: null, gaps };
  // OKX options only when the relay has no Deribit read.
  let okxOptions: OptionLevels | null = null;
  if (!(relay.ok && relay.value.options?.pain) && exps.ok) {
    const pick = okxOptionLevels(exps.value, null, tk.value.last, now);
    if (pick) {
      const st = await settle(okxOptionStrikes(coin, pick.exp, f));
      gap("okx options", st);
      okxOptions = st.ok ? okxOptionLevels(exps.value, st.value, tk.value.last, now)?.levels ?? null : null;
    }
  }
  const cbPx = cb.ok ? Number(cb.value.price) : NaN;
  const read = buildTape({
    coin,
    now,
    price: tk.value.last,
    okxOi: oi.value,
    bars: [...(oldest.ok ? oldest.value : []), ...(older.ok ? older.value : []), ...bars.value],
    okxTaker: taker.ok ? taker.value : [],
    okxFundingApr: fund.ok ? fund.value.apr : null,
    relay: relay.ok ? relay.value : null,
    spotLast: spot.ok ? spot.value.at(-1)?.c ?? null : null,
    coinbase: cbPx > 0 ? cbPx : null,
    dvol: dv.ok ? dv.value : null,
    okxOptions,
    gaps,
  });
  if (!read) gaps.push("okx: too little OI or bar history");
  return { read, gaps };
}

// ---- Text for the agent -----------------------------------------------------------------------------------------

const sgn = (x: number, dp = 1) => `${x >= 0 ? "+" : "−"}${Math.abs(x).toFixed(dp)}`;
const px = (x: number) => (x >= 1000 ? Math.round(x).toLocaleString("en-US") : String(Number(x.toPrecision(5))));
const usd = (x: number) => (x >= 1e9 ? `$${(x / 1e9).toFixed(2)}B` : `$${Math.round(x / 1e6)}M`);
const kpx = (x: number) => (x >= 1000 ? `${Number((x / 1000).toFixed(1))}K` : String(x));
const nth = (n: number) => `${n}${n % 100 >= 11 && n % 100 <= 13 ? "th" : (["th", "st", "nd", "rd"][n % 10] ?? "th")}`;
const day = (t: number) => new Date(t).toUTCString().slice(5, 11);

function frameText(name: TapeTf, f: TapeFrame): string {
  return `${name} ${f.read} (px ${sgn(f.chg)}%, OI ${sgn(f.oiChg)}%)`;
}

function liqText(c: { long: LiqCluster | null; short: LiqCluster | null }): string {
  const one = (x: LiqCluster | null, side: "L" | "S") => (x ? `${side} ${px(x.px)} ${sgn(x.distPct)}% ${usd(x.usd)}` : `${side} none`);
  return `${one(c.long, "L")}, ${one(c.short, "S")}`;
}

/** The read as text, low timeframe apart from high: one line for an evidence note, several for the tool. */
export function tapeLines(t: TapeRead): string[] {
  const lines: string[] = [];
  lines.push(`${t.coin} ${px(t.price)} tape (${t.oiVenues} OI in coins): LTF ${frameText("4h", t.tf["4h"])}; HTF ${frameText("1D", t.tf["1D"])}, ${frameText("1W", t.tf["1W"])}`);
  if (t.setup.oiPct30d != null) lines.push(`leverage: OKX OI in coins at the ${nth(t.setup.oiPct30d)} pct of 30d`);
  if (t.funding) lines.push(`funding OI-weighted ${sgn(t.funding.per8hPct, 4)}%/8h (${sgn(t.funding.apr, 1)}% APR) over ${t.funding.venues.join(", ")}; combined OI ${usd(t.funding.oiUsd)}`);
  lines.push(`liq est. (taker split, ${t.oiVenues}): 4h ${liqText(t.tf["4h"].liq)}; 1D ${liqText(t.tf["1D"].liq)}; 1W ${liqText(t.tf["1W"].liq)}`);
  const o = t.options;
  if (o) {
    const parts = [`pain ${px(o.pain)}`];
    if (o.putWall && o.callWall) parts.push(`walls ${kpx(o.putWall)}/${kpx(o.callWall)}`);
    if (o.pc != null) parts.push(`P/C ${o.pc.toFixed(2)}`);
    if (o.skew25d != null) parts.push(`25d skew ${sgn(o.skew25d)}`);
    if (o.atmIv != null) parts.push(`ATM IV ${o.atmIv.toFixed(1)}`);
    lines.push(`options ${day(o.exp)} (${o.source}): ${parts.join(", ")}${t.dvol ? `; DVOL ${t.dvol.now.toFixed(1)}${t.dvol.chg24h != null ? ` (${sgn(t.dvol.chg24h)} 24h)` : ""}` : ""}`);
  } else if (t.dvol) lines.push(`DVOL ${t.dvol.now.toFixed(1)}${t.dvol.chg24h != null ? ` (${sgn(t.dvol.chg24h)} 24h)` : ""}`);
  if (t.cbPremiumPct != null) lines.push(`Coinbase premium ${sgn(t.cbPremiumPct, 2)}% vs OKX spot`);
  return lines;
}

/** The full read on one line. */
export const tapeLine = (t: TapeRead): string => `tape: ${tapeLines(t).join(" | ")}`;

/** A short form for an idea's evidence note (stored with every published run, so kept to the numbers a verdict leans
 * on); the full read is in tapeLines and the tape_read tool. */
export function tapeBrief(t: TapeRead): string {
  const fr = (name: TapeTf) => `${name} ${t.tf[name].read} (${sgn(t.tf[name].chg)}%/OI ${sgn(t.tf[name].oiChg)}%)`;
  const parts = [`LTF ${fr("4h")}; HTF ${fr("1D")}, ${fr("1W")}`];
  if (t.setup.oiPct30d != null) parts.push(`OI ${nth(t.setup.oiPct30d)} pct 30d`);
  if (t.funding) parts.push(`funding ${sgn(t.funding.apr, 1)}% APR OI-weighted (${t.funding.venues.length} venues)`);
  const d = t.tf["1D"].liq;
  if (d.long || d.short) parts.push(`liq est. 1D ${d.long ? `L ${px(d.long.px)}` : "L none"} / ${d.short ? `S ${px(d.short.px)}` : "S none"}`);
  const o = t.options;
  if (o) parts.push(`pain ${px(o.pain)}${o.skew25d != null ? `, 25d skew ${sgn(o.skew25d)}` : ""}${o.atmIv != null ? `, ATM IV ${o.atmIv.toFixed(0)}` : ""}`);
  if (t.dvol) parts.push(`DVOL ${t.dvol.now.toFixed(1)}${t.dvol.chg24h != null ? ` (${sgn(t.dvol.chg24h)})` : ""}`);
  if (t.cbPremiumPct != null) parts.push(`CB prem ${sgn(t.cbPremiumPct, 2)}%`);
  return `tape: ${parts.join("; ")}`;
}
