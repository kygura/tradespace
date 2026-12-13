import { describe, expect, test } from "bun:test";
import { okxCandles1h, type VolBar } from "../src/sources/okx.ts";
import { collect } from "../src/watch/collect.ts";
import { measure } from "../src/watch/measure.ts";
import { decideFlow, SpotPerpCache, spotPerpBrief, spotPerpFlow, volumeZ6h, FLOW_SOURCE } from "../src/watch/spot-perp.ts";
import { measuredRegime, trapOf } from "../src/watch/trap.ts";
import type { Asset } from "../src/watch/assets.ts";
import type { Bar } from "../src/types.ts";
import type { CoinRaw } from "../src/watch/types.ts";

const H = 3_600_000;
const NOW = Date.UTC(2026, 11, 8, 16, 2);
const HOUR = Math.floor(NOW / H) * H;

/** 1h volume bars from `hours` ago up to the bar still open (the one opened at HOUR), usd from `vol(i)` (i = hours back
 * from the last closed bar, 0 = last closed). */
function volBars(vol: (i: number) => number, hours = 200): VolBar[] {
  return Array.from({ length: hours }, (_, k) => {
    const t = HOUR - (hours - 1 - k) * H;
    const i = Math.round((HOUR - H - t) / H);
    return { t, usd: vol(i) };
  });
}
/** A wavy baseline: 6h sums differ window to window, so the MAD is not zero. */
const base = (i: number) => 1e6 * (1 + 0.3 * Math.sin(i / 5));

function refZ(vol: (i: number) => number): number {
  const sum = (k: number) => Array.from({ length: 6 }, (_, j) => vol(k * 6 + j)).reduce((a, b) => a + b, 0);
  const hist = Array.from({ length: 27 }, (_, k) => Math.log1p(sum(k + 1)));
  const med = (xs: number[]) => {
    const s = [...xs].sort((a, b) => a - b);
    return s.length % 2 ? s[s.length >> 1]! : (s[s.length / 2 - 1]! + s[s.length / 2]!) / 2;
  };
  const m = med(hist);
  const sigma = Math.max(0.5, med(hist.map((x) => Math.abs(x - m))) * 1.4826);
  return (Math.log1p(sum(0)) - m) / sigma;
}

describe("volume z6h", () => {
  test("the last six closed hours against the non-overlapping 6h sums of the 7 days before, robust and floored", () => {
    const hot = (i: number) => (i < 6 ? 5 : 1) * base(i);
    const z = volumeZ6h(volBars(hot), NOW);
    expect(z.usd).toBe(Math.round([0, 1, 2, 3, 4, 5].reduce((a, i) => a + hot(i), 0)));
    expect(z.z).toBeCloseTo(refZ(hot), 2);
    expect(z.z!).toBeGreaterThan(2);
    // The bar still open is not read: a huge open bar changes nothing.
    const withOpen = volBars(hot).map((b) => (b.t === HOUR ? { ...b, usd: 1e12 } : b));
    expect(volumeZ6h(withOpen, NOW)).toEqual(z);
  });

  test("a missing hour in the window, or under 20 history windows, gives null, never 0", () => {
    const gap = volBars(base).filter((b) => b.t !== HOUR - 3 * H);
    expect(volumeZ6h(gap, NOW)).toEqual({ usd: null, z: null });
    const short = volumeZ6h(volBars(base, 100), NOW);
    expect(short.usd).not.toBeNull();
    expect(short.z).toBeNull();
    expect(volumeZ6h(null, NOW)).toEqual({ usd: null, z: null });
  });
});

