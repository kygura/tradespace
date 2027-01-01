import { describe, expect, test } from "bun:test";
import { EXTRA_VENUES, NotListed, NOT_LISTED_TTL_MS, plainBase, type VenueAdapter } from "../src/sources/venues.ts";
import { collect } from "../src/watch/collect.ts";
import { measure } from "../src/watch/measure.ts";
import { VenueGate } from "../src/watch/sources.ts";
import type { Asset } from "../src/watch/assets.ts";
import type { CoinRaw } from "../src/watch/types.ts";

const NOW = Date.UTC(2026, 11, 8, 16, 50);
const adapter = (v: string) => EXTRA_VENUES.find((a) => a.venue === v) as VenueAdapter;

// Bodies as each venue returned them from Ample on Dec 8 2026 (trimmed to the fields read).
const LISTED: Record<string, (u: URL) => unknown> = {
  "api.bitget.com": (u) =>
    u.pathname.endsWith("/ticker")
      ? { code: "00000", msg: "success", data: [{ symbol: "BTCUSDT", fundingRate: "0.000064", holdingAmount: "50000", markPrice: "46400" }] }
      : { code: "00000", msg: "success", data: [{ symbol: "BTCUSDT", fundingRate: "0.000064", fundingRateInterval: "8" }] },
  "api.gateio.ws": () => ({ name: "BTC_USDT", funding_rate: "0.0001", funding_interval: 28800, quanto_multiplier: "0.0001", position_size: 1_000_000, mark_price: "46400" }),
  "api-futures.kucoin.com": () => ({ code: "200000", data: { symbol: "XBTUSDTM", fundingFeeRate: 0.0001, fundingRateGranularity: 28_800_000, openInterest: "8000000", multiplier: 0.001, markPrice: 46400 } }),
  "contract.mexc.com": (u) =>
    u.pathname.includes("/funding_rate/")
      ? { success: true, code: 0, data: { symbol: "BTC_USDT", fundingRate: -0.000013, collectCycle: 8 } }
      : u.pathname.endsWith("/detail")
        ? { success: true, code: 0, data: { contractSize: 0.0001 } }
        : { success: true, code: 0, data: { holdVol: 836665886, fairPrice: 46500.5 } },
  "open-api.bingx.com": (u) =>
    u.pathname.endsWith("/premiumIndex") ? { code: 0, msg: "", data: { symbol: "BTC-USDT", lastFundingRate: "0.0001", fundingIntervalHours: 8, markPrice: "46400" } } : { code: 0, msg: "", data: { openInterest: "836102391.2" } },
  "futures.kraken.com": () => ({ result: "success", ticker: { symbol: "PF_XBTUSD", markPrice: 46485.36, openInterest: 2275.2129, fundingRate: 0.647, relativeFundingRate: 0.000013967191666667, suspended: false } }),
  "indexer.dydx.trade": () => ({ markets: { "BTC-USD": { ticker: "BTC-USD", status: "ACTIVE", oraclePrice: "46400", nextFundingRate: "0.0000125", openInterest: "500" } } }),
  "api.hbdm.com": (u) =>
    u.pathname.endsWith("/swap_open_interest")
      ? { status: "ok", data: [{ amount: 1105.613, value: 51369875.6964, contract_code: "BTC-USDT" }] }
      : { status: "ok", data: { data: [{ funding_rate: "-0.000032662819357261", funding_time: "1796745600000" }, { funding_rate: "0.00007", funding_time: "1796716800000" }] } },
  "www.deribit.com": () => ({ jsonrpc: "2.0", result: { instrument_name: "BTC-PERPETUAL", state: "open", open_interest: 900_000_000, mark_price: 46400, funding_8h: 0.0001 } }),
};
// What each venue returned for a contract it doesn't list, with its status.
const MISSING: Record<string, [number, unknown]> = {
  "api.bitget.com": [400, { code: "40034", msg: "Parameter NOPEUSDT does not exist", data: null }],
  "api.gateio.ws": [400, { label: "CONTRACT_NOT_FOUND", message: "error detail not set" }],
  "api-futures.kucoin.com": [200, { msg: "The contract information you requested does not exist.", code: "404000" }],
  "contract.mexc.com": [200, { success: false, code: 1001, message: "Contract does not exist" }],
  "open-api.bingx.com": [200, { code: 109425, msg: "NOPE-USDT not exist", data: {} }],
  "indexer.dydx.trade": [400, { errors: [{ value: "NOPE-USD", msg: "ticker must be a valid ticker (BTC-USD, etc)" }] }],
  "api.hbdm.com": [200, { status: "error", err_code: 1014, err_msg: "This contract doesnt exist." }],
  "www.deribit.com": [400, { jsonrpc: "2.0", error: { message: "instrument_not_found", code: 10020 } }],
  "futures.kraken.com": [200, { result: "success" }],
};

