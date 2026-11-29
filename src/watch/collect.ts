// One tick's fetches. Every venue is optional: a failure is noted in `venues` and the tick carries on with what came.
// Same public endpoints the scan reads (src/sources), plus Binance long/short and taker flow and Bybit's account ratio.
import { pool, settle, type Fetch } from "../http.ts";
import { binanceFunding, binanceLongShort, binanceOiHistory, binanceTakerFlow } from "../sources/binance.ts";
import { bybitFunding, bybitLongShort, bybitOiHistory } from "../sources/bybit.ts";
import { hlCandles, hlContexts, hlFundingRows } from "../sources/hyperliquid.ts";
import { okxFunding, okxLiquidations } from "../sources/okx.ts";
import { binanceSymbol, bybitSymbol } from "../sources/symbols.ts";
import type { Bar, HlCtx, OiPoint } from "../types.ts";
import { hlDex, type Asset } from "./assets.ts";
import type { CoinRaw } from "./types.ts";

type Env = Record<string, string | undefined>;

/** Slow series kept between ticks in memory: 45 days of 1h bars and 7 days of hourly CEX OI change little in 5 minutes;
 * 7 days of hourly funding (rates and premiums) settle once an hour (`fundingHour`: the UTC hour it was read in). */
export type SlowCache = Record<string, { t: number; bars1h: Bar[]; oi1h: OiPoint[] | null; fundingHist?: number[] | null; premiumHist?: number[] | null; fundingHour?: number }>;
const SLOW_TTL_MS = 15 * 60_000;

/** `markets`: every live perp on the dexes this tick reached (the main perps and each HIP-3 dex an asset trades on),
 * for the breadth sweep (src/watch/breadth.ts); `dexes` the ones that answered ("" for the main perps). */
export async function collect(assets: Asset[], env: Env, cache: SlowCache, f: Fetch = fetch, now = Date.now()): Promise<{ raws: CoinRaw[]; venues: Record<string, string>; markets: HlCtx[]; dexes: string[] }> {
  const venues: Record<string, string> = {};
  const note = (k: string, r: { ok: boolean; error?: string }) => {
    if (!r.ok) venues[k] = `failed: ${r.error}`;
    else venues[k] ??= "ok";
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
  const [bn, bb] = await Promise.all([
    anyCex ? settle(binanceFunding(f)) : off,
    anyCex ? settle(bybitFunding(f)) : off,
  ]);
  if (anyCex) {
    note("binance", bn);
    note("bybit", bb);
  }

  const raws = await pool(assets, 3, async (asset): Promise<CoinRaw | null> => {
    const coin = asset.symbol;
    const hl = asset.hl;
    const ctx = ctxs.find((c) => c.coin === hl);
    if (!ctx) {
      venues[`hyperliquid:${hl}`] = "not listed";
      return null;
    }
    // Assets without CEX perps (equities, HIP-3 markets) skip those sources instead of failing them every tick.
    const skip = Promise.resolve({ ok: false as const, error: "n/a" });
    const cex = asset.cex;
    const slow = cache[coin];
    // Refetched every 15 minutes and on every new hour, so the bar that just closed is always final.
    const hour = Math.floor(now / 3_600_000);
    const slowFresh = slow && now - slow.t < SLOW_TTL_MS && Math.floor(slow.t / 3_600_000) === hour;
    // One fundingHistory call per coin per hour (168 rows: one page, ~29 of HL's 1,200 weight a minute).
    const fhFresh = slow?.fundingHour === hour;
    const [b15, b1h, okxF, oiBn, ls, lsBb, taker, liq, oi1h, fh] = await Promise.all([
      settle(hlCandles(hl, "15m", 72, f, now)),
      slowFresh ? Promise.resolve({ ok: true as const, value: slow.bars1h }) : settle(hlCandles(hl, "1h", 45 * 24, f, now)),
      cex ? settle(okxFunding(coin, f)) : skip,
      cex ? settle(binanceOiHistory(coin, 100, f, "15m")) : skip,
      cex ? settle(binanceLongShort(coin, f)) : skip,
      cex ? settle(bybitLongShort(coin, f)) : skip,
      cex ? settle(binanceTakerFlow(coin, 48, f)) : skip,
      cex ? settle(okxLiquidations(coin, ctx.mark, f, now)) : skip,
      !cex ? Promise.resolve({ ok: true as const, value: null }) : slowFresh ? Promise.resolve({ ok: true as const, value: slow.oi1h }) : settle(binanceOiHistory(coin, 168, f, "1h").catch(() => bybitOiHistory(coin, 168, f, "1h"))),
      fhFresh ? Promise.resolve({ ok: true as const, value: null }) : settle(hlFundingRows(hl, 7 * 24, f, now)),
    ]);
    const checked = [["hyperliquid:15m", b15], ["hyperliquid:1h", b1h], ["hyperliquid:funding", fh], ...(cex ? ([["okx", okxF], ["binance:oi", oiBn], ["binance:ls", ls], ["bybit:ls", lsBb], ["binance:taker", taker], ["okx:liq", liq], ["oi1h", oi1h]] as const) : [])] as const;
    for (const [k, r] of checked) note(`${k}`, r as { ok: boolean; error?: string });
    let cexOi: CoinRaw["cexOi"] = oiBn.ok && oiBn.value.length ? { venue: "binance", points: oiBn.value } : null;
    if (!cexOi && cex) {
      const r = await settle(bybitOiHistory(coin, 100, f, "15min"));
      note("bybit:oi", r);
      if (r.ok && r.value.length) cexOi = { venue: "bybit", points: r.value };
    }
    const bars1h = b1h.ok ? b1h.value : [];
    const fundingHist = fhFresh ? (slow!.fundingHist ?? null) : fh.ok && fh.value ? fh.value.map((r) => r.rate) : null;
    const premiumHist = fhFresh ? (slow!.premiumHist ?? null) : fh.ok && fh.value ? fh.value.map((r) => r.premium) : null;
    if (b1h.ok && !slowFresh) cache[coin] = { t: now, bars1h, oi1h: oi1h.ok ? oi1h.value : null, fundingHist, premiumHist, fundingHour: fh.ok ? hour : undefined };
    else if (slow && fh.ok && !fhFresh) Object.assign(slow, { fundingHist, premiumHist, fundingHour: hour });
    return {
      coin,
      mark: ctx.mark,
      hlOi: ctx.oi,
      hlFundingHourly: ctx.funding,
      bars15m: b15.ok ? b15.value : [],
      bars1h,
      funding: {
        binance: cex && bn.ok ? bn.value.get(binanceSymbol(coin))?.apr ?? null : null,
        bybit: cex && bb.ok ? bb.value.get(bybitSymbol(coin))?.apr ?? null : null,
        okx: okxF.ok ? okxF.value.apr : null,
      },
      cexOi,
      cexOi1h: oi1h.ok ? oi1h.value : null,
      fundingHist,
      premiumHist,
      longShort: { binanceAccounts: ls.ok ? ls.value.accounts : null, binanceTop: ls.ok ? ls.value.topPositions : null, bybitAccounts: lsBb.ok ? lsBb.value : null },
      taker: taker.ok ? taker.value : null,
      liq: liq.ok ? liq.value : null,
    };
  });
  return { raws: raws.filter((r): r is CoinRaw => r != null), venues, markets: ctxs, dexes };
}