describe("spot-led vs perp-led decision", () => {
  test.each([
    // priceZ, spotZ, perpZ → flow, degraded, direction
    [2.5, 2, 0.5, "spot_led", false, "up"],
    [2.5, 0.2, 1.5, "perp_led", false, "up"],
    [-2.5, 2, 0.5, "spot_led", false, "down"],
    [-2.5, 0.2, 1.5, "perp_led", false, "down"],
    [2, 1, 0, "spot_led", false, "up"],
    [-2, 0, 1, "perp_led", false, "down"],
    [1.9, 3, 0, null, false, "up"],
    [-1.9, 0, 3, null, false, "down"],
    [3, 1, 0.5, null, false, "up"],
    [-3, 0.5, 1, null, false, "down"],
    [null, 3, 0, "spot_led", true, null],
    [3, null, 0, null, true, "up"],
    [1, null, 0, null, false, "up"],
  ] as const)("price z %p, spot z %p, perp z %p → %p (degraded %p, %p)", (pz, sz, qz, flow, degraded, direction) => {
    const d = decideFlow(pz, sz, qz);
    expect(d.flow).toBe(flow);
    expect(d.degraded).toBe(degraded);
    expect(d.direction).toBe(direction);
  });

  test("end to end on series: a rally on spot volume reads spot_led, the same on perp volume perp_led; numbers and source carried", () => {
    const hot = (i: number) => (i < 6 ? 5 : 1) * base(i);
    const raw = (spot: (i: number) => number, perp: (i: number) => number) => ({ spot: volBars(spot), perp: volBars(perp), at: new Date(NOW).toISOString() });
    const s = spotPerpFlow(raw(hot, base), { z: 2.4, pct: 3.1 }, NOW)!;
    expect(s.flow).toBe("spot_led");
    expect(s.direction).toBe("up");
    expect(s.source).toBe(FLOW_SOURCE);
    expect(s.gap).toBeCloseTo(refZ(hot) - refZ(base), 1);
    expect(s.pricePct6h).toBe(3.1);
    const p = spotPerpFlow(raw(base, hot), { z: -2.4, pct: -3.1 }, NOW)!;
    expect(p.flow).toBe("perp_led");
    expect(p.direction).toBe("down");
    expect(spotPerpBrief(p)).toMatchObject({ flow: "perp_led", source: FLOW_SOURCE });
    expect(spotPerpBrief(spotPerpFlow(raw(base, base), { z: 2.4, pct: 3 }, NOW))).toBeNull();
  });

  test("a market OKX does not list gives null, not an error", () => {
    expect(spotPerpFlow({ spot: null, perp: volBars(base), at: "" }, { z: 3, pct: 4 }, NOW)).toBeNull();
    expect(spotPerpFlow({ spot: volBars(base), perp: null, at: "" }, { z: 3, pct: 4 }, NOW)).toBeNull();
    expect(spotPerpFlow(null, { z: 3, pct: 4 }, NOW)).toBeNull();
  });
});

const candleRows = (n: number) => Array.from({ length: n }, (_, k) => {
  const t = HOUR - k * H; // newest first, as OKX sends them
  return [String(t), "1", "1", "1", "1", "10", "10", String(1e6 + k), k === 0 ? "0" : "1"];
});

describe("OKX candles", () => {
  test("parses quote volume oldest first; an unknown instrument is null on a 200 or a 400; a 451 throws for the venue gate", async () => {
    const ok = (async () => Response.json({ code: "0", msg: "", data: candleRows(3) })) as unknown as typeof fetch;
    expect(await okxCandles1h("BTC-USDT", ok)).toEqual([
      { t: HOUR - 2 * H, usd: 1e6 + 2 },
      { t: HOUR - H, usd: 1e6 + 1 },
      { t: HOUR, usd: 1e6 },
    ]);
    const missing200 = (async () => Response.json({ code: "51001", msg: "Instrument ID doesn't exist", data: [] })) as unknown as typeof fetch;
    const missing400 = (async () => Response.json({ code: "51001", msg: "Instrument ID does not exist", data: [] }, { status: 400 })) as unknown as typeof fetch;
    expect(await okxCandles1h("XPL-USDT", missing200)).toBeNull();
    expect(await okxCandles1h("XPL-USDT", missing400)).toBeNull();
    const geo = (async () => new Response("restricted", { status: 451 })) as unknown as typeof fetch;
    await expect(okxCandles1h("BTC-USDT", geo)).rejects.toThrow("451");
  });
});

