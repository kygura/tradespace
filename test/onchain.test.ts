// The on-chain listener (src/onchain/, docs/onchain.md): trade folding, the relative size gate, the detectors and
// exclusions, long and short alike, the grading, the record-only path through the signal queue, the early LTF rewrite
// hook, and one candidate end to end through the listener with a fake Hyperliquid.
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryKv } from "../src/journal/store.ts";
import { dueKeys, earlyKey, readFrames, writeFrame } from "../src/desk/frames.ts";
import { SizeHist, TakerFolder, takerOf, type WsTrade } from "../src/onchain/aggregate.ts";
import { DEFAULT_ONCHAIN, onchainMode, parseOnchainConfig, type OnchainConfig } from "../src/onchain/config.ts";
import { clusterOf, evaluate, excluded, usCashOpen, type Candidate, type Enrichment, type Fill, type Market } from "../src/onchain/detect.ts";
import { OnchainListener, WeightBudget } from "../src/onchain/listener.ts";
import { resolve, stats, type Alert } from "../src/onchain/outcome.ts";
import { ALERTS_KEY, STATS_KEY, alertItem, earlyLtf, publishAlerts } from "../src/onchain/store.ts";
import { listSignals, readQueue } from "../src/watch/queue.ts";
import { queueWake, wakeConfig } from "../src/watch/wake.ts";

const M = 60_000;
const H = 60 * M;
const NOW = Date.UTC(2026, 11, 8, 3, 0, 0); // 03:00 UTC Tuesday: US cash session closed
const A = "0x7d6b74d250999e389111b5b8c3e8bd9070e9fc16";
const B = "0x0638809cdb824219e34a4418e175561f80919d88";
const cfg: OnchainConfig = structuredClone(DEFAULT_ONCHAIN);

const tr = (over: Partial<WsTrade>): WsTrade => ({ coin: "BTC", side: "B", px: "90000", sz: "1", time: NOW, hash: "0xh", users: [B, A], ...over });

describe("trades into taker orders", () => {
  test("the aggressor is the buyer on B and the seller on A", () => {
    expect(takerOf(tr({ side: "B" }))).toEqual({ taker: B, side: "long" });
    expect(takerOf(tr({ side: "A" }))).toEqual({ taker: A, side: "short" });
  });
  test("fills of one hash and one taker are one order; a different taker on the same hash is another", () => {
    const f = new TakerFolder();
    // The shape seen live on xyz:NVDA: one hash, two fills, two different takers.
    f.add([tr({ coin: "xyz:NVDA", side: "B", px: "130.08", sz: "100" }), tr({ coin: "xyz:NVDA", side: "B", px: "130.10", sz: "100" }), tr({ coin: "xyz:NVDA", side: "A", px: "130.07", sz: "2" })], NOW);
    expect(f.flush(NOW + 500)).toEqual([]);
    const out = f.flush(NOW + 3000).sort((a, z) => z.notional - a.notional);
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({ taker: B, side: "long", fills: 2 });
    expect(out[0]!.notional).toBeCloseTo(26018, 0);
    expect(out[0]!.px).toBeCloseTo(130.09, 2);
    expect(out[1]).toMatchObject({ taker: A, side: "short", fills: 1 });
  });
});

