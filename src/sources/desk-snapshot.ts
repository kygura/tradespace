// The hourly brief's free-API numbers in one keyless call: GET /api/public/desk-snapshot. Everything here comes from public
// endpoints that need no key, so the brief routine reads it with one fetch instead of opening pages in a browser. What no
// free API offers (liquidation heatmap clusters, all-venue liquidations and spot-vs-futures aggregates, Hyperdash cohorts)
// stays with the routine and is listed in `byHand`.
//
// Per coin (default BTC, ETH, SOL, HYPE, ZEC), each field with its source and time:
//   price, chg24h, funding, OI        Hyperliquid's metaAndAssetCtxs (the same read as /api/public/tape)
//   funding beyond Hyperliquid        OKX's swap; Binance and Bybit through perps-relay (BTC and ETH only)
//   OI 24h change                     OKX Rubik (all OKX contracts, hourly ~30d); Binance hourly OI through perps-relay
//   24h liquidations by side          OKX's public liquidation feed for the USDT swap (OKX only, and its window may be
//                                     shorter than 24h on busy coins: windowMin says how far it reaches)
//   spot and perp volume              OKX 1h candles (spot and swap, last 24h and the 7-day daily average), Coinbase spot
//                                     24h stats, Hyperliquid 24h notional
//   taker net flow                    OKX Rubik: spot taker volume (coins, converted at the hour's or day's OKX spot close)
//                                     and swap taker volume in USD; 24h from hourly rows, 7d from the last 7 daily rows
//                                     (OKX daily rows start at 16:00 UTC, today's partial row included). Taker flow is who
//                                     crossed the spread, not money in or out.
//   volatility                        Hyperliquid 1d candles (ATR 14 as % of price, realized 7d/14d/30d) and Deribit DVOL (BTC and
//                                     ETH), each ranked against the coin's own past year (src/volatility-day.ts)
// Plus: equity structure levels (3-month and prior-day high/low from Hyperliquid daily candles on its HIP-3 markets),
// Fear & Greed (alternative.me), the last US spot ETF day (Farside, BTC and ETH) and the news briefing.
//
// OKX Rubik allows 5 calls per 2 seconds per IP on its ccy endpoints, so those calls are spaced (RUBIK_GAP_MS). One
// field failing leaves the rest standing; its note says why. Cached in process for CACHE_MS and at the edge.
import { getJson, postJson, settle, type Fetch } from "../http.ts";
import { etfFlows, type EtfFlow } from "../flow-calendar.ts";
import { getBriefing, type Briefing } from "../news/briefing.ts";
import { getTape, kept, type TapeRow } from "./hl-tape.ts";
import { hlUrl } from "./hyperliquid.ts";
import { okxBars1h, okxFunding, okxLiquidations, okxOiUsd1H, type OkxBar } from "./okx.ts";
import { relayDesk, RELAY_COINS, type RelayReply } from "./relay.ts";
import { okxInst, okxSpotInst } from "./symbols.ts";
import { dayVolLine, readDayVol, type DayVol, type Ranked, type VolTrend } from "../volatility-day.ts";
import { VOL_COINS } from "../volatility.ts";

type Env = Record<string, string | undefined>;
const H = 3_600_000;

export const SNAPSHOT_COINS = ["BTC", "ETH", "SOL", "HYPE", "ZEC"];
export const SNAPSHOT_EQUITIES = ["SP500", "XYZ100", "NVDA", "ANT"];
/** At most this many coins a call: each costs about ten upstream reads. */
export const SNAPSHOT_MAX_COINS = 8;
export const CACHE_MS = 60_000;
export const RUBIK_GAP_MS = 420;

