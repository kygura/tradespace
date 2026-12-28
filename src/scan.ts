// One scan: pull the market, compute features and signals, build and rank ideas. No filesystem here, so it also
// runs in a browser (bun run build:browser) or a serverless function.
import { rrSizeScale } from "./desk/risk.ts";
import { DEFAULT_CONFIG, type Config } from "./config.ts";
import { chartIdeas, readChart, type ChartRead } from "./charts/read.ts";
import { chartOf, chartsOn, ideaKey } from "./charts/settings.ts";
import { computeFeatures } from "./features.ts";
import { pool, settle, type Fetch } from "./http.ts";
import { buildIdeas } from "./setups.ts";
import { detectSignals } from "./signals.ts";
import { binanceFunding, binanceOiHistory } from "./sources/binance.ts";
import { bybitFunding, bybitOiHistory } from "./sources/bybit.ts";
import { hlCandles, hlContexts, hlFundingHistory } from "./sources/hyperliquid.ts";
import { closeAtOrBefore, okxFunding, okxLiquidations, okxOiHistory } from "./sources/okx.ts";
import { relayDesk, relayFunding, relayOiCoins, RELAY_COINS, type RelayReply } from "./sources/relay.ts";
import { tapeSnapshot } from "./tape/index.ts";
import { tapeBrief } from "./tape/read.ts";
import { feedMaxAgeMs, freshFrom, type CexFeed, type CexFeedCoin } from "./watch/cexfeed.ts";
import { refreshCycle, type CycleCache, type KeepInputs } from "./cycle/index.ts";
import { readVolatility, withEvidence, VOL_COINS } from "./volatility.ts";
import { closedDays, readDayVol, withDayVol } from "./volatility-day.ts";
import { applyRegime, assetRegime, marketRegime, type AssetRegime, type CycleOverlay, type MarketRegime } from "./regime.ts";
import { binanceSymbol, bybitSymbol } from "./sources/symbols.ts";
import { TF_HOURS, type Timeframe } from "./timeframe.ts";
import type { Bar, CoinData, FundingQuote, HlCtx, Idea, Report, Venue, Features, LiqSummary } from "./types.ts";
import type { LoadedNarratives } from "./narratives-load.ts";
import { tagIdea } from "./watch/narratives.ts";
import { fundingLean } from "./watch/units.ts";

export type State = {
  /** Hyperliquid OI per coin at the last run: the OI fallback when no CEX history answers. */
  hlOi: Record<string, { t: number; oi: number }>;
  /** Ideas already reported, by ideaKey, so a repeat inside 12h (or one bar of its chart, if longer) is marked and not
   * pushed again. */
  sent: Record<string, { t: number; entry: number }>;
  /** The cycle overlay and when it was fetched, so the day's one fetch is reused by later runs (src/cycle/index.ts). */
  cycle?: CycleCache;
};
export const emptyState = (): State => ({ hlOi: {}, sent: {} });

const REPEAT_MS = 12 * 3_600_000;
/** How long an idea stays known: a daily or weekly one stands until its chart has a new bar, so it is told once. */
const repeatMs = (tf: Timeframe) => Math.max(REPEAT_MS, TF_HOURS[tf] * 3_600_000);
/** Hourly history per coin: 45 days gives the 24h-return z about 44 independent days to stand on. */
const HISTORY_DAYS = 45;
/** 15m history, when that chart is on: about the same number of bars as the 1h one. */
const FAST_DAYS = 11;

/** The cycle overlay for this run, kept per UTC day in the state. Never throws. `venues.cycle` says where it came from. */
export async function readCycle(prev: CycleCache | null, enabled: boolean, f: Fetch, now: number, env: Record<string, string | undefined>, venues: Record<string, string>, keep?: KeepInputs): Promise<CycleCache | null> {
  if (!enabled) {
    venues.cycle = "off";
    return prev;
  }
  const next = await refreshCycle(prev, { fetch: f, env, now, keep });
  const day = new Date(next.at).toISOString().slice(0, 10);
  venues.cycle = next === prev ? `cached ${day}${next.error ? ` (${next.error})` : ""}` : next.error ?? (next.overlay?.vectorState ? "ok" : "no regime computed");
  return next;
}

/** The higher-timeframe regime from Hyperliquid daily candles of the core coins, plus the cycle overlay when there is one.
 * Never throws: a coin without daily data is left out, and no data at all returns null. */