describe("the size gate is the coin's own distribution", () => {
  test("p99.9 sits at the tail, within a bin's width", () => {
    const h = new SizeHist();
    for (let i = 0; i < 9990; i++) h.add("BTC", 10_000 + (i % 100) * 100, NOW - (i % 48) * H);
    for (let i = 0; i < 10; i++) h.add("BTC", 2_000_000, NOW - i * H);
    const q = h.quantile("BTC", 0.999, NOW, 7 * 24 * H);
    expect(q.n).toBe(10_000);
    expect(q.value!).toBeGreaterThan(19_000);
    expect(q.value!).toBeLessThan(25_000);
    expect(h.quantile("BTC", 0.9999, NOW, 7 * 24 * H).value!).toBeGreaterThan(1_900_000);
  });
  test("hours older than a day fold into days and still count; hours past the window drop", () => {
    const h = new SizeHist();
    for (let d = 0; d < 9; d++) for (let i = 0; i < 24; i++) h.add("ETH", 5000, NOW - d * 24 * H - i * H);
    const before = h.quantile("ETH", 0.5, NOW, 7 * 24 * H).n;
    h.prune(NOW, 7 * 24 * H);
    expect(h.state.ETH!.filter((x) => x.d).length).toBeLessThanOrEqual(8);
    expect(h.state.ETH!.filter((x) => !x.d).length).toBeLessThanOrEqual(25);
    expect(h.quantile("ETH", 0.5, NOW, 7 * 24 * H).n).toBeGreaterThanOrEqual(before - 48);
  });
  test("a quiet hour reads against the median hour", () => {
    const h = new SizeHist();
    for (let i = 1; i <= 12; i++) h.add("SOL", 1_000_000, NOW - i * H);
    h.add("SOL", 100_000, NOW);
    expect(h.hourVsMedian("SOL", NOW, 7 * 24 * H)).toEqual({ hour: 100_000, median: 1_000_000 });
  });
});

const fill = (over: Partial<Fill>): Fill => ({ coin: "BTC", dir: "Open Long", px: 90_000, sz: 10, time: NOW - 5 * M, side: "B", ...over });
const enr = (over: Partial<Enrichment> = {}): Enrichment => ({
  role: "user",
  master: null,
  position: { szi: 20, entryPx: 90_000, positionValue: 1_800_000, leverage: 20, liquidationPx: 86_000 },
  accountValue: 120_000,
  fills: [fill({}), fill({ time: NOW - 6 * M }), ...Array.from({ length: 60 }, (_, i) => fill({ coin: "ETH", px: 3000, sz: 1, time: NOW - 5 * 86_400_000 + i * M }))],
  capped: false,
  firstLedgerAt: null,
  inflows: [],
  ...over,
});
const mkt = (over: Partial<Market> = {}): Market => ({ oi: 30_000, mark: 90_000, hip3: false, range1h: 600, usOpen: true, eventNear: false, ...over });
const cand = (over: Partial<Candidate> = {}): Candidate => ({ coin: "BTC", address: A, side: "long", flow: 1_800_000, t: NOW - 5 * M, px: 90_000, gate: 500_000, ...over });
const none = new Set<string>();