/** What the brief still reads by hand: no free, keyless API serves it. */
export const BY_HAND = [
  "Liquidation heatmap clusters, BTC and ETH, 24h and 30D (coinperps heatmap pages)",
  "All-venue 24h liquidations by side (coinperps/CoinGlass); liq24h here is OKX's USDT swap only",
  "All-exchange spot vs futures volume and net taker flow (CoinGlass BTC spot page); flow here is OKX (and Coinbase spot volume)",
  "Hyperdash cohort bias (hyperdash.com/asset/<SYM>), daily run",
];

/** One value with where and when it came from. `v` null means not read; `note` says why. */
export type Val<T> = { v: T | null; src: string; at: string | null; note?: string };
export type Pair = { h24: number | null; d7: number | null };

export type SnapshotAsset = {
  sym: string;
  price: Val<number>;
  chg24h: Val<number>;
  /** Percent per 8h on every venue (each venue's own interval scaled to 8h). */
  funding8h: { hl: Val<number>; okx: Val<number>; binance: Val<number>; bybit: Val<number> };
  oi: { hlUsdM: Val<number>; okxUsdM: Val<number>; okxChg24hPct: Val<number>; binanceUsdM: Val<number>; binanceChg24hPct: Val<number>; bybitUsdM: Val<number> };
  liq24h: Val<{ longUsdM: number; shortUsdM: number; longPct: number | null; count: number; windowMin: number }>;
  volume: {
    spotUsdM: Val<Pair & { d7AvgDaily: number | null }>;
    perpUsdM: Val<Pair & { d7AvgDaily: number | null }>;
    hlPerpUsdM24h: Val<number>;
    coinbaseSpotUsdM24h: Val<number>;
  };
  /** Taker buy minus taker sell, $M. */
  takerNetUsdM: { spot: Val<Pair>; perp: Val<Pair>; binancePerpBuyShare24h: Val<number> };
  /** The shared daily volatility read (src/volatility-day.ts). `rank`: 0–100 against the coin's own past `days` (up to 1y).
   * `line` says it in one line, when there is a read. */
  volatility: { range1d: Val<Ranked & { trend: VolTrend | null }>; realized: Val<DayVol["realized"]>; dvol: Val<Ranked & { trend: VolTrend | null }>; line?: string };
};

export type SnapshotEquity = { sym: string; market: string | null; price: number | null; chg24h: number | null; hi3m: number | null; lo3m: number | null; prevHi: number | null; prevLo: number | null; src: string; at: string | null; note?: string };

export type DeskSnapshot = {
  v: 1;
  at: string;
  tookMs: number;
  coins: string[];
  assets: SnapshotAsset[];
  equities: SnapshotEquity[];
  fearGreed: Val<{ value: number; label: string }>;
  etf: Val<EtfFlow[]>;
  briefing: Briefing | { error: string } | null;
  byHand: string[];
  gaps: string[];
};

/** `briefing` false leaves the news briefing out (the brief's CHECK already read it). */
export type SnapshotDeps = { env?: Env; fetch?: Fetch; now?: number; hours?: number; rubikGapMs?: number; briefing?: boolean };

const iso = (t: number | null | undefined) => (t != null && Number.isFinite(t) && t > 0 ? new Date(t).toISOString() : null);
const r2 = (x: number | null | undefined) => (x != null && Number.isFinite(x) ? Math.round(x * 100) / 100 : null);
const r4 = (x: number | null | undefined) => (x != null && Number.isFinite(x) ? Math.round(x * 1e4) / 1e4 : null);
const m = (usd: number | null | undefined) => r2(usd == null ? null : usd / 1e6);
const pct = (now: number | null | undefined, then: number | null | undefined) => (now != null && then != null && then > 0 ? r2(((now - then) / then) * 100) : null);
const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const nil = <T>(src: string, note: string): Val<T> => ({ v: null, src, at: null, note });
const val = <T>(v: T | null, src: string, at: number | null | undefined, note?: string): Val<T> => (v == null ? nil<T>(src, note ?? "no value") : { v, src, at: iso(at) });

