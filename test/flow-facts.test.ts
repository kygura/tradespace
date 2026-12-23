// Three watch facts ported from hypertrade: the oi_flush side on oi_drop (extremes/detect.ts), negative_funding_oi_build
// and its long mirror as a snapshot fact (intel/flows.ts), and the priced-in check (intel/pricedIn.ts) on narrative tags
// and wire shock headlines. Facts only: none fires or wakes anything by itself. No network.
import { describe, expect, test } from "bun:test";
import type { Bar, OiPoint } from "../src/types.ts";
import { oiChangeZ24h } from "../src/watch/measure.ts";
import { tagEvent, type Narrative } from "../src/watch/narratives.ts";
import { firstSeenOf, pricedInLookup, pricedInSince, pricedInText } from "../src/watch/priced-in.ts";
import { fundingOiBuild, HL_BASE_APR } from "../src/watch/trap.ts";
import { coinCandidates, oiFlushSide } from "../src/watch/triggers.ts";
import { emptyWatchState, type CoinSnapshot, type RadarEvent } from "../src/watch/types.ts";
import { emptyWire, namedCoins, wireItems, type FeedItem } from "../src/watch/wire.ts";

const M = 60_000;
const H = 60 * M;
const NOW = Date.UTC(2026, 11, 10, 12, 20);

const snap = (over: Partial<CoinSnapshot> = {}): CoinSnapshot => ({
  coin: "ETH",
  t: new Date(NOW).toISOString(),
  mark: 3_000,
  chg: { m15: 0, h1: -2, h4: 3, h24: 0 },
  atrPct: { h1: 1, d1: 4 },
  z: { m15: 0, h1: 0 },
  funding: { hl: 5, binance: null, bybit: null, okx: null, spread: null },
  oi: { hlCoins: 1_000, hlUsd: 3e6, hl: { h1: -6, h4: -6, h24: null }, cex: null, h1: -6, h4: -6, h24: null },
  oiZ: { h1: -4, h4: -4, h24: null },
  longShort: { binanceAccounts: null, binanceTop: null, bybitAccounts: null },
  takerBuyPct: { h1: null, h4: null },
  liq: null,
  clusters: { estimated: null },
  zones: [],
  sweeps: [],
  levelSweep: null,
  ...over,
});

describe("oi_drop names the side it flushed", () => {
  test("price down flushed longs, price up flushed shorts, symmetric", () => {
    const ev = coinCandidates(snap(), {}, emptyWatchState()).filter((e) => e.kind === "oi_drop");
    const h1 = ev.find((e) => e.facts.window === "1h")!;
    const h4 = ev.find((e) => e.facts.window === "4h")!;
    expect(h1.facts).toMatchObject({ flushed: "long", pricePct: -2 });
    expect(h1.text).toContain("price -2.0%: longs flushed");
    expect(h4.facts).toMatchObject({ flushed: "short", pricePct: 3 });
    expect(h4.text).toContain("shorts flushed");
    expect(oiFlushSide(-2, 1, 1).side).toBe("long");
    expect(oiFlushSide(2, 1, 1).side).toBe("short");
  });
  test("a move inside the flat band, or no price, names no side and never reads as 0", () => {
    // 0.5 × 1% ATR × √4 = 1%: a 0.8% move over 4h is flat.
    expect(oiFlushSide(0.8, 1, 4)).toEqual({ side: null, pricePct: 0.8, flatBelowPct: 1 });
    expect(oiFlushSide(-0.4, 1, 1).side).toBeNull();
    expect(oiFlushSide(0.1, null, 1).side).toBe("short");
    const ev = coinCandidates(snap({ chg: { m15: null, h1: null, h4: null, h24: null } }), {}, emptyWatchState()).find((e) => e.kind === "oi_drop")!;
    expect(ev.facts).toMatchObject({ flushed: null, pricePct: null });
    expect(ev.text).toContain("price n/a");
    expect(ev.side).toBeUndefined();
  });
});

describe("funding and OI build", () => {
  const base = { oiPct24h: 6, oiZ24h: 1.4, pricePct24h: 0.5, priceZ24h: 0.2 };
  test("negative funding with an OI build and price not falling: shorts paying and adding", () => {
    expect(fundingOiBuild({ fundingApr: -8, ...base })).toMatchObject({ label: "negative_funding_oi_build", crowd: "short", degraded: false });
    // Price falling hard: shorts are being paid by the tape, no squeeze precondition.
    expect(fundingOiBuild({ fundingApr: -8, ...base, priceZ24h: -0.8 })).toBeNull();
    expect(fundingOiBuild({ fundingApr: -8, ...base, oiZ24h: 0.6 })).toBeNull();
  });
  test("the long mirror, symmetric around HL's interest leg", () => {
    expect(HL_BASE_APR).toBeCloseTo(10.95, 2);
    expect(fundingOiBuild({ fundingApr: 25, ...base, priceZ24h: -0.2 })).toMatchObject({ label: "positive_funding_oi_build", crowd: "long" });
    expect(fundingOiBuild({ fundingApr: 25, ...base, priceZ24h: 0.8 })).toBeNull();
    // At the interest leg itself (no premium) nobody is paying up.
    expect(fundingOiBuild({ fundingApr: 11, ...base })).toBeNull();
    expect(fundingOiBuild({ fundingApr: 5, ...base })).toBeNull();
  });
  test("an unread leg is degraded, never a false negative", () => {
    expect(fundingOiBuild({ fundingApr: -8, ...base, oiZ24h: null })).toMatchObject({ degraded: true, oiZ24h: null });
  });
  test("OI 24h z from hourly samples: a build stands out against a quiet week", () => {
    const t0 = Date.UTC(2026, 11, 3, 0);
    const pts: OiPoint[] = Array.from({ length: 168 }, (_, i) => ({ t: t0 + i * H, oi: 1_000 * (1 + 0.002 * Math.sin(i)) }));
    pts.push({ t: t0 + 168 * H, oi: 1_100 });
    expect(oiChangeZ24h(pts)!).toBeGreaterThan(3);
    expect(oiChangeZ24h(pts.slice(0, 30))).toBeNull();
    expect(oiChangeZ24h(null)).toBeNull();
  });
});

