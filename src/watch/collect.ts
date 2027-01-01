// One tick's fetches. Hyperliquid is the main source and the only one a tick needs; every other venue is a fallback
// that fills a reading Hyperliquid can't give yet, tried in a fixed order and stamped with where and when it came from
// (src/watch/sources.ts; docs/radar-watch.md "Sources"). A failure is noted in `venues` and the tick carries on.
//
//   funding        Hyperliquid's own; OKX, Binance and Bybit beside it for the cross-venue spread
//   OI, 15m-24h    the watch's own Hyperliquid samples (state.hlOi); until they span 24h: OKX → Binance → feed → Bybit
//   OI, hourly 7d  the watch's own hourly Hyperliquid samples (state.hlOi1h) once they span ~7 days; until then
//                  OKX → Binance → feed → Bybit. Feeds the estimated liquidation map and crowded_asymmetry's OI leg.
//   taker flow     Hyperliquid's trades stream (src/watch/hlflow.ts) once it has run 4h; until then OKX → Binance → feed
//   long/short     Hyperliquid publishes none: OKX accounts first, Binance and Bybit beside it (direct or via the feed)
//   liquidations   OKX's public feed (Hyperliquid publishes no liquidation stream); the estimated map is Hyperliquid's
//   other venues   Bitget, Gate, KuCoin, MEXC, BingX, Kraken, dYdX, HTX and Deribit: current funding and OI in USD each
//                  tick, informational (funding.others, oi.venuesUsd); OKX's current OI beside them (src/sources/venues.ts)
//   spot vs perp   OKX's spot and swap 1h candles (quote volume) for the core coins, once an hour (src/watch/spot-perp.ts)
import { CORE } from "../config.ts";
import { pool, settle, type Fetch } from "../http.ts";
import { binanceFunding, binanceLongShort, binanceOiHistory, binanceTakerFlow } from "../sources/binance.ts";
import { bybitFunding, bybitLongShort, bybitOiHistory } from "../sources/bybit.ts";
import { hlCandles, hlContexts, hlFundingRows } from "../sources/hyperliquid.ts";
import { okxFunding, okxLiquidations, okxLongShort, okxOiHistory, okxOpenInterestUsd, okxTakerFlow } from "../sources/okx.ts";
import { DERIBIT_OI_DELAY_MS, EXTRA_VENUES, NotListed, type VenueQuote } from "../sources/venues.ts";
import { binanceSymbol, bybitSymbol } from "../sources/symbols.ts";
import type { Bar, HlCtx, OiPoint } from "../types.ts";
import { hlDex, type Asset } from "./assets.ts";
import { feedMaxAgeMs, freshFrom, type CexFeed } from "./cexfeed.ts";
import { FLOW_NEEDS_MS, type FlowRow } from "./hlflow.ts";
import { firstOf, VenueGate, type Attempt, type Source } from "./sources.ts";
import type { SpotPerpCache } from "./spot-perp.ts";
import type { CoinRaw } from "./types.ts";

type Env = Record<string, string | undefined>;

/** Slow series kept between ticks in memory: 45 days of 1h bars and 7 days of hourly OI change little in 5 minutes;
 * 7 days of hourly funding (rates and premiums) settle once an hour (`fundingHour`: the UTC hour it was read in). */
export type SlowCache = Record<string, { t: number; bars1h: Bar[]; oi1h: OiPoint[] | null; oi1hSource?: Source | null; fundingHist?: number[] | null; premiumHist?: number[] | null; fundingHour?: number }>;
const SLOW_TTL_MS = 15 * 60_000;
const H = 3_600_000;
/** A tick needs the last 4h of liquidations and the last closed 4h bar, up to 8h back. */
const LIQ_READ = { reachH: 8, maxPages: 12 };
/** Own hourly samples needed before Hyperliquid's hourly OI replaces the fallback (7 days less a few gaps). */
export const HL_OI1H_MIN = 160;
/** Hyperliquid's own failures are never parked, and the feed is not a venue; any other venue that refuses this host by
 * address (403/451) is. */
const NEVER_PARKED = new Set(["hyperliquid", "feed"]);