export async function readRegime(coins: string[], f: Fetch, now: number, cycle: CycleOverlay | null, venues: Record<string, string>): Promise<MarketRegime | null> {
  const assets: Record<string, AssetRegime> = {};
  const errs: string[] = [];
  await pool(coins, 4, async (coin) => {
    // Closed days only, about 14 months: enough for a 365-day low and a 200-day average. Shared with the volatility read.
    const r = await settle(closedDays(coin, f, now));
    if (!r.ok) return void errs.push(`${coin}: ${r.error}`);
    const bars = r.value;
    if (bars.length >= 150) assets[coin] = assetRegime(coin, bars, cycle);
  });
  venues.daily = Object.keys(assets).length ? (errs.length ? `partial (${errs[0]})` : "ok") : errs[0] ?? "too little history";
  return marketRegime(assets, cycle);
}

/** How much a quoted R:R counts toward an idea's rank: 1 from cfg.minRR up, shrinking smoothly toward 0 below it (the desk's
 * own curve, src/desk/risk.ts rrSizeScale), 0 with no reward. No hard line: a 1.8 to 1 still ranks, a little lower. */
export const rrWeight = (rr: number, cfg: Config): number => rrSizeScale(rr, cfg.minRR);

/** An idea's rank in a run: its score weighed by its R:R (rrWeight). Score says how unusual the reading is; the weight
 * only pulls a thin R:R down, it never lifts a wide one above full weight. */
export const rankOf = (i: Idea, cfg: Config): number => i.score * rrWeight(i.rr, cfg);

/** The highest rank (score weighed by R:R) of one coin's ideas on one chart. They share their signals, so their scores
 * mostly tie; at full R:R weight the order buildIdeas made them in stands. */
export function bestIdea(ideas: Idea[], cfg: Config): Idea | undefined {
  return [...ideas].sort((a, b) => rankOf(b, cfg) - rankOf(a, cfg))[0];
}

/** A coin's ideas for a run: the best on each chart, slowest first. A 1w idea and a 1h idea on one coin are two views,
 * never rivals for one place. */
export function bestPerChart(ideas: Idea[], cfg: Config): Idea[] {
  return chartsOn(cfg.charts).flatMap((tf) => bestIdea(ideas.filter((i) => chartOf(i) === tf), cfg) ?? []);
}

/** Every idea one coin gives at `now`, on every chart that is on. The scan and the replay both come through here. */
export function coinIdeas(coin: string, feats: Features, sigs: ReturnType<typeof detectSignals>, src: { bars1h: Bar[]; days?: Bar[]; fast?: Bar[]; liq?: LiqSummary | null }, now: number, cfg: Config): { ideas: Idea[]; reads: ChartRead[] } {
  const reads: ChartRead[] = [];
  const ideas = buildIdeas(coin, feats, sigs, cfg);
  for (const tf of chartsOn(cfg.charts)) {
    const r = tf === "1h" ? null : readChart(tf, cfg.charts[tf]!, src, now);
    if (!r) continue;
    reads.push(r);
    ideas.push(...chartIdeas(coin, r, feats.mark, cfg.charts[tf]!, cfg));
  }
  return { ideas: ideas.map((i) => (cfg.charts[chartOf(i)]?.exit === "owner" ? { ...i, exit: "owner" as const } : i)), reads };
}

/** One run's candidates (at most one per coin and chart) into the idea list and the watchlist. Each chart is ranked on
 * its own (score weighed by R:R, no hard R:R line) and `rank` is the place on that chart; the list then takes the best
 * of every chart, the second of every chart, and so on, slowest chart first. Every idea with a reward after its stop is
 * reported, however many there are, with a repeat marked when the same coin, side, setup and chart was reported inside
 * repeatMs within one ATR of this entry. Only an idea with no reward after its stop (R:R 0 or less) goes to the watchlist
 * for its R:R. Returns the `sent` record for the next run. The replay (src/replay.ts) calls this too, so both paths rank
 * and dedupe alike. */