/** Space calls to OKX Rubik's per-IP endpoints (5 per 2s); everything else goes straight through. */
export function rubikPaced(f: Fetch, gapMs = RUBIK_GAP_MS): Fetch {
  let chain: Promise<void> = Promise.resolve();
  const paced = /\/api\/v5\/rubik\/stat\/(taker-volume\?|contracts\/)/;
  return (async (input: Parameters<Fetch>[0], init?: Parameters<Fetch>[1]) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url;
    if (!paced.test(url) || gapMs <= 0) return f(input, init);
    const slot = chain.then(() => new Promise<void>((res) => setTimeout(res, gapMs)));
    const mine = chain;
    chain = slot;
    await mine;
    return f(input, init);
  }) as Fetch;
}

/** Value of the last point at or before `t` (points oldest first). */
export function atOrBefore(pts: Array<{ t: number; usd: number }>, t: number): number | null {
  let out: number | null = null;
  for (const p of pts) {
    if (p.t <= t) out = p.usd;
    else break;
  }
  return out;
}

/** Sum of quote volume over the last 24 bars, and over the last 168 as a daily average. Null when the bars run short. */
export function volumePair(bars: OkxBar[]): Pair & { d7AvgDaily: number | null } {
  const h24 = bars.length >= 24 ? bars.slice(-24).reduce((a, b) => a + b.usd, 0) : null;
  const d7 = bars.length >= 168 ? bars.slice(-168).reduce((a, b) => a + b.usd, 0) : null;
  return { h24: m(h24), d7: m(d7), d7AvgDaily: m(d7 == null ? null : d7 / 7) };
}

/** The close of the last bar opened at or before `t`; the first bar's close before that. */
export function closeAt(bars: OkxBar[], t: number): number | null {
  if (!bars.length) return null;
  let out = bars[0]!.c;
  for (const b of bars) {
    if (b.t <= t) out = b.c;
    else break;
  }
  return out;
}

type TakerRow = { t: number; sell: number; buy: number };
const takerRows = (rows: string[][]): TakerRow[] =>
  (Array.isArray(rows) ? rows : [])
    .map((r) => ({ t: Number(r[0]), sell: Number(r[1]), buy: Number(r[2]) }))
    .filter((r) => r.t > 0 && Number.isFinite(r.sell) && Number.isFinite(r.buy))
    .sort((a, b) => a.t - b.t);

/** Net taker flow in USD: the last 24 hourly rows and the last 7 daily rows. Spot rows are in coins: `px` prices them
 * (hourly rows at that hour's close, daily rows at the close at the end of that day or the latest one). */
export function takerNet(hourly: TakerRow[], daily: TakerRow[], px?: (t: number) => number | null): Pair {
  const net = (r: TakerRow, end: number) => {
    const p = px ? px(end) : 1;
    return p == null ? NaN : (r.buy - r.sell) * p;
  };
  const sum = (rows: TakerRow[], span: number) => rows.reduce((a, r) => a + net(r, r.t + span - 1), 0);
  const h = hourly.slice(-24);
  const d = daily.slice(-7);
  return { h24: h.length >= 24 ? m(sum(h, H)) : null, d7: d.length >= 7 ? m(sum(d, 24 * H)) : null };
}

/** Taker buy plus sell over the last 24 hourly rows, in USD (`px` as in takerNet). Null when the rows run short. */
export function takerGross24h(hourly: TakerRow[], px?: (t: number) => number | null): number | null {
  const h = hourly.slice(-24);
  if (h.length < 24) return null;
  return h.reduce((a, r) => a + (r.buy + r.sell) * (px ? (px(r.t + H - 1) ?? NaN) : 1), 0);
}

/** The taker rows must add up to about the market's own 24h volume (within 3x either way); otherwise their unit is not
 * what we think and the flow is withheld rather than guessed. */
export function unitOk(takerUsd: number | null, volUsdM: number | null): boolean {
  if (takerUsd == null || volUsdM == null || volUsdM <= 0) return true;
  const ratio = takerUsd / 1e6 / volUsdM;
  return ratio > 1 / 3 && ratio < 3;
}