describe("priced-in", () => {
  const t0 = Date.UTC(2026, 11, 8, 0);
  const bars: Bar[] = Array.from({ length: 60 }, (_, i) => ({ t: t0 + i * H, o: 100 + i, h: 101 + i, l: 99 + i, c: 101 + i, v: 1 }));
  const seen = t0 + 10 * H + 25 * M; // inside the bar opening at 110
  test("from the open of the bar containing first-seen to now", () => {
    const ring: OiPoint[] = [{ t: t0 + 10 * H + 5 * M, oi: 200 }, { t: NOW, oi: 180 }];
    const p = pricedInSince({ bars1h: bars, mark: 121, oi: [ring], firstSeen: seen, now: NOW })!;
    expect(p).toEqual({ pricePct: 10, oiPct: -10, since: new Date(t0 + 10 * H).toISOString() });
    expect(pricedInText(p)).toBe("already +10.0%, OI −10%");
  });
  test("OI falls back to the hourly samples, then null; bars that do not reach back give null", () => {
    const ring: OiPoint[] = [{ t: NOW - H, oi: 150 }, { t: NOW, oi: 150 }];
    const hourly: OiPoint[] = [{ t: t0 + 10 * H, oi: 100 }];
    expect(pricedInSince({ bars1h: bars, mark: 121, oi: [ring, hourly], firstSeen: seen, now: NOW })!.oiPct).toBe(50);
    expect(pricedInSince({ bars1h: bars, mark: 121, oi: [ring], firstSeen: seen, now: NOW })!.oiPct).toBeNull();
    expect(pricedInSince({ bars1h: bars, mark: 121, oi: [ring], firstSeen: t0 - 5 * H, now: NOW })).toBeNull();
    expect(pricedInSince({ bars1h: bars, mark: 121, oi: [ring], firstSeen: NOW + H, now: NOW })).toBeNull();
  });
  test("narrative tags carry first-seen and priced-in on the event's coin", () => {
    const n: Narrative = { slug: "etf", title: "ETF", status: "open", outcome: "", odds: 0.7, assets: [{ symbol: "ETH", ifYes: "up" }], tells: [], history: [{ at: new Date(seen + H).toISOString(), note: "later" }, { at: new Date(seen).toISOString(), note: "added" }] };
    expect(firstSeenOf(n.history)).toBe(seen);
    const lookup = pricedInLookup([{ coin: "ETH", bars1h: bars, mark: 121 }], { ETH: [{ t: NOW, oi: 1 }] }, undefined, NOW);
    const e = { id: "x", t: "", coin: "ETH", kind: "move_2sigma", severity: "medium", text: "", facts: { z: 4 } } as RadarEvent;
    const tag = tagEvent(e, [n], lookup).narratives[0]!;
    expect(tag.firstSeen).toBe(new Date(seen).toISOString());
    expect(tag.pricedIn).toMatchObject({ pricePct: 10, oiPct: null });
    // Without a lookup the tag is as before.
    expect("pricedIn" in tagEvent(e, [n]).narratives[0]!).toBe(false);
  });
  test("wire headlines carry priced-in on BTC and on each watched coin they name", () => {
    expect(namedCoins("Solana halts trading as SOL outage spreads; ETH unaffected", ["BTC", "ETH", "SOL", "OP"])).toEqual(["ETH", "SOL"]);
    expect(namedCoins("SOLAR firm hacked", ["SOL"])).toEqual([]);
    const recent: Bar[] = [10, 11, 12].map((h) => ({ t: Date.UTC(2026, 11, 10, h), o: 100, h: 101, l: 99, c: 100, v: 1 }));
    const lookup = pricedInLookup([{ coin: "BTC", bars1h: recent, mark: 98 }, { coin: "ETH", bars1h: recent, mark: 100 }, { coin: "SOL", bars1h: bars, mark: 121 }], {}, undefined, NOW);
    const s1 = wireItems([], emptyWire(), NOW - 10 * M).state;
    const fresh: FeedItem = { title: "SOL outage: chain halts trading", source: "a", at: NOW - 5 * M };
    const item = wireItems([fresh], s1, NOW, { lookup, coins: ["BTC", "ETH", "SOL"], market: "BTC" }).items[0]!;
    const h = ((item.payload as { detail: unknown }).detail as { headlines: Array<{ pricedIn: Record<string, unknown> }> }).headlines[0]!;
    expect(Object.keys(h.pricedIn).sort()).toEqual(["BTC", "SOL"]);
    expect(h.pricedIn.BTC).toEqual({ pricePct: -2, oiPct: null, since: new Date(Date.UTC(2026, 11, 10, 12)).toISOString() });
    // SOL's bars stop before the headline's hour: not covered, so null rather than 0.
    expect(h.pricedIn.SOL).toBeNull();
  });
});