describe("detectors", () => {
  test("whale_open needs an opening position on the order's side, big against open interest", () => {
    // 1.8M of 2.7B OI is 0.067%: under the 0.5% gate.
    expect(evaluate(cand(), enr(), mkt({ oi: 30_000 }), cfg, none, NOW)).toBeNull();
    const v = evaluate(cand(), enr(), mkt({ oi: 2_000 }), cfg, none, NOW)!;
    expect(v.checks).toContain("whale_open");
    expect(v.facts.oiShare).toBeCloseTo(0.01, 3);
    // Closing fills are not an open: nothing to record.
    expect(evaluate(cand(), enr({ fills: [fill({ dir: "Close Short" }), fill({ dir: "Close Short", time: NOW - 6 * M })] }), mkt({ oi: 2_000 }), cfg, none, NOW)).toBeNull();
    // The position on the other side: nothing.
    expect(evaluate(cand({ side: "short" }), enr(), mkt({ oi: 2_000 }), cfg, none, NOW)).toBeNull();
  });
  test("shorts are read the same way as longs", () => {
    const shortFills = [fill({ dir: "Open Short", side: "A" }), fill({ dir: "Long > Short", side: "A", time: NOW - 6 * M })];
    const v = evaluate(cand({ side: "short" }), enr({ position: { szi: -20, entryPx: 90_000, positionValue: 1_800_000, leverage: 20, liquidationPx: 94_000 }, fills: [...shortFills, ...enr().fills.slice(2)] }), mkt({ oi: 2_000 }), cfg, none, NOW)!;
    expect(v.checks.slice(0, 2)).toEqual(["whale_open", "lev_conviction"]);
  });
  test("leverage, a near liquidation, a fresh wallet and money in just before each add a step", () => {
    const v = evaluate(cand(), enr({ fills: [fill({}), fill({ time: NOW - 6 * M })], inflows: [{ time: NOW - 30 * M, usd: 100_000, from: "0xfunder" }] }), mkt({ oi: 2_000, mark: 87_000 }), cfg, none, NOW)!;
    // lev 15x of account; liq 1000 away against a 600 1h range (2 ranges = 1200); 2 fills in 7d; 100k in vs 90k margin.
    expect(v.checks).toEqual(["whale_open", "lev_conviction", "fresh_wallet", "deposit_then_open"]);
    expect(v.facts).toMatchObject({ liqNear: true, freshWhy: "few fills", inflowUsd: 100_000, funder: "0xfunder" });
    expect(v.severity).toBe("high");
  });
  test("whale_open alone is low; one other check is medium", () => {
    const quiet = enr({ accountValue: 1_000_000, fills: [...enr().fills, fill({ time: NOW - 2 * 86_400_000 })] });
    expect(evaluate(cand(), quiet, mkt({ oi: 2_000 }), cfg, none, NOW)).toMatchObject({ checks: ["whale_open"], severity: "low" });
    expect(evaluate(cand(), { ...quiet, accountValue: 120_000 }, mkt({ oi: 2_000, mark: 95_000 }), cfg, none, NOW)).toMatchObject({ checks: ["whale_open", "lev_conviction"], severity: "medium" });
  });
  test("a HIP-3 market outside US cash hours, with an event near, adds two steps", () => {
    const fills = [fill({ coin: "xyz:NVDA", px: 130, sz: 10_000 }), fill({ coin: "xyz:NVDA", px: 130, sz: 5000, time: NOW - 6 * M })];
    const old = Array.from({ length: 60 }, (_, i) => fill({ coin: "xyz:NVDA", px: 125, sz: 1, time: NOW - 5 * 86_400_000 + i * M }));
    const e = enr({ position: { szi: 15_000, entryPx: 130, positionValue: 1_950_000, leverage: 5, liquidationPx: 100 }, accountValue: 1_000_000, fills: [...fills, ...old] });
    const v = evaluate(cand({ coin: "xyz:NVDA", px: 130 }), e, mkt({ oi: 100_000, mark: 130, hip3: true, usOpen: false, eventNear: true }), cfg, none, NOW)!;
    expect(v.checks).toEqual(["whale_open", "hip3_offhours"]);
    expect(v.facts.eventNear).toBe(true);
    expect(v.severity).toBe("high");
    expect(usCashOpen(NOW)).toBe(false);
    expect(usCashOpen(Date.UTC(2026, 11, 8, 15, 0))).toBe(true);
    expect(usCashOpen(Date.UTC(2026, 11, 6, 15, 0))).toBe(false); // Sunday
  });
  test("exclusions: vaults, market makers, both sides, the operator's list", () => {
    expect(excluded(A, { ...enr(), role: "vault" }, "BTC", NOW, cfg, none)).toBe("a vault");
    expect(excluded(A, { ...enr(), capped: true }, "BTC", NOW, cfg, none)).toMatch(/market maker/);
    expect(excluded(A, { ...enr(), fills: [fill({}), fill({ side: "A", dir: "Close Long", sz: 8 })] }, "BTC", NOW, cfg, none)).toMatch(/both sides/);
    expect(excluded(A, enr(), "BTC", NOW, cfg, new Set([A]))).toMatch(/exclusion list/);
    expect(excluded(A, { ...enr(), role: "subAccount", master: B }, "BTC", NOW, cfg, new Set([B]))).toMatch(/sub-account/);
    expect(evaluate(cand(), { ...enr(), role: "vault" }, mkt({ oi: 2_000 }), cfg, none, NOW)).toMatchObject({ dropped: "a vault" });
  });
  test("a cluster: three wallets, same coin and side, two fresh or one funder", () => {
    const m = (address: string, fresh: boolean, funder: string | null = null) => ({ address, coin: "ETH", side: "long" as const, t: NOW, checks: fresh ? (["whale_open", "fresh_wallet"] as const) : (["whale_open"] as const), funder });
    expect(clusterOf(m("0x1", true), [m("0x2", true), m("0x3", false)], cfg)).toEqual(["0x1", "0x2", "0x3"]);
    expect(clusterOf(m("0x1", false, "0xf"), [m("0x2", false, "0xf"), m("0x3", false)], cfg)).toHaveLength(3);
    expect(clusterOf(m("0x1", true), [m("0x2", false), m("0x3", false)], cfg)).toBeNull();
    expect(clusterOf(m("0x1", true), [m("0x2", true)], cfg)).toBeNull();
  });
});