const OKX = "https://www.okx.com";
type Wrap<T> = { code: string; msg: string; data: T };
async function okxGet<T>(path: string, f: Fetch): Promise<T> {
  const r = await getJson<Wrap<T>>(`${OKX}${path}`, {}, f);
  if (r.code !== "0") throw new Error(`okx ${r.code} ${r.msg}`);
  return r.data;
}

/** Everything OKX gives for one coin. Each read settles alone. */
async function okxRead(coin: string, mark: number | null, f: Fetch, now: number) {
  const [funding, oi, spotBars, swapBars, spotH, spotD, perpH, perpD, liq] = await Promise.all([
    settle(okxFunding(coin, f)),
    settle(okxOiUsd1H(coin, f)),
    settle(okxBars1h(okxSpotInst(coin), 170, f)),
    settle(okxBars1h(okxInst(coin), 170, f)),
    settle(okxGet<string[][]>(`/api/v5/rubik/stat/taker-volume?ccy=${coin}&instType=SPOT&period=1H`, f)),
    settle(okxGet<string[][]>(`/api/v5/rubik/stat/taker-volume?ccy=${coin}&instType=SPOT&period=1D`, f)),
    settle(okxGet<string[][]>(`/api/v5/rubik/stat/taker-volume-contract?instId=${okxInst(coin)}&period=1H&unit=2&limit=24`, f)),
    settle(okxGet<string[][]>(`/api/v5/rubik/stat/taker-volume-contract?instId=${okxInst(coin)}&period=1D&unit=2&limit=7`, f)),
    mark != null ? settle(okxLiquidations(coin, mark, f, now, { maxPages: 12 })) : Promise.resolve({ ok: false as const, error: "no mark price" }),
  ]);
  return { funding, oi, spotBars, swapBars, spotH, spotD, perpH, perpD, liq };
}

type CoinbaseStats = { volume?: string; last?: string };
async function coinbaseSpot(coin: string, f: Fetch): Promise<{ usd: number | null; listed: boolean }> {
  let r: Response;
  try {
    r = await f(`https://api.exchange.coinbase.com/products/${coin}-USD/stats`, { headers: { accept: "application/json", "user-agent": "tradespace" }, signal: AbortSignal.timeout(10_000) });
  } catch (e) {
    throw new Error(`coinbase: ${msg(e)}`);
  }
  if (r.status === 404 || r.status === 400) return { usd: null, listed: false };
  if (!r.ok) throw new Error(`coinbase ${r.status}`);
  const b = (await r.json()) as CoinbaseStats;
  const v = Number(b.volume), last = Number(b.last);
  return { usd: Number.isFinite(v) && last > 0 ? v * last : null, listed: true };
}

async function fearGreed(f: Fetch): Promise<Val<{ value: number; label: string }>> {
  const src = "alternative.me Fear & Greed";
  try {
    const b = await getJson<{ data?: Array<{ value: string; value_classification: string; timestamp: string }> }>("https://api.alternative.me/fng/?limit=1", {}, f);
    const d = b.data?.[0];
    const value = Number(d?.value);
    if (!d || !Number.isFinite(value)) return nil(src, "empty reply");
    return { v: { value, label: d.value_classification }, src, at: iso(Number(d.timestamp) * 1000) };
  } catch (e) {
    return nil(src, msg(e));
  }
}

/** 3-month and prior-day high/low from Hyperliquid daily candles (UTC days). The last candle is today's, still open. */
export function structureLevels(days: Array<{ t: number; h: number; l: number }>): Pick<SnapshotEquity, "hi3m" | "lo3m" | "prevHi" | "prevLo"> {
  if (days.length < 2) return { hi3m: null, lo3m: null, prevHi: null, prevLo: null };
  const prev = days[days.length - 2]!;
  return { hi3m: Math.max(...days.map((d) => d.h)), lo3m: Math.min(...days.map((d) => d.l)), prevHi: prev.h, prevLo: prev.l };
}