export type CollectOptions = {
  /** Venues refusing this host, parked between ticks. A fresh one per call when absent. */
  gate?: VenueGate;
  /** The watch's own Hyperliquid OI samples from the previous tick (state.hlOi, state.hlOi1h), by symbol. */
  prev?: { hlOi?: Record<string, OiPoint[]>; hlOi1h?: Record<string, OiPoint[]> };
  /** Hyperliquid taker flow from the trades stream, by Hyperliquid name. */
  flow?: { rows(coin: string, ms?: number, now?: number): FlowRow[] | null } | null;
  /** The CEX feed document (src/watch/cexfeed.ts), read from the shared store this tick. */
  feed?: CexFeed | null;
  /** Coins each extra venue doesn't list, kept between ticks so they are asked once every few hours, not every tick. */
  notListed?: NotListed;
  /** OKX's spot and swap 1h candles for the spot-vs-perp flow, cached per hour between ticks. Absent: not fetched. */
  spotPerp?: SpotPerpCache | null;
};

/** The coins the spot-vs-perp flow is read for: the core set (a market OKX does not list reads null). */
const SPOT_PERP_COINS = new Set<string>(CORE);

/** True when the samples reach back `ms` from now (within one tick's slack). */
export const spans = (points: OiPoint[] | undefined, ms: number, now: number, slack = 10 * 60_000) => !!points?.length && points[0]!.t <= now - ms + slack;

/** `markets`: every live perp on the dexes this tick reached (the main perps and each HIP-3 dex an asset trades on),
 * for the breadth sweep (src/watch/breadth.ts); `dexes` the ones that answered ("" for the main perps). */