function venueHost(calls: string[] = [], over: (u: URL) => Response | null = () => null) {
  return (async (url: string) => {
    const u = new URL(String(url));
    calls.push(`${u.host}${u.pathname}${u.search}`);
    const o = over(u);
    if (o) return o;
    if (/NOPE/.test(u.pathname + u.search)) {
      const m = MISSING[u.host];
      if (m) return Response.json(m[1], { status: m[0] });
    }
    const l = LISTED[u.host];
    return l ? Response.json(l(u)) : new Response("?", { status: 404 });
  }) as unknown as typeof fetch;
}

describe("extra venues: one reading each, funding annualized by the venue's own interval, OI in USD", () => {
  test("every adapter reads its venue's shape", async () => {
    const f = venueHost();
    const q = Object.fromEntries(await Promise.all(EXTRA_VENUES.map(async (a) => [a.venue, await a.quote("BTC", f)])));
    // 0.000064 per 8h → 7.01% APR; OI 50,000 coins at 46,400
    expect(q.bitget).toEqual({ venue: "bitget", rate: 0.000064, intervalH: 8, apr: 7.01, oiUsd: 2_320_000_000 });
    expect(q.gate).toMatchObject({ intervalH: 8, apr: 10.95, oiUsd: 4_640_000 });
    expect(q.kucoin).toMatchObject({ intervalH: 8, apr: 10.95, oiUsd: 371_200_000 });
    expect(q.mexc).toMatchObject({ intervalH: 8, apr: -1.42, oiUsd: Math.round(836665886 * 0.0001 * 46500.5) });
    expect(q.bingx).toMatchObject({ intervalH: 8, apr: 10.95, oiUsd: 836_102_391 });
    // Kraken settles hourly: relativeFundingRate per hour
    expect(q.kraken).toMatchObject({ intervalH: 1, apr: 12.24, oiUsd: Math.round(2275.2129 * 46485.36) });
    expect(q.dydx).toMatchObject({ intervalH: 1, apr: 10.95, oiUsd: 23_200_000 });
    expect(q.htx).toMatchObject({ intervalH: 8, apr: -3.58, oiUsd: 51_369_876 });
    // Deribit's inverse perp reports OI in USD already
    expect(q.deribit).toMatchObject({ intervalH: 8, apr: 10.95, oiUsd: 900_000_000 });
  });

  test("a contract the venue doesn't list is null, not an error", async () => {
    const f = venueHost();
    for (const a of EXTRA_VENUES) expect(await a.quote("NOPE", f)).toBeNull();
  });

  test("a BingX contract that is offline counts as not listed", async () => {
    const f = venueHost([], (u) => (u.host === "open-api.bingx.com" ? Response.json({ code: 109418, msg: "LIT-USDT is offline currently", data: {} }) : null));
    expect(await adapter("bingx").quote("LIT", f)).toBeNull();
  });

  test("symbols: BTC is XBT on KuCoin and Kraken, kPEPE is plain PEPE, Deribit uses inverse perps for BTC and ETH only", async () => {
    const calls: string[] = [];
    const f = venueHost(calls);
    await adapter("kucoin").quote("BTC", f);
    await adapter("kraken").quote("BTC", f);
    await adapter("deribit").quote("SOL", f).catch(() => null);
    await adapter("gate").quote("kPEPE", f).catch(() => null);
    expect(calls).toContain("api-futures.kucoin.com/api/v1/contracts/XBTUSDTM");
    expect(calls).toContain("futures.kraken.com/derivatives/api/v3/tickers/PF_XBTUSD");
    expect(calls).toContain("www.deribit.com/api/v2/public/ticker?instrument_name=SOL_USDC-PERPETUAL");
    expect(calls).toContain("api.gateio.ws/api/v4/futures/usdt/contracts/PEPE_USDT");
    expect(plainBase("kPEPE")).toBe("PEPE");
    expect(plainBase("KAITO")).toBe("KAITO");
  });

  test("a 403 or 451 throws with the status so the gate can park the venue", async () => {
    const f = venueHost([], (u) => (u.host === "api.bitget.com" ? new Response("blocked", { status: 403 }) : null));
    await expect(adapter("bitget").quote("BTC", f)).rejects.toThrow("api.bitget.com 403");
  });

  test("not-listed coins are skipped for NOT_LISTED_TTL", () => {
    const n = new NotListed();
    n.mark("gate", "XPL", NOW);
    expect(n.skip("gate", "XPL", NOW + NOT_LISTED_TTL_MS - 1)).toBe(true);
    expect(n.skip("gate", "XPL", NOW + NOT_LISTED_TTL_MS)).toBe(false);
    expect(n.skip("bitget", "XPL", NOW)).toBe(false);
  });
});

const BTC: Asset = { symbol: "BTC", class: "crypto", venues: ["breakout"], hl: "BTC", cex: true };
const NOPE: Asset = { symbol: "NOPE", class: "crypto", venues: ["breakout"], hl: "NOPE", cex: true };
const ctx = (name: string) => ({ markPx: "46400", oraclePx: "46400", funding: "0.0000125", openInterest: "1000", dayNtlVlm: "1", prevDayPx: "46400" });