async function equity(row: TapeRow | undefined, sym: string, f: Fetch, now: number, at: string): Promise<SnapshotEquity> {
  const src = "Hyperliquid daily candles (HIP-3)";
  const base = { sym, market: row?.market ?? null, price: row?.price ?? null, chg24h: row?.chg24h ?? null, src, at };
  if (!row) return { ...base, hi3m: null, lo3m: null, prevHi: null, prevLo: null, note: "market not found on Hyperliquid" };
  try {
    const raw = await postJson<Array<{ t: number; h: string; l: string }>>(hlUrl(), { type: "candleSnapshot", req: { coin: row.market, interval: "1d", startTime: now - 92 * 24 * H, endTime: now } }, f);
    const days = (Array.isArray(raw) ? raw : []).map((d) => ({ t: d.t, h: Number(d.h), l: Number(d.l) })).filter((d) => d.h > 0 && d.l > 0).sort((a, b) => a.t - b.t);
    return { ...base, ...structureLevels(days), ...(days.length < 2 ? { note: "too few daily candles" } : {}) };
  } catch (e) {
    return { ...base, hi3m: null, lo3m: null, prevHi: null, prevLo: null, note: msg(e) };
  }
}

/** The shared daily read as snapshot fields. */
function volatilityOf(sym: string, r: DayVol | undefined, why: string | undefined): SnapshotAsset["volatility"] {
  const src = "Hyperliquid 1d candles", iv = "Deribit DVOL";
  const none = VOL_COINS.includes(sym) ? (why ?? "no value") : "Deribit has DVOL for BTC and ETH only";
  if (!r) return { range1d: nil(src, why ?? "not read"), realized: nil(src, why ?? "not read"), dvol: nil(iv, none) };
  const { abs: _, ...range } = r.range;
  return { range1d: val(range, src, r.at), realized: val(r.realized, src, r.at), dvol: r.dvol ? val({ pct: r.dvol.pct, rank: r.dvol.rank, days: r.dvol.days, trend: r.dvol.trend }, iv, r.dvol.at) : nil(iv, none), line: dayVolLine(r) };
}