export function selectIdeas(candidates: Idea[], atrOf: (coin: string, tf: Timeframe) => number, prevSent: State["sent"], now: number, cfg: Config): { ideas: Idea[]; watch: Report["watch"]; sent: State["sent"] } {
  const tfOfKey = (k: string) => chartOf({ tf: k.split(":")[3] });
  const sent = Object.fromEntries(Object.entries(prevSent).filter(([k, v]) => now - v.t < repeatMs(tfOfKey(k))));
  const ideas: Idea[] = [];
  const watch: Report["watch"] = [];
  const places: Partial<Record<Timeframe, number>> = {};
  for (const c of [...candidates].sort((a, b) => rankOf(b, cfg) - rankOf(a, cfg))) {
    const w = rrWeight(c.rr, cfg);
    if (w > 0) {
      const tf = chartOf(c);
      const idea = { ...c, rank: (places[tf] = (places[tf] ?? 0) + 1) };
      const key = ideaKey(idea);
      const seen = sent[key];
      idea.repeat = !!seen && Math.abs(seen.entry - idea.entry) < atrOf(idea.coin, tf);
      if (!idea.repeat) sent[key] = { t: now, entry: idea.entry };
      ideas.push(idea);
    } else {
      watch.push({ ...c, why: `R:R ${c.rr.toFixed(2)}: no reward after the stop` });
    }
  }
  ideas.sort((a, b) => a.rank! - b.rank! || TF_HOURS[chartOf(b)] - TF_HOURS[chartOf(a)]);
  return { ideas, watch: watch.slice(0, 5), sent };
}

/** The day's emerging perps: liquid, not in the core list, ranked by the size of the 24h move or the funding. */
export function pickEmerging(ctxs: HlCtx[], cfg: Config): string[] {
  const core = new Set(cfg.core);
  return ctxs
    .filter((c) => !core.has(c.coin) && c.dayNtlVlm >= cfg.emergingMinVolumeUsd && c.prevDayPx > 0)
    .map((c) => ({ coin: c.coin, s: Math.max(Math.abs(c.mark / c.prevDayPx - 1) / 0.1, Math.abs(c.funding * 24 * 365 * 100) / 100) }))
    .sort((a, b) => b.s - a.s)
    .slice(0, cfg.emergingSlots)
    .map((x) => x.coin);
}