describe("hourly cache", () => {
  test("one fetch of each market per coin per hour; a market not listed is held as null; a failure is retried next tick", async () => {
    const calls: string[] = [];
    let fail = false;
    const f = (async (url: string) => {
      const inst = new URL(url).searchParams.get("instId")!;
      calls.push(inst);
      if (fail) throw new Error("timeout");
      if (inst === "ZEC-USDT") return Response.json({ code: "51001", msg: "Instrument ID doesn't exist", data: [] });
      return Response.json({ code: "0", msg: "", data: candleRows(5) });
    }) as unknown as typeof fetch;
    const cache = new SpotPerpCache(f);
    const a = await cache.get("BTC", NOW);
    await cache.get("BTC", NOW + 5 * 60_000);
    await cache.get("BTC", HOUR + H - 1);
    expect(calls).toEqual(["BTC-USDT", "BTC-USDT-SWAP"]);
    expect(a.spot?.length).toBe(5);
    const z = await cache.get("ZEC", NOW);
    expect(z.spot).toBeNull();
    expect(z.perp?.length).toBe(5);
    await cache.get("ZEC", NOW + 60_000);
    expect(calls.filter((c) => c.startsWith("ZEC"))).toHaveLength(2);
    // The next hour fetches again; a failed fetch is not cached.
    fail = true;
    await expect(cache.get("BTC", HOUR + H)).rejects.toThrow("timeout");
    fail = false;
    await cache.get("BTC", HOUR + H + 5 * 60_000);
    expect(calls.filter((c) => c === "BTC-USDT")).toHaveLength(3);
    expect(cache.peek("BTC", HOUR + H + 6 * 60_000)?.spot?.length).toBe(5);
  });
});

/** 1h bars ending at the bar still open at NOW: flat, then a step up over the last six closed hours. */
function priceBars(stepPct: number, days = 40): Bar[] {
  const n = days * 24;
  return Array.from({ length: n }, (_, k) => {
    const t = HOUR - (n - 1 - k) * H;
    const back = Math.round((HOUR - H - t) / H);
    const wiggle = 1 + 0.002 * Math.sin(k / 3);
    const c = 100 * wiggle * (back < 6 ? 1 + (stepPct / 100) * ((6 - back) / 6) : 1);
    return { t, o: c, h: c * 1.001, l: c * 0.999, c, v: 10 };
  });
}

describe("trap regime: measured flow in place of the spot-led proxy", () => {
  const m = (flow: "spot_led" | "perp_led" | null, direction: "up" | "down", degraded = false) =>
    ({ flow, degraded, direction, priceZ6h: 2.5, pricePct6h: 3, spotZ6h: 2, perpZ6h: 0, gap: 2, spotUsd6h: 1, perpUsd6h: 1, source: FLOW_SOURCE, priceSource: "x", at: "", note: "" }) as const;

  test("the proxy label gives way to a measured lead in the move's direction, both ways; otherwise it stays, marked a proxy", () => {
    expect(measuredRegime("spot_led_rally", "up", m("spot_led", "up"))).toEqual({ regime: "spot_led_rally", basis: "measured" });
    expect(measuredRegime("spot_led_rally", "up", m("perp_led", "up"))).toEqual({ regime: "perp_led_rally", basis: "measured" });
    expect(measuredRegime("spot_led_selloff", "down", m("spot_led", "down"))).toEqual({ regime: "spot_led_selloff", basis: "measured" });
    expect(measuredRegime("spot_led_selloff", "down", m("perp_led", "down"))).toEqual({ regime: "perp_led_selloff", basis: "measured" });
    expect(measuredRegime("spot_led_rally", "up", m("perp_led", "down"))).toEqual({ regime: "spot_led_rally", basis: "proxy" });
    expect(measuredRegime("spot_led_rally", "up", m("perp_led", "up", true))).toEqual({ regime: "spot_led_rally", basis: "proxy" });
    expect(measuredRegime("spot_led_rally", "up", m(null, "up"))).toEqual({ regime: "spot_led_rally", basis: "proxy" });
    expect(measuredRegime("spot_led_rally", "up", null)).toEqual({ regime: "spot_led_rally", basis: "proxy" });
    expect(measuredRegime("new_longs", "up", m("perp_led", "up"))).toEqual({ regime: "new_longs", basis: "oi" });
  });

  test("trapOf carries the basis and says so in the OI vs price reason", () => {
    const bars = priceBars(4, 3);
    const mark = bars.at(-1)!.c;
    const proxy = trapOf({ bars1h: bars, mark, now: NOW, oiChangePct: 0.5 })!;
    expect(proxy.regime).toBe("spot_led_rally");
    expect(proxy.regimeBasis).toBe("proxy");
    expect(proxy.components.find((c) => c.name === "OI vs price")!.note).toContain("proxy");
    const meas = trapOf({ bars1h: bars, mark, now: NOW, oiChangePct: 0.5, spotPerp: m("perp_led", "up") })!;
    expect(meas.regime).toBe("perp_led_rally");
    expect(meas.regimeBasis).toBe("measured");
    expect(meas.score).toBe(proxy.score);
  });
});