const alert = (over: Partial<Alert> = {}): Alert => ({ id: "a1", t: NOW, detectedAt: NOW - 15 * M, coin: "BTC", address: A, side: "long", px: 100, severity: "medium", checks: ["whale_open", "lev_conviction"], facts: { positionUsd: 1_800_000, oiShare: 0.01, lev: 15 }, outcomes: {}, ...over });

describe("grading", () => {
  test("forward returns are signed by the side; late grades are kept but left out of the stats", () => {
    const list = [alert({ id: "l" }), alert({ id: "s", side: "short", checks: ["whale_open"] })];
    const r1 = resolve(list, NOW + 61 * M, () => 102, ["1h", "4h"], null);
    expect(r1.changed).toBe(2);
    expect(r1.alerts[0]!.outcomes["1h"]!.ret).toBeCloseTo(0.02, 5);
    expect(r1.alerts[1]!.outcomes["1h"]!.ret).toBeCloseTo(-0.02, 5);
    expect(r1.alerts[0]!.outcomes["4h"]).toBeUndefined();
    // 4h graded 3h late (more than a quarter of 4h): recorded, not counted.
    const r2 = resolve(r1.alerts, NOW + 7 * H, () => 99, ["1h", "4h"], [{ coin: "BTC", t: NOW + 2 * H }]);
    expect(r2.alerts[0]!.outcomes["4h"]!.lateMin).toBe(180);
    expect(r2.alerts.map((a) => a.shock)).toEqual([true, true]);
    const s = stats(r2.alerts, ["1h", "4h"], NOW + 7 * H);
    expect(s.byCheck.whale_open!.horizons["1h"]).toEqual({ n: 2, hit: 0.5, mean: 0 });
    expect(s.byCheck.whale_open!.horizons["4h"]!.n).toBe(0);
    expect(s.byCheck.lev_conviction!.alerts).toBe(1);
    expect(s.thin).toBe(true);
    expect(s.byCheck.whale_open!.shock).toEqual({ n: 2, rate: 1 });
  });
  test("a shock on another coin is not a follow", () => {
    const r = resolve([alert({ coin: "xyz:NVDA" })], NOW + 25 * H, () => 100, ["24h"], [{ coin: "BTC", t: NOW + H }, { coin: "TSLA", t: NOW + H }]);
    expect(r.alerts[0]!.shock).toBe(false);
    expect(resolve([alert({ coin: "xyz:NVDA" })], NOW + 25 * H, () => 100, ["24h"], [{ coin: "NVDA", t: NOW + H }]).alerts[0]!.shock).toBe(true);
  });
});

describe("settings", () => {
  test("radar/onchain.json overrides keys that parse and names the rest", () => {
    const { config, dropped } = parseOnchainConfig(JSON.stringify({ flowWindow: "30m", sizeQuantile: 1.5, oiShare: 0.002, persistAfter: "soon", wakeChecks: ["fresh_wallet", "nope"], exclude: ["0xABCDEFabcdef0123456789012345678901234567"] }));
    expect(config.flowWindow).toBe("30m");
    expect(config.oiShare).toBe(0.002);
    expect(config.sizeQuantile).toBe(DEFAULT_ONCHAIN.sizeQuantile);
    expect(config.persistAfter).toBe("15m");
    expect(config.wakeChecks).toEqual([]);
    expect(config.exclude).toEqual(["0xabcdefabcdef0123456789012345678901234567"]);
    expect(dropped.sort()).toEqual(["persistAfter", "sizeQuantile", "wakeChecks"]);
    expect(onchainMode({})).toBe("record");
    expect(onchainMode({ ONCHAIN: "off" })).toBe("off");
    expect(onchainMode({ ONCHAIN: "Wake" })).toBe("wake");
  });
});

