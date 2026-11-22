// One tick's fetches. Every venue is optional: a failure is noted in `venues` and the tick carries on with what came.
// Same public endpoints the scan reads (src/sources), plus Binance long/short and taker flow and Bybit's account ratio.
import { pool, settle, type Fetch } from "../http.ts";
import { binanceFunding, binanceLongShort, binanceOiHistory, binanceTakerFlow } from "../sources/binance.ts";
import { bybitFunding, bybitLongShort, bybitOiHistory } from "../sources/bybit.ts";
import { hlCandles, hlContexts } from "../sources/hyperliquid.ts";
import { hypertradeBoard } from "../sources/hypertrade.ts";
import { okxFunding, okxLiquidations } from "../sources/okx.ts";
import { binanceSymbol, bybitSymbol } from "../sources/symbols.ts";
import type { Bar, OiPoint } from "../types.ts";
import type { CoinRaw } from "./types.ts";

type Env = Record<string, string | undefined>;

/** Slow series kept between ticks in memory: 45 days of 1h bars and 7 days of hourly CEX OI change little in 5 minutes. */
export type SlowCache = Record<string, { t: number; bars1h: Bar[]; oi1h: OiPoint[] | null }>;
const SLOW_TTL_MS = 15 * 60_000;

export async function collect(coins: string[], env: Env, cache: SlowCache, f: Fetch = fetch, now = Date.now()): Promise<{ raws: CoinRaw[]; venues: Record<string, string> }> {
  const venues: Record<string, string> = {};
  const note = (k: string, r: { ok: boolean; error?: string }) => {
    if (!r.ok) venues[k] = `failed: ${r.error}`;
    else venues[k] ??= "ok";
  };
  const ctxs = await hlContexts(f); // the backbone: without it there is no tick
  venues.hyperliquid = "ok";
  const [bn, bb, board] = await Promise.all([
    settle(binanceFunding(f)),
    settle(bybitFunding(f)),
    env.HYPERTRADE_URL?.trim() ? settle(hypertradeBoard(env.HYPERTRADE_URL.trim(), env.HYPERTRADE_TOKEN?.trim(), f)) : Promise.resolve(null),
  ]);
  note("binance", bn);
  note("bybit", bb);
  if (board) note("hypertrade", board);

  const raws = await pool(coins, 3, async (coin): Promise<CoinRaw | null> => {
    const ctx = ctxs.find((c) => c.coin === coin);
    if (!ctx) {
      venues[`hyperliquid:${coin}`] = "not listed";
      return null;
    }
    const slow = cache[coin];
    // Refetched every 15 minutes and on every new hour, so the bar that just closed is always final.
    const slowFresh = slow && now - slow.t < SLOW_TTL_MS && Math.floor(slow.t / 3_600_000) === Math.floor(now / 3_600_000);
    const [b15, b1h, okxF, oiBn, ls, lsBb, taker, liq, oi1h] = await Promise.all([
      settle(hlCandles(coin, "15m", 72, f, now)),
      slowFresh ? Promise.resolve({ ok: true as const, value: slow.bars1h }) : settle(hlCandles(coin, "1h", 45 * 24, f, now)),
      settle(okxFunding(coin, f)),
      settle(binanceOiHistory(coin, 100, f, "15m")),
      settle(binanceLongShort(coin, f)),
      settle(bybitLongShort(coin, f)),
      settle(binanceTakerFlow(coin, 48, f)),
      settle(okxLiquidations(coin, ctx.mark, f, now)),
      slowFresh ? Promise.resolve({ ok: true as const, value: slow.oi1h }) : settle(binanceOiHistory(coin, 168, f, "1h").catch(() => bybitOiHistory(coin, 168, f, "1h"))),
    ]);
    for (const [k, r] of [["hyperliquid:15m", b15], ["hyperliquid:1h", b1h], ["okx", okxF], ["binance:oi", oiBn], ["binance:ls", ls], ["bybit:ls", lsBb], ["binance:taker", taker], ["okx:liq", liq], ["oi1h", oi1h]] as const) note(`${k}`, r);
    let cexOi: CoinRaw["cexOi"] = oiBn.ok && oiBn.value.length ? { venue: "binance", points: oiBn.value } : null;
    if (!cexOi) {
      const r = await settle(bybitOiHistory(coin, 100, f, "15min"));
      note("bybit:oi", r);
      if (r.ok && r.value.length) cexOi = { venue: "bybit", points: r.value };
    }
    const bars1h = b1h.ok ? b1h.value : [];
    if (b1h.ok && !slowFresh) cache[coin] = { t: now, bars1h, oi1h: oi1h.ok ? oi1h.value : null };
    const row = board?.ok ? board.value.get(coin) : undefined;
    return {
      coin,
      mark: ctx.mark,
      hlOi: ctx.oi,
      hlFundingHourly: ctx.funding,
      bars15m: b15.ok ? b15.value : [],
      bars1h,
      funding: {
        binance: bn.ok ? bn.value.get(binanceSymbol(coin))?.apr ?? null : null,
        bybit: bb.ok ? bb.value.get(bybitSymbol(coin))?.apr ?? null : null,
        okx: okxF.ok ? okxF.value.apr : null,
      },
      cexOi,
      cexOi1h: oi1h.ok ? oi1h.value : null,
      longShort: { binanceAccounts: ls.ok ? ls.value.accounts : null, binanceTop: ls.ok ? ls.value.topPositions : null, bybitAccounts: lsBb.ok ? lsBb.value : null },
      taker: taker.ok ? taker.value : null,
      liq: liq.ok ? liq.value : null,
      tracked: row ? { long: row.nearestLong, short: row.nearestShort } : null,
    };
  });
  return { raws: raws.filter((r): r is CoinRaw => r != null), venues };
}