describe("in the watch", () => {
  test("measure puts the flow on the snapshot from the watch's own 6h price z and the trap uses it; without the raw it is absent", () => {
    const bars1h = priceBars(4);
    const mark = bars1h.at(-1)!.c;
    const hot = (i: number) => (i < 6 ? 5 : 1) * base(i);
    const raw: CoinRaw = {
      coin: "BTC", mark, hlOi: 0, hlFundingHourly: 0.00001, bars15m: [], bars1h,
      funding: { binance: null, bybit: null, okx: null }, cexOi: null, cexOi1h: null,
      longShort: { binanceAccounts: null, binanceTop: null, bybitAccounts: null }, taker: null, liq: null,
      spotPerp: { spot: volBars(base), perp: volBars(hot), at: new Date(NOW).toISOString() },
    };
    const s = measure(raw, [], [], NOW);
    expect(s.spotPerp?.priceZ6h!).toBeGreaterThanOrEqual(2);
    expect(s.spotPerp?.flow).toBe("perp_led");
    expect(s.spotPerp?.direction).toBe("up");
    expect(s.trap?.regime).toBe("perp_led_rally");
    expect(s.trap?.regimeBasis).toBe("measured");
    const none = measure({ ...raw, spotPerp: undefined }, [], [], NOW);
    expect("spotPerp" in none).toBe(false);
    expect(none.trap?.regimeBasis).toBe("proxy");
  });

  test("collect fetches OKX's candles for a core coin once an hour, stamps them, and skips coins outside the core", async () => {
    const calls: string[] = [];
    const ctx = { markPx: "100", oraclePx: "100", funding: "0.00001", openInterest: "1000", dayNtlVlm: "1", prevDayPx: "100" };
    const f = (async (url: string, init?: RequestInit) => {
      const u = new URL(String(url));
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      if (body?.type === "metaAndAssetCtxs") return Response.json([{ universe: [{ name: "BTC", maxLeverage: 40 }, { name: "DOGE", maxLeverage: 10 }] }, [ctx, ctx]]);
      if (body?.type === "candleSnapshot") return Response.json([{ t: HOUR - H, o: "100", h: "100", l: "100", c: "100", v: "1" }]);
      if (body?.type === "fundingHistory") return Response.json([]);
      if (u.pathname.endsWith("/market/candles")) {
        calls.push(u.searchParams.get("instId")!);
        return Response.json({ code: "0", msg: "", data: candleRows(10) });
      }
      return new Response("?", { status: 404 });
    }) as unknown as typeof fetch;
    const asset = (s: string): Asset => ({ symbol: s, class: "crypto", venues: [], hl: s, cex: true });
    const spotPerp = new SpotPerpCache();
    const { raws, venues } = await collect([asset("BTC"), asset("DOGE")], {}, {}, f, NOW, { spotPerp });
    await collect([asset("BTC"), asset("DOGE")], {}, {}, f, NOW + 5 * 60_000, { spotPerp });
    expect(calls).toEqual(["BTC-USDT", "BTC-USDT-SWAP"]);
    expect(venues["okx:candles"]).toBe("ok");
    const btc = raws.find((r) => r.coin === "BTC")!;
    expect(btc.spotPerp?.spot?.length).toBe(10);
    expect(btc.sources?.["volume.spot"]).toEqual({ venue: "okx", at: new Date(NOW).toISOString() });
    expect(raws.find((r) => r.coin === "DOGE")!.spotPerp).toBeUndefined();
    // Without the cache nothing is fetched.
    calls.length = 0;
    await collect([asset("BTC")], {}, {}, f, NOW, {});
    expect(calls).toEqual([]);
  });
});