describe("record-only on the signal queue", () => {
  test("in record mode an alert is queued reviewed: no wake carries it and the unreviewed list leaves it out", async () => {
    const kv = new MemoryKv(() => NOW);
    const p = await publishAlerts(kv, [alert({ severity: "high", checks: ["whale_open", "lev_conviction", "fresh_wallet"] }), alert({ id: "low", severity: "low", checks: ["whale_open"] })], "record", cfg, NOW);
    expect(p).toEqual({ queued: 1, early: 0 });
    const { queue } = await readQueue(kv);
    expect(queue.items).toHaveLength(1);
    expect(queue.items[0]).toMatchObject({ kind: "onchain", coin: "BTC", severity: "high", recordOnly: true, reviewedAt: new Date(NOW).toISOString() });
    expect(queue.items[0]!.text).toMatch(/^BTC: 0x7d6b…fc16 opened \$1\.8M long \(1\.00% of OI\), 15x of account; high leverage, fresh wallet$/);
    expect(queueWake(queue.items, NOW + H, undefined, wakeConfig({ RADAR_QUIET: "" })).wake).toBe(false);
    expect((await listSignals(kv, { unreviewed: true })).items).toHaveLength(0);
    expect((await listSignals(kv, {})).items).toHaveLength(0);
    expect((await listSignals(kv, { recordOnly: "1" })).items).toHaveLength(1);
  });
  test("in wake mode only a check that earned it queues for review", () => {
    const a = alert({ severity: "high", checks: ["whale_open", "fresh_wallet", "deposit_then_open"] });
    expect(alertItem(a, "wake", cfg).recordOnly).toBe(true);
    const earned = { ...cfg, wakeChecks: ["fresh_wallet" as const] };
    expect(alertItem(a, "wake", earned)).toMatchObject({ reviewedAt: null });
    expect(alertItem(a, "wake", earned).recordOnly).toBeUndefined();
    expect(alertItem(a, "record", earned).recordOnly).toBe(true);
    expect(alertItem({ ...a, severity: "low" }, "wake", earned).recordOnly).toBe(true);
  });
  test("a strong alert against the LTF bias asks for an early LTF rewrite, only in wake mode", async () => {
    const kv = new MemoryKv(() => NOW);
    const md = "# LTF\nBIAS BTC: short\n## Levels\n| level | kind | what |\n|---|---|---|\n| 92000 | resistance | fade |\n";
    await writeFrame(kv, { frame: "ltf", markdown: md, reason: "test" }, "routine", NOW - 10 * M);
    const a = alert({ severity: "high", checks: ["whale_open", "fresh_wallet", "deposit_then_open"] });
    const earned = { ...cfg, wakeChecks: ["fresh_wallet" as const] };
    expect(await earlyLtf(kv, a, "record", earned, NOW)).toBeNull();
    expect(await earlyLtf(kv, a, "wake", cfg, NOW)).toBeNull();
    expect(await earlyLtf(kv, { ...a, side: "short" }, "wake", earned, NOW)).toBeNull();
    const req = await earlyLtf(kv, a, "wake", earned, NOW);
    expect(req?.reason).toMatch(/long against the short bias/);
    const cadence = { htf: 240, ltf: 60 };
    const v = await readFrames(kv, cadence, NOW + M);
    const ltf = v.find((x) => x.frame === "ltf")!;
    expect(ltf.due).toBe(true);
    expect(dueKeys(v, cadence, NOW + M).find((x) => x.frame === "ltf")!.key).toBe(`thesis:ltf:early:${a.id}`);
    // A rewrite after the request clears it.
    await writeFrame(kv, { frame: "ltf", markdown: md, reason: "rewritten" }, "routine", NOW + 2 * M);
    expect((await readFrames(kv, cadence, NOW + 3 * M)).find((x) => x.frame === "ltf")!.due).toBe(false);
    expect(await kv.get(earlyKey("ltf"))).toMatchObject({ id: a.id });
  });
});