function assetFrom(sym: string, row: TapeRow | undefined, tapeAt: number, tapeNote: string | null, o: Awaited<ReturnType<typeof okxRead>>, relay: { ok: true; value: RelayReply } | { ok: false; error: string } | null, cb: { ok: true; value: { usd: number | null; listed: boolean } } | { ok: false; error: string }, now: number, gaps: string[], vol: DayVol | undefined, volGap: string | undefined): SnapshotAsset {
  const HL = "Hyperliquid";
  const hlMiss = tapeNote ?? `${sym} not on Hyperliquid`;
  const gap = (field: string, note: string | undefined) => (note ? gaps.push(`${sym} ${field}: ${note}`) : undefined);
  const fail = <T>(r: { ok: boolean; error?: string }, src: string, field: string): Val<T> => {
    const note = (r as { error?: string }).error ?? "failed";
    gap(field, note);
    return nil<T>(src, note);
  };

  // Funding, % per 8h.
  const okxF: Val<number> = o.funding.ok ? val(r4((o.funding.value.rate / o.funding.value.intervalH) * 8 * 100), "OKX swap", now) : fail(o.funding, "OKX swap", "funding.okx");
  const relaySrc = "Binance via perps-relay (Frankfurt)";
  const bybitSrc = "Bybit via perps-relay (Frankfurt)";
  const relayAt = relay?.ok ? relay.value.at || now : null;
  const relayNote = !RELAY_COINS.has(sym) ? "perps-relay serves BTC and ETH only" : relay && !relay.ok ? relay.error : undefined;
  if (RELAY_COINS.has(sym) && relayNote) gap("relay", relayNote);
  const rel = relay?.ok ? relay.value : null;
  const binF = rel?.binance?.fund != null ? val(r4(rel.binance.fund * 100), relaySrc, relayAt) : nil<number>(relaySrc, relayNote ?? "no Binance funding in reply");
  const bybF = rel?.bybit?.fund != null ? val(r4(rel.bybit.fund * 100), bybitSrc, relayAt) : nil<number>(bybitSrc, relayNote ?? "no Bybit funding in reply");

  // OI.
  let okxOiNow: Val<number>, okxOiChg: Val<number>;
  if (o.oi.ok && o.oi.value.length) {
    const pts = o.oi.value;
    const last = pts[pts.length - 1]!;
    const then = atOrBefore(pts, last.t - 24 * H);
    okxOiNow = val(m(last.usd), "OKX Rubik (all OKX contracts)", last.t);
    okxOiChg = val(pct(last.usd, then), "OKX Rubik (all OKX contracts)", last.t, "under 24h of history");
  } else {
    okxOiNow = o.oi.ok ? nil("OKX Rubik (all OKX contracts)", "empty") : fail(o.oi, "OKX Rubik (all OKX contracts)", "oi.okx");
    okxOiChg = nil("OKX Rubik (all OKX contracts)", okxOiNow.note ?? "empty");
  }
  const binOi = rel?.binance?.oi ?? [];
  const binLast = binOi.length ? binOi[binOi.length - 1]! : null;
  const binThen = binLast ? atOrBefore(binOi.map(([t, usd]) => ({ t, usd })), binLast[0] - 24 * H) : null;
  const binOiNow = binLast ? val(m(binLast[1]), relaySrc, binLast[0]) : nil<number>(relaySrc, relayNote ?? "no Binance OI in reply");
  const binOiChg = binLast ? val(pct(binLast[1], binThen), relaySrc, binLast[0], "under 24h of history") : nil<number>(relaySrc, binOiNow.note ?? "no Binance OI");
  const bybOi = rel?.bybit?.oi != null ? val(m(rel.bybit.oi), bybitSrc, relayAt) : nil<number>(bybitSrc, relayNote ?? "no Bybit OI in reply");

  // Liquidations (OKX only).
  const liqSrc = "OKX liquidation feed (USDT swap only)";
  let liq: SnapshotAsset["liq24h"];
  if (o.liq.ok) {
    const l = o.liq.value;
    const tot = l.longUsd + l.shortUsd;
    liq = { v: { longUsdM: m(l.longUsd) ?? 0, shortUsdM: m(l.shortUsd) ?? 0, longPct: tot > 0 ? r2((l.longUsd / tot) * 100) : null, count: l.count, windowMin: l.windowMin }, src: liqSrc, at: iso(now) };
  } else liq = fail(o.liq, liqSrc, "liq24h");

  // Volume.
  const spotV = o.spotBars.ok ? val(volumePair(o.spotBars.value), "OKX spot 1h candles", o.spotBars.value.at(-1)?.t) : fail<Pair & { d7AvgDaily: number | null }>(o.spotBars, "OKX spot 1h candles", "volume.spot");
  const perpV = o.swapBars.ok ? val(volumePair(o.swapBars.value), "OKX swap 1h candles", o.swapBars.value.at(-1)?.t) : fail<Pair & { d7AvgDaily: number | null }>(o.swapBars, "OKX swap 1h candles", "volume.perp");
  const cbSrc = "Coinbase spot 24h stats";
  const cbV: Val<number> = cb.ok ? (cb.value.listed ? val(m(cb.value.usd), cbSrc, now) : nil(cbSrc, `${sym}-USD not listed`)) : fail(cb, cbSrc, "volume.coinbase");

  // Taker flow.
  const spotBars = o.spotBars.ok ? o.spotBars.value : null;
  const spotPx = spotBars ? (t: number) => closeAt(spotBars, t) : undefined;
  const spotSrc = "OKX Rubik spot taker volume (coins x OKX spot close)";
  let spotT: Val<Pair>;
  if (o.spotH.ok && o.spotD.ok && spotPx) {
    const hourly = takerRows(o.spotH.value);
    spotT = unitOk(takerGross24h(hourly, spotPx), spotV.v?.h24 ?? null)
      ? val(takerNet(hourly, takerRows(o.spotD.value), spotPx), spotSrc, hourly.at(-1)?.t)
      : fail({ ok: false, error: "taker rows do not match OKX spot volume (unit check)" }, spotSrc, "taker.spot");
  } else spotT = fail(!o.spotH.ok ? o.spotH : !o.spotD.ok ? o.spotD : { ok: false, error: "no spot price to convert" }, spotSrc, "taker.spot");
  const perpSrc = "OKX Rubik swap taker volume (USD)";
  let perpT: Val<Pair>;
  if (o.perpH.ok && o.perpD.ok) {
    const hourly = takerRows(o.perpH.value);
    perpT = unitOk(takerGross24h(hourly), perpV.v?.h24 ?? null)
      ? val(takerNet(hourly, takerRows(o.perpD.value)), perpSrc, hourly.at(-1)?.t)
      : fail({ ok: false, error: "taker rows do not match OKX swap volume (unit check)" }, perpSrc, "taker.perp");
  } else perpT = fail(!o.perpH.ok ? o.perpH : o.perpD, perpSrc, "taker.perp");
  const share = (rel?.binance?.taker ?? []).slice(-24);
  const binShare = share.length ? val(r4(share.reduce((a, [, s]) => a + s, 0) / share.length), relaySrc, share[share.length - 1]![0]) : nil<number>(relaySrc, relayNote ?? "no Binance taker in reply");

  return {
    sym,
    price: row ? val(row.price, HL, tapeAt) : nil(HL, hlMiss),
    chg24h: row ? val(row.chg24h, HL, tapeAt) : nil(HL, hlMiss),
    funding8h: { hl: row ? val(row.funding8h, HL, tapeAt) : nil(HL, hlMiss), okx: okxF, binance: binF, bybit: bybF },
    oi: { hlUsdM: row ? val(row.oiUsdM, HL, tapeAt) : nil(HL, hlMiss), okxUsdM: okxOiNow, okxChg24hPct: okxOiChg, binanceUsdM: binOiNow, binanceChg24hPct: binOiChg, bybitUsdM: bybOi },
    liq24h: liq,
    volume: { spotUsdM: spotV, perpUsdM: perpV, hlPerpUsdM24h: row ? val(row.volUsdM, HL, tapeAt) : nil(HL, hlMiss), coinbaseSpotUsdM24h: cbV },
    takerNetUsdM: { spot: spotT, perp: perpT, binancePerpBuyShare24h: binShare },
    volatility: volatilityOf(sym, vol, volGap),
  };
}