export async function scan(
  opts: { fetch?: Fetch; now?: number; config?: Config; state?: State; coins?: string[]; /** false skips the cycle overlay (default true). */ cycle?: boolean; /** Gets a fresh cycle fetch's inputs (src/cycle/board.ts). */ keepCycle?: KeepInputs; /** Read for BGEOMETRICS_TOKEN. */ env?: Record<string, string | undefined>; /** false skips the regime read. */ regime?: boolean; /** Open narratives (src/narratives-load.ts): each idea is tagged with the ones on its coin. */ narratives?: LoadedNarratives; /** The Fly CEX feed from the shared store (src/watch/cexfeed.ts createCexFeedReader): Binance and Bybit for the coins perps-relay does not serve, read only when this host is refused. */ cexFeed?: (now: number) => Promise<CexFeed | null> } = {},
): Promise<{ report: Report; state: State }> {
  const f = opts.fetch ?? fetch;
  const now = opts.now ?? Date.now();
  const cfg = opts.config ?? DEFAULT_CONFIG;
  const prev = opts.state ?? emptyState();
  const venues: Record<string, string> = {};

  const ctxs = await hlContexts(f);
  venues.hyperliquid = "ok";
  const byCoin = new Map(ctxs.map((c) => [c.coin, c]));
  const wanted = opts.coins ?? [...cfg.core, ...pickEmerging(ctxs, cfg)];
  const universe = wanted.filter((c) => byCoin.has(c));
  for (const c of wanted) if (!byCoin.has(c)) venues[`missing:${c}`] = "not listed on Hyperliquid";

  const [bin, byb] = await Promise.all([settle(binanceFunding(f)), settle(bybitFunding(f))]);
  venues.binance = bin.ok ? "ok" : bin.error;
  venues.bybit = byb.ok ? "ok" : byb.error;
  // From a US host (Vercel, the desk on Ample, Actions) Binance and Bybit answer 451/403: BTC and ETH then come through
  // perps-relay in Frankfurt (funding on both, Binance's hourly OI). Other coins keep Hyperliquid and OKX.
  const relay = new Map<string, RelayReply>();
  if (!bin.ok || !byb.ok) {
    const want = universe.filter((c) => RELAY_COINS.has(c));
    const got = await Promise.all(want.map((c) => settle(relayDesk(c, f, opts.env ?? {}))));
    got.forEach((r, i) => r.ok && relay.set(want[i]!, r.value));
    if (want.length) venues.relay = relay.size ? `ok (${[...relay.keys()].join(", ")}: Binance and Bybit via Frankfurt)` : got.find((r) => !r.ok)?.ok === false ? (got.find((r) => !r.ok) as { error: string }).error : "no data";
  }
  // The other coins: Binance and Bybit as the Fly watch (Frankfurt) last wrote them to the shared store, values only
  // while fresh (funding 15m, hourly OI 75m: RADAR_FEED_MAX_AGE).
  let feedDoc: CexFeed | null = null;
  if ((!bin.ok || !byb.ok) && opts.cexFeed && universe.some((c) => !relay.has(c))) {
    feedDoc = await opts.cexFeed(now).catch(() => null);
    venues.feed = feedDoc ? `${feedDoc.at.slice(0, 16)}Z (Binance and Bybit via the Fly feed)` : "none in the store";
  }
  const feedOf = (coin: string): CexFeedCoin => (feedDoc && !relay.has(coin) ? freshFrom(feedDoc, coin, now, feedMaxAgeMs(opts.env ?? {})) : {});
  let okxOk = 0;
  let okxErr = "";

  const data = await pool(universe, 4, async (coin): Promise<CoinData> => {
    const ctx = byCoin.get(coin)!;
    const [bars, fh] = await Promise.all([hlCandles(coin, "1h", HISTORY_DAYS * 24, f, now), settle(hlFundingHistory(coin, 7 * 24, f, now))]);

    // OI history: the first venue that answers, in order of depth.
    let oiHist: CoinData["oiHist"] = null;
    const rel = relay.get(coin);
    const fed = feedOf(coin);
    // `use`: whether to try it. Direct venues while they answer this host; perps-relay (BTC, ETH) or the Fly feed (the
    // rest) only when Binance refused it.
    const routed = !bin.ok;
    for (const [venue, get, use] of [
      ["binance", () => binanceOiHistory(coin, 168, f), bin.ok],
      ["binance", async () => relayOiCoins(rel!, (t) => closeAtOrBefore(bars, t)), routed && !!rel],
      [fed.oi1h?.venue ?? "binance", async () => fed.oi1h!.points, routed && !!fed.oi1h],
      ["bybit", () => bybitOiHistory(coin, 168, f), byb.ok],
      ["okx", () => okxOiHistory(coin, bars, f), true],
    ] as Array<[Venue, () => Promise<{ t: number; oi: number }[]>, boolean]>) {
      if (!use) continue;
      const r = await settle(get());
      if (r.ok && r.value.length >= 6) {
        oiHist = { venue, points: r.value };
        break;
      }
    }

    const funding: FundingQuote[] = [{ venue: "hyperliquid", rate: ctx.funding, intervalH: 1, apr: ctx.funding * 24 * 365 * 100 }];
    if (bin.ok) {
      const q = bin.value.get(binanceSymbol(coin));
      if (q) funding.push(q);
    }
    if (byb.ok) {
      const q = byb.value.get(bybitSymbol(coin));
      if (q) funding.push(q);
    }
    if (rel) for (const q of relayFunding(rel)) if ((q.venue === "binance" && !bin.ok) || (q.venue === "bybit" && !byb.ok)) funding.push(q);
    for (const v of ["binance", "bybit"] as const) {
      const apr = fed.funding?.[v]?.apr;
      if (apr != null && (v === "binance" ? !bin.ok : !byb.ok)) funding.push({ venue: v, apr, rate: (apr / 100 / 365 / 24) * 8, intervalH: 8 });
    }
    const [okf, liq] = await Promise.all([settle(okxFunding(coin, f)), settle(okxLiquidations(coin, ctx.mark, f, now))]);
    if (okf.ok) {
      funding.push(okf.value);
      okxOk++;
    } else okxErr = okf.error;

    return { coin, ctx, bars1h: bars, fundingHist: fh.ok ? fh.value : [], oiHist, funding, liq: liq.ok ? liq.value : null };
  });
  venues.okx = okxOk ? "ok" : okxErr || "no data";
  const cycle = opts.regime === false ? (prev.cycle ?? null) : await readCycle(prev.cycle ?? null, opts.cycle !== false, f, now, opts.env ?? {}, venues, opts.keepCycle);
  const regime = opts.regime === false ? null : await readRegime(cfg.core.filter((c) => byCoin.has(c)), f, now, cycle?.overlay ?? null, venues);

  // The 4h compression read plus live venue volume: an evidence line on BTC and ETH ideas, never a block or a weight.
  const volatility = opts.regime === false ? undefined : await readVolatility(VOL_COINS.filter((c) => byCoin.has(c)), f, now, venues);
  // The shared daily volatility read for every coin of the run (src/volatility-day.ts): evidence and stop context only.
  const dayVol = opts.regime === false ? undefined : await readDayVol(universe, f, now, opts.env);
  if (dayVol) {
    const gaps = Object.entries(dayVol.gaps);
    venues.dayvol = Object.keys(dayVol.reads).length ? (gaps.length ? `partial (${gaps[0]!.join(": ")})` : "ok") : gaps[0]?.join(": ") ?? "no coins";
  }
  // The Perps Tape read for BTC and ETH and the movers screen (src/tape/): evidence beside the squeeze line, cached in
  // process per timeframe. Never a block or a weight.
  const tape = opts.regime === false ? undefined : await tapeSnapshot({ fetch: f, now, env: opts.env ?? {} });
  if (tape) venues.tape = Object.keys(tape.reads).length ? (Object.keys(tape.gaps).length ? `partial (${Object.entries(tape.gaps).map(([c, g]) => `${c}: ${g[0]}`)[0]})` : "ok") : `unread (${Object.values(tape.gaps)[0]?.[0] ?? "no data"})`;

  const sizeDecimals = Object.fromEntries(universe.map((c) => [c, byCoin.get(c)!.szDecimals]).filter(([, v]) => v != null)) as Record<string, number>;
  const report: Report = { generatedAt: new Date(now).toISOString(), venues, universe, sizeDecimals, ideas: [], watch: [], signals: {}, features: {}, regime, ...(volatility ? { volatility } : {}), ...(dayVol ? { dayVol: dayVol.reads } : {}), ...(tape && tape.lines.length ? { tape: { at: new Date(tape.at).toISOString(), lines: tape.lines } } : {}) };
  const ns = opts.narratives?.list ?? [];
  if (opts.narratives) venues.narratives = opts.narratives.note;
  // Narratives annotate an idea and change nothing else about it: a bias on the setup, never a filter or a weight.
  const withNarratives = (i: Idea, f: Features): Idea => {
    const n = ns.length ? tagIdea(i, ns, fundingLean(f.fundingApr, f.atr1h == null ? null : (f.atr1h / f.mark) * 100 * Math.sqrt(24))) : null;
    return n ? { ...i, narratives: n } : i;
  };
  // The tape's short form after the squeeze line on a BTC or ETH idea.
  const withTape = (i: Idea): Idea => {
    const t = tape?.reads[i.coin];
    return t ? { ...i, evidence: i.evidence ? `${i.evidence}; ${tapeBrief(t)}` : tapeBrief(t) } : i;
  };
  const next: State = { hlOi: { ...prev.hlOi }, sent: prev.sent, ...(cycle ? { cycle } : {}) };
  const candidates: Idea[] = [];
  const reads: NonNullable<Report["charts"]>["reads"] = {};

  for (const d of data) {
    const feats = computeFeatures(d, now, prev.hlOi[d.coin]);
    const sigs = detectSignals(feats, cfg, d.liq);
    report.features[d.coin] = feats;
    report.signals[d.coin] = sigs;
    next.hlOi[d.coin] = { t: now, oi: d.ctx.oi };
    // Closed days are the regime's and the volatility read's own (kept in process), so the slow charts cost no request.
    const days = opts.regime === false ? [] : await settle(closedDays(d.coin, f, now, opts.env)).then((r) => (r.ok ? r.value : []));
    const fast = cfg.charts["15m"]?.on ? await settle(hlCandles(d.coin, "15m", FAST_DAYS * 24, f, now)).then((r) => (r.ok ? r.value : [])) : [];
    const read = coinIdeas(d.coin, feats, sigs, { bars1h: d.bars1h, days, fast, liq: d.liq }, now, cfg);
    for (const r of read.reads) (reads[r.tf] ??= {})[d.coin] = r;
    for (const best of bestPerChart(read.ideas.map((i) => (regime ? applyRegime(i, regime) : i)), cfg))
      candidates.push(withNarratives(withTape(withDayVol(volatility ? withEvidence(best, volatility, feats) : best, dayVol?.reads[d.coin])), feats));
  }
  report.charts = { settings: cfg.charts, reads };

  const picked = selectIdeas(candidates, (c, tf) => reads[tf]?.[c]?.atr ?? report.features[c]?.atr1h ?? 0, prev.sent, now, cfg);
  report.ideas = picked.ideas;
  report.watch = picked.watch;
  next.sent = picked.sent;
  return { report, state: next };
}