describe("the listener end to end", () => {
  const fakeHl = (pos: { szi: number; value: number }) => {
    const calls: string[] = [];
    const f = (async (_u: string, init?: RequestInit) => {
      const b = JSON.parse(String(init?.body)) as { type: string; startTime?: number };
      calls.push(b.type);
      const j = (x: unknown) => new Response(JSON.stringify(x), { status: 200 });
      if (b.type === "metaAndAssetCtxs") return j([{ universe: [{ name: "BTC" }] }, [{ markPx: "90000", openInterest: "2000" }]]);
      if (b.type === "userRole") return j({ role: "user" });
      if (b.type === "clearinghouseState") return j({ assetPositions: pos.szi ? [{ position: { coin: "BTC", szi: String(pos.szi), entryPx: "90000", positionValue: String(pos.value), leverage: { type: "cross", value: 20 }, liquidationPx: "80000" } }] : [], marginSummary: { accountValue: "1000000" } });
      if (b.type === "userFillsByTime") return j([{ coin: "BTC", dir: "Open Long", px: "90000", sz: "20", time: NOW - M, side: "B" }, ...Array.from({ length: 60 }, (_, i) => ({ coin: "BTC", dir: "Open Long", px: "80000", sz: "0.01", time: NOW - 5 * 86_400_000 + i * M, side: "B" }))]);
      if (b.type === "userNonFundingLedgerUpdates") return j([]);
      return new Response("?", { status: 400 });
    }) as typeof fetch;
    return { f, calls };
  };

  test("a big opening order is enriched, held 15m, recorded, queued record-only and graded", async () => {
    const kv = new MemoryKv(() => NOW);
    const logs: string[] = [];
    const hl = fakeHl({ szi: 20, value: 1_800_000 });
    const l = new OnchainListener({ cfg: { ...cfg, minSamples: 1000 }, mode: "record", kv, log: (m) => logs.push(m), fetch: hl.f, statePath: join(mkdtempSync(join(tmpdir(), "onchain-")), "onchain.json") }, NOW - 2 * M);
    await l.refreshMarkets(NOW - 2 * M);
    // A day of ordinary orders so the gate is warm.
    for (let i = 0; i < 2000; i++) l.hist.add("BTC", 20_000 + (i % 50) * 500, NOW - 2 * M - (i % 24) * H);
    l.ingest([tr({ px: "90000", sz: "20", time: NOW - M, hash: "0xbig", users: [A, B] })], NOW - M);
    l.ingest([tr({ px: "90000", sz: "0.1", time: NOW - M, hash: "0xsmall", users: [B, A] })], NOW - M);
    const c = l.scan(NOW);
    expect(c).toHaveLength(1);
    expect(c[0]).toMatchObject({ address: A, side: "long", coin: "BTC" });
    expect(await l.enrichNext(NOW)).toBe("pending");
    expect(await l.enrichNext(NOW)).toBe("idle");
    expect(hl.calls).toContain("userRole");
    // Not yet: the position must hold 15m.
    expect(await l.confirmDue(NOW + 10 * M)).toEqual([]);
    const [a] = await l.confirmDue(NOW + 15 * M);
    expect(a).toMatchObject({ coin: "BTC", side: "long", severity: "low", checks: ["whale_open"], px: 90_000 });
    // The same address, coin and side is not a candidate again within 4h.
    l.ingest([tr({ px: "90000", sz: "20", time: NOW + 16 * M, hash: "0xbig2", users: [A, B] })], NOW + 16 * M);
    expect(l.scan(NOW + 17 * M)).toHaveLength(0);
    l.ranges.add("BTC", 91_800, NOW + 76 * M);
    await l.flush(NOW + 76 * M);
    const rec = (await kv.get(ALERTS_KEY)) as { items: Alert[] };
    expect(rec.items[0]!.outcomes["1h"]!.ret).toBeCloseTo(0.02, 5);
    expect(((await kv.get(STATS_KEY)) as { total: number }).total).toBe(1);
    // A low alert stays off the signal queue.
    expect((await readQueue(kv)).queue.items).toHaveLength(0);
    // State survives a restart.
    const again = new OnchainListener({ cfg, mode: "record", kv, log: () => {}, fetch: hl.f, statePath: l.d.statePath }, NOW + 77 * M);
    expect(again.state.alerts).toHaveLength(1);
    expect(again.hist.quantile("BTC", 0.5, NOW, 7 * 24 * H).n).toBeGreaterThan(2000);
  });

  test("a position closed within the persistence window records nothing", async () => {
    const kv = new MemoryKv(() => NOW);
    const open = fakeHl({ szi: 20, value: 1_800_000 });
    const l = new OnchainListener({ cfg: { ...cfg, minSamples: 1000 }, mode: "record", kv, log: () => {}, fetch: open.f }, NOW - 2 * M);
    await l.refreshMarkets(NOW - 2 * M);
    for (let i = 0; i < 2000; i++) l.hist.add("BTC", 20_000, NOW - 2 * M - (i % 24) * H);
    l.ingest([tr({ sz: "20", time: NOW - M, hash: "0xbig", users: [A, B] })], NOW - M);
    l.scan(NOW);
    expect(await l.enrichNext(NOW)).toBe("pending");
    (l.d as { fetch?: typeof fetch }).fetch = fakeHl({ szi: 0, value: 0 }).f;
    expect(await l.confirmDue(NOW + 15 * M)).toEqual([]);
    expect(l.state.pending).toHaveLength(0);
  });

  test("the weight budget holds candidates back instead of spending past it", () => {
    const b = new WeightBudget(600, NOW);
    expect(b.can(600, NOW)).toBe(true);
    b.spend(590, NOW);
    expect(b.can(102, NOW)).toBe(false);
    expect(b.can(102, NOW + 10_000)).toBe(true);
  });
});