export async function collect(assets: Asset[], env: Env, cache: SlowCache, f: Fetch = fetch, now = Date.now(), opts: CollectOptions = {}): Promise<{ raws: CoinRaw[]; venues: Record<string, string>; markets: HlCtx[]; dexes: string[] }> {
  const gate = opts.gate ?? new VenueGate(env);
  const notListed = opts.notListed ?? new NotListed();
  const at = new Date(now).toISOString();
  const maxAge = feedMaxAgeMs(env);
  const venues: Record<string, string> = {};
  // A CEX venue that refuses this host is parked (sources.ts); any other failure is noted under its own label.
  const note = (k: string, r: { ok: boolean; error?: string }) => {
    if (r.ok) {
      venues[k] ??= "ok";
      return;
    }
    const v = k.split(":")[0]!;
    if (!NEVER_PARKED.has(v) && gate.observe(v, r.error ?? "", now)) venues[v] = gate.note(v, now)!;
    else venues[k] = `failed: ${r.error}`;
  };
  const ctxs = await hlContexts(f); // the backbone: without it there is no tick
  venues.hyperliquid = "ok";
  const dexes = [""];
  // HIP-3 dexes (equities, indices) one call each; a dex that fails only drops its own assets.
  for (const dex of [...new Set(assets.map((a) => hlDex(a.hl)).filter(Boolean))]) {
    const r = await settle(hlContexts(f, dex));
    note(`hyperliquid:${dex}`, r);
    if (r.ok) ctxs.push(...r.value), dexes.push(dex);
  }
  const anyCex = assets.some((a) => a.cex);
  const off = Promise.resolve({ ok: false as const, error: "n/a" });
  const open = (v: string) => {
    const n = gate.note(v, now);
    if (n) venues[v] = n;
    return !n;
  };
  const [bn, bb] = await Promise.all([anyCex && open("binance") ? settle(binanceFunding(f)) : off, anyCex && open("bybit") ? settle(bybitFunding(f)) : off]);
  if (anyCex) {
    if (open("binance")) note("binance", bn);
    if (open("bybit")) note("bybit", bb);
    if (opts.feed) venues.feed = now - Date.parse(opts.feed.at) <= maxAge ? `ok (${opts.feed.at.slice(11, 16)}Z)` : `stale (${opts.feed.at.slice(0, 16)}Z)`;
  }

  const raws = await pool(assets, 3, async (asset): Promise<CoinRaw | null> => {
    const coin = asset.symbol;
    const hl = asset.hl;
    const ctx = ctxs.find((c) => c.coin === hl);
    if (!ctx) {
      venues[`hyperliquid:${hl}`] = "not listed";
      return null;
    }
    const sources: Record<string, Source> = { mark: { venue: "hyperliquid", at }, "funding.hl": { venue: "hyperliquid", at } };
    // Assets without CEX perps (equities, HIP-3 markets) skip those sources instead of failing them every tick.
    const skip = Promise.resolve({ ok: false as const, error: "n/a" });
    const cex = asset.cex;
    const feed = cex ? freshFrom(opts.feed ?? null, coin, now, maxAge) : {};
    const slow = cache[coin];
    // Refetched every 15 minutes and on every new hour, so the bar that just closed is always final.
    const hour = Math.floor(now / H);
    const slowFresh = slow && now - slow.t < SLOW_TTL_MS && Math.floor(slow.t / H) === hour;
    // One fundingHistory call per coin per hour (168 rows: one page, ~29 of HL's 1,200 weight a minute).
    const fhFresh = slow?.fundingHour === hour;
    // The extra venues, one reading each, in parallel with the rest (skipped while parked or known not to list the coin).
    const extraLive = cex ? EXTRA_VENUES.filter((a) => !notListed.skip(a.venue, coin, now) && open(a.venue)) : [];
    const extrasP = Promise.all(extraLive.map((a) => settle(a.quote(coin, f))));
    const okxOiP = cex && open("okx") ? settle(okxOpenInterestUsd(coin, f)) : skip;
    const spotPerpP = opts.spotPerp && cex && SPOT_PERP_COINS.has(coin) && open("okx") ? settle(opts.spotPerp.get(coin, now, f)) : null;
    const [b15, b1h, okxF, liq, fh] = await Promise.all([
      settle(hlCandles(hl, "15m", 72, f, now)),
      slowFresh ? Promise.resolve({ ok: true as const, value: slow.bars1h }) : settle(hlCandles(hl, "1h", 45 * 24, f, now)),
      cex ? settle(okxFunding(coin, f)) : skip,
      cex ? settle(okxLiquidations(coin, ctx.mark, f, now, LIQ_READ)) : skip,
      fhFresh ? Promise.resolve({ ok: true as const, value: null }) : settle(hlFundingRows(hl, 7 * 24, f, now)),
    ]);
    for (const [k, r] of [["hyperliquid:15m", b15], ["hyperliquid:1h", b1h], ["hyperliquid:funding", fh], ...(cex ? ([["okx", okxF], ["okx:liq", liq]] as const) : [])] as const) note(k, r as { ok: boolean; error?: string });
    const bars15m = b15.ok ? b15.value : [];
    const bars1h = b1h.ok ? b1h.value : [];
    if (bars15m.length) sources["bars.15m"] = { venue: "hyperliquid", at };
    if (bars1h.length) sources["bars.1h"] = { venue: "hyperliquid", at: slowFresh ? new Date(slow!.t).toISOString() : at };
    if (fh.ok) sources["funding.hist"] = { venue: "hyperliquid", at: fhFresh ? new Date(slow!.t).toISOString() : at };
    if (liq.ok) sources.liq = { venue: "okx", at };

    const perVenue: Record<string, { apr: number | null; oiUsd: number | null }> = {};
    const [extras, okxOi] = await Promise.all([extrasP, okxOiP]);
    extras.forEach((r, i) => {
      const v = extraLive[i]!.venue;
      if (r.ok && !r.value) return notListed.mark(v, coin, now);
      note(r.ok ? v : `${v}:${coin}`, r);
      const q = r.ok ? (r.value as VenueQuote) : null;
      if (!q || (q.apr == null && q.oiUsd == null)) return;
      perVenue[v] = { apr: q.apr, oiUsd: q.oiUsd };
      if (q.apr != null) sources[`funding.${v}`] = { venue: v, at };
      if (q.oiUsd != null) sources[`oi.${v}`] = { venue: v, at: v === "deribit" ? new Date(now - DERIBIT_OI_DELAY_MS).toISOString() : at };
    });
    if (cex && open("okx")) note("okx:oi.now", okxOi);
    if (okxOi.ok && okxOi.value != null) {
      perVenue.okx = { apr: null, oiUsd: okxOi.value };
      sources["oi.okx"] = { venue: "okx", at };
    }

    // Funding beside Hyperliquid's: each venue direct while it answers this host, else from the feed.
    const fromFeed = (k: "binance" | "bybit") => feed.funding?.[k];
    const bnF = cex && bn.ok ? bn.value.get(binanceSymbol(coin))?.apr ?? null : null;
    const bbF = cex && bb.ok ? bb.value.get(bybitSymbol(coin))?.apr ?? null : null;
    const funding = {
      binance: bnF ?? fromFeed("binance")?.apr ?? null,
      bybit: bbF ?? fromFeed("bybit")?.apr ?? null,
      okx: okxF.ok ? okxF.value.apr : null,
    };
    if (bnF != null) sources["funding.binance"] = { venue: "binance", at };
    else if (fromFeed("binance")) sources["funding.binance"] = { venue: "binance via feed", at: fromFeed("binance")!.at };
    if (bbF != null) sources["funding.bybit"] = { venue: "bybit", at };
    else if (fromFeed("bybit")) sources["funding.bybit"] = { venue: "bybit via feed", at: fromFeed("bybit")!.at };
    if (funding.okx != null) sources["funding.okx"] = { venue: "okx", at };

    // OI 15m to 24h: the watch's own Hyperliquid samples once they reach back 24h; a CEX series only until then.
    const ring = opts.prev?.hlOi?.[coin];
    sources["oi.hl"] = { venue: "hyperliquid", at };
    let cexOi: CoinRaw["cexOi"] = null;
    if (cex && !spans(ring, 24 * H, now)) {
      const viaFeed = (v: "binance" | "bybit"): Attempt<OiPoint[]> => ({ label: `feed:${v}:oi`, run: async () => (feed.oi15m?.venue === v ? feed.oi15m.points : null) });
      const p = await firstOf<OiPoint[]>(
        [
          { label: "okx:oi", run: () => okxOiHistory(coin, bars15m, f, "5m") },
          { label: "binance:oi", run: () => binanceOiHistory(coin, 100, f, "15m") },
          viaFeed("binance"),
          viaFeed("bybit"),
          { label: "bybit:oi", run: () => bybitOiHistory(coin, 100, f, "15min") },
        ],
        gate,
        venues,
        now,
        (v) => !v.length,
      );
      if (p) {
        const viaF = p.source.venue === "feed";
        const venue = viaF ? (feed.oi15m!.venue) : (p.source.venue as "okx" | "binance" | "bybit");
        cexOi = { venue, points: p.value };
        sources["oi.cex"] = viaF ? { venue: `${venue} via feed`, at: feed.oi15m!.at } : p.source;
      }
    }

    // Hourly OI over 7 days: Hyperliquid's own hourly samples once they span the week; a CEX series until then
    // (kept with the slow series, refetched on the hour).
    const own1h = opts.prev?.hlOi1h?.[coin];
    let oi1h: OiPoint[] | null = null;
    let oi1hSource: Source | null = null;
    if (own1h && own1h.length >= HL_OI1H_MIN) {
      oi1h = own1h;
      oi1hSource = { venue: "hyperliquid", at: new Date(own1h.at(-1)!.t).toISOString() };
    } else if (cex && slowFresh && slow.oi1h) {
      oi1h = slow.oi1h;
      oi1hSource = slow.oi1hSource ?? null;
    } else if (cex) {
      const p = await firstOf<OiPoint[]>(
        [
          { label: "okx:oi1h", run: () => okxOiHistory(coin, bars1h, f, "1H") },
          { label: "binance:oi1h", run: () => binanceOiHistory(coin, 168, f, "1h") },
          { label: "feed:oi1h", run: async () => feed.oi1h?.points ?? null },
          { label: "bybit:oi1h", run: () => bybitOiHistory(coin, 168, f, "1h") },
        ],
        gate,
        venues,
        now,
        (v) => !v.length,
      );
      if (p) {
        oi1h = p.value;
        oi1hSource = p.source.venue === "feed" ? { venue: `${feed.oi1h!.venue} via feed`, at: feed.oi1h!.at } : p.source;
      }
    }
    if (oi1hSource) sources["oi.1h"] = oi1hSource;

    // Taker flow: Hyperliquid's own trades once the stream has covered 4h, else the first fallback that answers.
    let taker: CoinRaw["taker"] = null;
    const own = opts.flow?.rows(hl, FLOW_NEEDS_MS, now) ?? null;
    if (own) {
      taker = own;
      sources.taker = { venue: "hyperliquid", at };
    } else if (cex) {
      const p = await firstOf<CoinRaw["taker"] & object>(
        [
          { label: "okx:taker", run: () => okxTakerFlow(coin, 48, f) },
          { label: "binance:taker", run: () => binanceTakerFlow(coin, 48, f) },
          { label: "feed:taker", run: async () => feed.taker?.rows ?? null },
        ],
        gate,
        venues,
        now,
        (v) => !v.length,
      );
      if (p) {
        taker = p.value;
        sources.taker = p.source.venue === "feed" ? { venue: "binance via feed", at: feed.taker!.at } : p.source;
      }
    }

    // Long/short: Hyperliquid has no ratio. OKX's accounts ratio is the reading; Binance's and Bybit's sit beside it.
    let longShort: CoinRaw["longShort"] = { accounts: null, accountsVenue: null, okxAccounts: null, binanceAccounts: null, binanceTop: null, bybitAccounts: null };
    if (cex) {
      const [ok, bnLs, bbLs] = await Promise.all([
        settle(okxLongShort(coin, f)),
        open("binance") ? settle(binanceLongShort(coin, f)) : off,
        open("bybit") ? settle(bybitLongShort(coin, f)) : off,
      ]);
      note("okx:ls", ok);
      if (open("binance")) note("binance:ls", bnLs);
      if (open("bybit")) note("bybit:ls", bbLs);
      const fl = feed.longShort;
      const bnDirect = bnLs.ok ? bnLs.value : null;
      longShort = {
        accounts: null,
        accountsVenue: null,
        okxAccounts: ok.ok ? ok.value : null,
        binanceAccounts: bnDirect?.accounts ?? fl?.binanceAccounts ?? null,
        binanceTop: bnDirect?.topPositions ?? fl?.binanceTop ?? null,
        bybitAccounts: (bbLs.ok ? bbLs.value : null) ?? fl?.bybitAccounts ?? null,
      };
      const pick = ([["okx", longShort.okxAccounts], ["binance", longShort.binanceAccounts], ["bybit", longShort.bybitAccounts]] as const).find(([, v]) => v != null);
      if (pick) {
        longShort.accounts = pick[1];
        longShort.accountsVenue = pick[0];
        const direct = pick[0] === "okx" || (pick[0] === "binance" && bnDirect?.accounts != null) || (pick[0] === "bybit" && bbLs.ok && bbLs.value != null);
        sources.longShort = direct ? { venue: pick[0], at } : { venue: `${pick[0]} via feed`, at: fl!.at };
      }
    }

    const sp = spotPerpP ? await spotPerpP : null;
    if (sp) note("okx:candles", sp);
    const spotPerp = sp?.ok ? sp.value : undefined;
    if (spotPerp?.spot) sources["volume.spot"] = { venue: "okx", at: spotPerp.at };
    if (spotPerp?.perp) sources["volume.perp"] = { venue: "okx", at: spotPerp.at };

    const fundingHist = fhFresh ? (slow!.fundingHist ?? null) : fh.ok && fh.value ? fh.value.map((r) => r.rate) : null;
    const premiumHist = fhFresh ? (slow!.premiumHist ?? null) : fh.ok && fh.value ? fh.value.map((r) => r.premium) : null;
    if (b1h.ok && !slowFresh) cache[coin] = { t: now, bars1h, oi1h: oi1hSource?.venue === "hyperliquid" ? null : oi1h, oi1hSource: oi1hSource?.venue === "hyperliquid" ? null : oi1hSource, fundingHist, premiumHist, fundingHour: fh.ok ? hour : undefined };
    else if (slow && fh.ok && !fhFresh) Object.assign(slow, { fundingHist, premiumHist, fundingHour: hour });
    return {
      coin,
      mark: ctx.mark,
      hlOi: ctx.oi,
      hlFundingHourly: ctx.funding,
      bars15m,
      bars1h,
      funding,
      cexOi,
      cexOi1h: oi1h,
      fundingHist,
      premiumHist,
      longShort,
      taker,
      liq: liq.ok ? liq.value : null,
      ...(Object.keys(perVenue).length ? { perVenue } : {}),
      ...(spotPerp ? { spotPerp } : {}),
      sources,
    };
  });
  return { raws: raws.filter((r): r is CoinRaw => r != null), venues, markets: ctxs, dexes };
}