/** Hyperliquid answers, OKX answers its current OI, the extra venues answer as above; the rest 404. */
function fullHost(calls: string[], over: (u: URL) => Response | null = () => null) {
  const venues = venueHost(calls, over);
  return (async (url: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    if (body?.type === "metaAndAssetCtxs") return Response.json([{ universe: [{ name: "BTC" }, { name: "NOPE" }] }, [ctx("BTC"), ctx("NOPE")]]);
    if (body) return Response.json([]);
    const u = new URL(String(url));
    if (u.host === "www.okx.com" && u.pathname.endsWith("/public/open-interest")) return Response.json({ code: "0", msg: "", data: [{ oiUsd: "1450571191.57" }] });
    return venues(url);
  }) as unknown as typeof fetch;
}

describe("collect with the extra venues", () => {
  test("each venue that answers lands in perVenue with its own source; a coin a venue doesn't list is asked once", async () => {
    const calls: string[] = [];
    const notListed = new NotListed();
    const { raws } = await collect([BTC, NOPE], {}, {}, fullHost(calls), NOW, { notListed });
    const btc = raws.find((r) => r.coin === "BTC")!;
    expect(Object.keys(btc.perVenue!).sort()).toEqual(["bingx", "bitget", "deribit", "dydx", "gate", "htx", "kraken", "kucoin", "mexc", "okx"]);
    expect(btc.perVenue!.okx).toEqual({ apr: null, oiUsd: 1450571192 });
    expect(btc.sources!["funding.kraken"]).toEqual({ venue: "kraken", at: new Date(NOW).toISOString() });
    expect(btc.sources!["oi.deribit"]!.venue).toBe("deribit");
    expect(Date.parse(btc.sources!["oi.okx"]!.at) - Date.parse(btc.sources!["oi.deribit"]!.at)).toBe(8 * 3_600_000);
    const nope = raws.find((r) => r.coin === "NOPE")!;
    expect(Object.keys(nope.perVenue ?? {}).filter((v) => v !== "okx")).toEqual([]);
    const extraHost = (c: string) => Object.keys(LISTED).some((h) => c.startsWith(h));
    const nopeCalls = () => calls.filter((c) => extraHost(c) && c.includes("NOPE")).length;
    const before = nopeCalls();
    expect(before).toBeGreaterThan(0);
    await collect([NOPE], {}, {}, fullHost(calls), NOW + 5 * 60_000, { notListed });
    expect(nopeCalls()).toBe(before);
  });

  test("an extra venue that refuses the host is parked like Binance and Bybit", async () => {
    const calls: string[] = [];
    const gate = new VenueGate({ RADAR_BLOCKED_RETRY: "6h" });
    const block = (u: URL) => (u.host === "api.bitget.com" ? new Response("blocked", { status: 403 }) : null);
    const { raws, venues } = await collect([BTC], {}, {}, fullHost(calls, block), NOW, { gate });
    expect(raws[0]!.perVenue!.bitget).toBeUndefined();
    expect(venues.bitget).toStartWith("blocked (403) until");
    const n = calls.filter((c) => c.startsWith("api.bitget.com")).length;
    await collect([BTC], {}, {}, fullHost(calls, block), NOW + 5 * 60_000, { gate });
    expect(calls.filter((c) => c.startsWith("api.bitget.com")).length).toBe(n);
  });
});

describe("measure with the extra venues", () => {
  const raw = (perVenue?: CoinRaw["perVenue"]): CoinRaw => ({
    coin: "BTC",
    mark: 46_400,
    hlOi: 1000,
    hlFundingHourly: 0.0000125,
    bars15m: [],
    bars1h: [],
    funding: { binance: 9, bybit: null, okx: 12 },
    cexOi: null,
    cexOi1h: null,
    longShort: { binanceAccounts: null, binanceTop: null, bybitAccounts: null },
    taker: null,
    liq: null,
    ...(perVenue ? { perVenue } : {}),
  });

  test("others and spreadAll sit beside the four-venue spread, which the trigger keeps reading", () => {
    const s = measure(raw({ kraken: { apr: 30, oiUsd: 100_000_000 }, gate: { apr: -5, oiUsd: null }, okx: { apr: null, oiUsd: 50_000_000 } }), [], [], NOW);
    expect(s.funding.spread).toBe(3); // hl 10.95, binance 9, okx 12
    expect(s.funding.others).toEqual({ kraken: 30, gate: -5 });
    expect(s.funding.spreadAll).toBe(35);
    expect(s.oi.venuesUsd).toEqual({ hyperliquid: 46_400_000, kraken: 100_000_000, okx: 50_000_000 });
    expect(s.oi.totalUsd).toBe(196_400_000);
  });

  test("without extra readings the snapshot has none of the new fields", () => {
    const s = measure(raw(), [], [], NOW);
    expect(s.funding.others).toBeUndefined();
    expect(s.oi.venuesUsd).toBeUndefined();
  });
});