describe("the onchain process", () => {
  test("any frame on the socket marks the listener alive for the health check", async () => {
    const f = (async () =>
      new Response(JSON.stringify([{ universe: [{ name: "BTC" }] }, [{ markPx: "90000", openInterest: "2000" }]]), { status: 200 })) as unknown as typeof fetch;
    const sent: string[] = [];
    const sock = { readyState: 1, send: (m: string) => sent.push(m), close: () => {} } as unknown as WebSocket & { onopen: () => void; onmessage: (e: { data: string }) => void };
    const l = new OnchainListener({ cfg: { ...DEFAULT_ONCHAIN, dexes: [""] }, mode: "record", kv: null, log: () => {}, fetch: f, ws: () => sock, statePath: join(mkdtempSync(join(tmpdir(), "onchain-")), "onchain.json") });
    await l.start();
    expect(l.lastFrameAt).toBe(0);
    sock.onopen();
    expect(sent.some((m) => m.includes('"coin":"BTC"'))).toBe(true);
    sock.onmessage({ data: JSON.stringify({ channel: "pong" }) });
    expect(l.lastFrameAt).toBeGreaterThan(0);
    await l.stop();
  });

  test("bun run onchain: off exits at once, stats reads the store and changes nothing", () => {
    const dir = mkdtempSync(join(tmpdir(), "onchain-cli-"));
    const base = { ...process.env, KV_REST_API_URL: "", UPSTASH_REDIS_REST_URL: "", VERCEL: "", JOURNAL_DATA: join(dir, "kv.json") };
    const off = Bun.spawnSync(["bun", "run", "src/onchain-cli.ts"], { env: { ...base, ONCHAIN: "off", PORT: "0" } });
    expect(off.exitCode).toBe(0);
    expect(off.stdout.toString()).toContain("ONCHAIN=off");
    const s = Bun.spawnSync(["bun", "run", "src/onchain-cli.ts", "stats"], { env: base });
    expect(s.exitCode).toBe(0);
    expect(s.stdout.toString()).toContain("no on-chain stats yet");
  });
});