export async function getDeskSnapshot(coins: string[], d: SnapshotDeps = {}): Promise<DeskSnapshot> {
  const t0 = Date.now();
  const now = d.now ?? Date.now();
  const env = d.env ?? {};
  const raw = d.fetch ?? fetch;
  const f = rubikPaced(raw, d.rubikGapMs ?? RUBIK_GAP_MS);
  const want = (coins.length ? coins : SNAPSHOT_COINS).slice(0, SNAPSHOT_MAX_COINS);
  const gaps: string[] = [];

  const tapeP = settle(getTape([...want, ...SNAPSHOT_EQUITIES], raw, now));
  const sideP = Promise.all([fearGreed(raw), settle(etfFlows(raw)), d.briefing === false ? Promise.resolve(null) : settle(getBriefing({ env, fetch: raw, now, hours: d.hours }))]);
  const relayP = Promise.all(want.map((c) => (RELAY_COINS.has(c) ? settle(relayDesk(c, raw, env)) : Promise.resolve(null))));
  const volP = readDayVol(want, raw, now, env);
  const cbP = Promise.all(want.map((c) => settle(coinbaseSpot(c, raw))));

  const tape = await tapeP;
  if (!tape.ok) gaps.push(`Hyperliquid tape: ${tape.error}`);
  const rows = new Map((tape.ok ? tape.value.rows : []).map((r) => [r.sym, r]));
  const tapeAt = tape.ok ? Date.parse(tape.value.at) : now;
  const tapeNote = tape.ok ? null : tape.error;

  const [okx, relays, cbs, eqs, [fg, etf, briefing], vols] = await Promise.all([
    Promise.all(want.map((c) => okxRead(c, rows.get(c)?.price ?? null, f, now))),
    relayP,
    cbP,
    Promise.all(SNAPSHOT_EQUITIES.map((s) => equity(rows.get(s), s, raw, now, iso(tapeAt)!))),
    sideP,
    volP,
  ]);

  const assets = want.map((c, i) => assetFrom(c, rows.get(c), tapeAt, tapeNote, okx[i]!, relays[i] ?? null, cbs[i]!, now, gaps, vols.reads[c], vols.gaps[c]));
  for (const [c, why] of Object.entries(vols.gaps)) gaps.push(`${c} volatility: ${why}`);
  for (const e of eqs) if (e.note) gaps.push(`${e.sym} levels: ${e.note}`);
  if (fg.note) gaps.push(`fear & greed: ${fg.note}`);
  const etfSrc = "Farside (US spot ETF daily net flow, $M)";
  const etfVal: Val<EtfFlow[]> = etf.ok && etf.value.length ? { v: etf.value, src: etfSrc, at: iso(now) } : nil(etfSrc, etf.ok ? "Farside did not answer or had no rows" : etf.error);
  if (etfVal.note) gaps.push(`etf: ${etfVal.note}`);
  if (briefing && !briefing.ok) gaps.push(`briefing: ${briefing.error}`);

  return {
    v: 1,
    at: new Date(now).toISOString(),
    tookMs: Date.now() - t0,
    coins: want,
    assets,
    equities: eqs,
    fearGreed: fg,
    etf: etfVal,
    briefing: briefing == null ? null : briefing.ok ? briefing.value : { error: briefing.error },
    byHand: BY_HAND,
    gaps,
  };
}

/** At most this many coin lists are kept; the oldest goes first. */
export const SNAPSHOT_KEPT = 20;
const snaps = new Map<string, ReturnType<typeof kept<DeskSnapshot>>>();

/** One snapshot per coin list, kept CACHE_MS and shared by callers at the same moment. The briefing is put on after: its
 * window costs no read (src/news/briefing.ts), so it is no part of the key. */
export async function cachedDeskSnapshot(coins: string[], d: SnapshotDeps = {}): Promise<DeskSnapshot> {
  if (d.fetch) return getDeskSnapshot(coins, d);
  const now = d.now ?? Date.now();
  const key = (coins.length ? coins : SNAPSHOT_COINS).slice(0, SNAPSHOT_MAX_COINS).join(",");
  let read = snaps.get(key);
  if (!read) {
    while (snaps.size >= SNAPSHOT_KEPT) snaps.delete(snaps.keys().next().value!);
    snaps.set(key, (read = kept(CACHE_MS, (at) => getDeskSnapshot(coins, { env: d.env, rubikGapMs: d.rubikGapMs, now: at, briefing: false }))));
  }
  const [{ v: snap }, b] = await Promise.all([read(now), d.briefing === false ? null : settle(getBriefing({ env: d.env, now, hours: d.hours }))]);
  if (!b) return snap;
  return b.ok ? { ...snap, briefing: b.value } : { ...snap, briefing: { error: b.error }, gaps: [...snap.gaps, `briefing: ${b.error}`] };
}
