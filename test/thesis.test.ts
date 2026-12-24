// Thesis ledger (docs/THESIS.md): the contract's guards, one store suite run on all three Kv backends (memory, file,
// Upstash REST), racing writers, the check evaluators (table-driven), the watch's recheck and its alert-once rule, the
// bridges, the migration of the old per-coin theses, and the operator and agent routes. No network.
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KeyStore, readAudit } from "../src/core/auth.ts";
import { createApp } from "../src/journal/app.ts";
import { FileKv, Journal, MemoryKv, RedisKv, type Kv } from "../src/journal/store.ts";
import type { Thesis } from "../src/journal/thesis.ts";
import { bridgeIdeaNarratives, bridgeSignals, directionPolarity } from "../src/thesis/bridge.ts";
import { evaluateCheck, type CoinTape, type Tape } from "../src/thesis/checks.ts";
import { EVIDENCE_CAP, parseCheck, parseRevisionInput, parseSubject, ThesisInputError, upgradeStoredCheck, type RevisionInput, type ThesisCheck } from "../src/thesis/contract.ts";
import { closeThesis, LedgerError, listTheses, readMemory, recheckRecord, revise } from "../src/thesis/ledger.ts";
import { legacyInvalidation, legacyView, syncLegacy, userTheses } from "../src/thesis/legacy.ts";
import { queueBreaks, recheckOpenTheses, thesisPass, type Push } from "../src/thesis/recheck.ts";
import { hydrate, readQueue } from "../src/watch/queue.ts";
import { docKey, INDEX_KEY, ThesisStore } from "../src/thesis/store.ts";
import type { Bar, Idea } from "../src/types.ts";
import type { CoinSnapshot, RadarEvent } from "../src/watch/types.ts";
import { fakeUpstash } from "./fixtures/upstash.ts";

const H = 3_600_000;
const NOW = Date.UTC(2026, 10, 29, 12, 0);
const iso = (ms: number) => new Date(ms).toISOString();
let seq = 0;
const deps = (at = NOW) => ({ now: () => new Date(at), id: () => `id${++seq}` });

const backends: Array<[string, () => Kv]> = [
  ["memory", () => new MemoryKv()],
  ["file", () => new FileKv(join(mkdtempSync(join(tmpdir(), "thesis-")), "journal.json"))],
  ["redis", () => new RedisKv("https://x.upstash.io", "t", "p:", fakeUpstash().f)],
];

const ETH = { kind: "asset", key: "ETH" } as const;
const inv = (level: number, asset = "ETH"): RevisionInput["addClaims"][number] => ({ kind: "invalidation", text: `${asset} under ${level}`, check: { kind: "price_vs_level", asset, op: "<", level } });
const rev = (over: Partial<RevisionInput> = {}): RevisionInput => ({ stance: "long", summary: "Range low holds", reason: "first look", runId: null, author: "agent", addClaims: [inv(2000)], retireClaimIds: [], evidence: [], ...over });

// ---------- contract ----------

describe("contract guards", () => {
  test("a subject: coins are cleaned, themes are slugs", () => {
    expect(parseSubject("asset", "eth")).toEqual({ kind: "asset", key: "ETH" });
    expect(parseSubject("theme", "eth-etf-flows")).toEqual({ kind: "theme", key: "eth-etf-flows" });
    expect(() => parseSubject("theme", "ETH ETF")).toThrow(ThesisInputError);
    expect(() => parseSubject("coin", "ETH")).toThrow(/kind/);
  });

  test("a revision is strict: unknown fields, a bad check, a plain-http source are refused and name the field", () => {
    const ok = { stance: "long", summary: "s", reason: "r", addClaims: [{ kind: "invalidation", text: "t", check: { kind: "price_vs_level", asset: "eth", op: "<", level: 2000 } }], evidence: [{ claimRef: 0, polarity: "confirms", source: { url: "https://a.example/x", title: "x", observed: true } }] };
    const p = parseRevisionInput({ ...ok, author: "operator" }, "agent");
    expect(p.author).toBe("agent");
    expect(p.evidence[0]!.source.observed).toBe(false);
    expect(p.addClaims[0]!.check).toEqual({ kind: "price_vs_level", asset: "ETH", op: "<", level: 2000 });
    const field = (b: unknown) => {
      try {
        parseRevisionInput(b, "agent");
      } catch (e) {
        return (e as ThesisInputError).field;
      }
      return null;
    };
    expect(field({ ...ok, extra: 1 })).toBe("extra");
    expect(field({ ...ok, stance: "up" })).toBe("stance");
    expect(field({ ...ok, addClaims: [{ kind: "claim", text: "t", check: { kind: "price_vs_level", asset: "ETH", op: "<", level: -1 } }] })).toBe("addClaims[0].check.level");
    expect(field({ ...ok, evidence: [{ polarity: "confirms", source: { url: "http://a.example" } }] })).toBe("evidence[0].source.url");
    expect(field({ ...ok, addClaims: [{ kind: "claim", text: "t", check: { kind: "metric_threshold", series: "vibes:ETH", op: ">", value: 1 } }] })).toBe("addClaims[0].check.series");
  });

  // hypertrade's check shapes, as one research prompt sends them to either app (src/shared/intel.ts there).
  const accepted: Array<[string, unknown, ThesisCheck]> = [
    ["price_vs_level", { kind: "price_vs_level", asset: "eth", op: "<", level: 2000 }, { kind: "price_vs_level", asset: "ETH", op: "<", level: 2000 }],
    ["price_held", { kind: "price_held", asset: "ETH", op: ">=", level: 2000, window_h: 2160 }, { kind: "price_held", asset: "ETH", op: ">=", level: 2000, window_h: 2160 }],
    ["vs_btc", { kind: "vs_btc", asset: "sol", window_h: 72, op: ">", pct: 5 }, { kind: "vs_btc", asset: "SOL", window_h: 72, op: ">", pct: 5 }],
    ["funding_z", { kind: "funding_z", asset: "ETH", lookback_h: 168, op: ">=", z: 2.5 }, { kind: "funding_z", asset: "ETH", lookback_h: 168, op: ">=", z: 2.5 }],
    ["oi_change", { kind: "oi_change", asset: "ETH", window_h: 24, op: "<", pct: -10 }, { kind: "oi_change", asset: "ETH", window_h: 24, op: "<", pct: -10 }],
    ["oi_change with price_dir", { kind: "oi_change", asset: "ETH", window_h: 72, op: ">", pct: 10, price_dir: "up" }, { kind: "oi_change", asset: "ETH", window_h: 72, op: ">", pct: 10, price_dir: "up" }],
    ["liquidations", { kind: "liquidations", asset: "ETH", side: "long", window_h: 4, op: ">=", usd: 0 }, { kind: "liquidations", asset: "ETH", side: "long", window_h: 4, op: ">=", usd: 0 }],
    ["funding_sign", { kind: "funding_sign", asset: "ETH", sign: "negative" }, { kind: "funding_sign", asset: "ETH", sign: "negative" }],
    ["metric_threshold", { kind: "metric_threshold", series: "funding_apr:eth", op: ">=", value: 40 }, { kind: "metric_threshold", series: "funding_apr:ETH", op: ">=", value: 40 }],
    ["event_exists", { kind: "event_exists", query: "ETF approval", since_h: 2160 }, { kind: "event_exists", query: "ETF approval", since_h: 2160 }],
    ["unknown", { kind: "unknown", reason: "a vibe" }, { kind: "unknown", reason: "a vibe" }],
    ["unknown, no reason", { kind: "unknown" }, { kind: "unknown" }],
  ];
  for (const [label, raw, want] of accepted) test(`check shape accepted: ${label}`, () => expect(parseCheck(raw, "c")).toEqual(want));

  const refused: Array<[string, unknown, string]> = [
    ["rel_move is not a kind any more", { kind: "rel_move", asset: "SOL", window_h: 24, op: ">", pct: 0 }, "c.kind"],
    ["vs_btc takes no vs", { kind: "vs_btc", asset: "SOL", vs: "ETH", window_h: 24, op: ">", pct: 0 }, "c.vs"],
    ["windows stop at 2160h", { kind: "price_held", asset: "ETH", op: ">", level: 1, window_h: 2161 }, "c.window_h"],
    ["funding_z lookback under 24h", { kind: "funding_z", asset: "ETH", lookback_h: 12, op: ">", z: 2 }, "c.lookback_h"],
    ["funding_z needs z", { kind: "funding_z", asset: "ETH", lookback_h: 48, op: ">" }, "c.z"],
    ["price_dir up or down", { kind: "oi_change", asset: "ETH", window_h: 4, op: ">", pct: 1, price_dir: "flat" }, "c.price_dir"],
    ["liquidations side", { kind: "liquidations", asset: "ETH", side: "both", window_h: 4, op: ">", usd: 1 }, "c.side"],
    ["liquidations usd not negative", { kind: "liquidations", asset: "ETH", side: "long", window_h: 4, op: ">", usd: -1 }, "c.usd"],
    ["an op outside > >= < <=", { kind: "vs_btc", asset: "ETH", window_h: 4, op: "==", pct: 1 }, "c.op"],
  ];
  for (const [label, raw, field] of refused)
    test(`check shape refused: ${label}`, () => {
      expect(() => parseCheck(raw, "c")).toThrow(ThesisInputError);
      try {
        parseCheck(raw, "c");
      } catch (e) {
        expect((e as ThesisInputError).field).toBe(field);
      }
    });

  test("a stored rel_move maps on read: vs BTC to vs_btc, any other vs to an unknown check that says what it was", () => {
    const old = (vs?: string) => ({ kind: "rel_move", asset: "SOL", ...(vs ? { vs } : {}), window_h: 24, op: ">", pct: 2 }) as unknown as ThesisCheck;
    expect(upgradeStoredCheck(old("BTC"))).toEqual({ kind: "vs_btc", asset: "SOL", window_h: 24, op: ">", pct: 2 });
    expect(upgradeStoredCheck(old())).toEqual({ kind: "vs_btc", asset: "SOL", window_h: 24, op: ">", pct: 2 });
    expect(upgradeStoredCheck(old("ETH"))).toMatchObject({ kind: "unknown", reason: expect.stringContaining("minus ETH over 24h") });
    const keep: ThesisCheck = { kind: "price_vs_level", asset: "ETH", op: "<", level: 1 };
    expect(upgradeStoredCheck(keep)).toBe(keep);
  });
});

// ---------- store suite, every backend ----------

for (const [name, make] of backends)
  describe(`ledger store (${name})`, () => {
    test("rev 1 opens the thesis; rev 2 appends, retires, cites; the memory reads it back newest first", async () => {
      const store = new ThesisStore(make());
      const r1 = await revise(store, ETH, rev(), deps(NOW));
      expect(r1.created).toBe(true);
      expect(r1.thesis).toMatchObject({ subject: ETH, status: "open", stance: "long", headRev: 1 });
      const oldId = r1.addedClaims[0]!.id;
      const r2 = await revise(store, ETH, rev({ stance: "short", reason: "lost the low", addClaims: [inv(2100)], retireClaimIds: [oldId], evidence: [{ claimRef: oldId, polarity: "contradicts", source: { url: "https://n.example/a?utm_source=x", title: "a", ts: null, observed: false }, note: "" }, { claimRef: 0, polarity: "confirms", source: { url: "https://n.example/a/", title: "a", ts: null, observed: false }, note: "" }] }), deps(NOW + H));
      expect(r2.created).toBe(false);
      expect(r2.thesis.headRev).toBe(2);
      const m = (await readMemory(store, ETH))!;
      expect(m.thesis.stance).toBe("short");
      expect(m.revisions.map((r) => r.rev)).toEqual([2, 1]);
      expect(m.claims.map((c) => c.id)).toEqual([r2.addedClaims[0]!.id]);
      expect(m.evidence).toHaveLength(2);
      // The same page for the same claim is one row.
      await revise(store, ETH, rev({ evidence: [{ claimRef: r2.addedClaims[0]!.id, polarity: "confirms", source: { url: "https://n.example/a#top", title: "a", ts: null, observed: false }, note: "" }], addClaims: [] }), deps(NOW + 2 * H));
      expect((await readMemory(store, ETH))!.evidence).toHaveLength(2);
      expect((await listTheses(store, { status: "open" })).items.map((i) => i.thesis.headRev)).toEqual([3]);
    });

    test("refusals write nothing: no_invalidation, retire_not_live, bad_claim_ref", async () => {
      const store = new ThesisStore(make());
      const code = async (p: Promise<unknown>) => p.then(() => null, (e: LedgerError) => e.code);
      expect(await code(revise(store, ETH, rev({ addClaims: [] }), deps()))).toBe("no_invalidation");
      expect(await readMemory(store, ETH)).toBeNull();
      const r1 = await revise(store, ETH, rev(), deps());
      expect(await code(revise(store, ETH, rev({ addClaims: [], retireClaimIds: [r1.addedClaims[0]!.id] }), deps()))).toBe("no_invalidation");
      expect(await code(revise(store, ETH, rev({ retireClaimIds: ["nope"] }), deps()))).toBe("retire_not_live");
      expect(await code(revise(store, ETH, rev({ evidence: [{ claimRef: 3, polarity: "neutral", source: { url: "https://a.example", title: "", ts: null, observed: false }, note: "" }] }), deps()))).toBe("bad_claim_ref");
      expect((await readMemory(store, ETH))!.thesis.headRev).toBe(1);
    });

    test("racing writers: two first revisions open one thesis and neither is lost; eight at once all land in order", async () => {
      const store = new ThesisStore(make());
      const both = await Promise.all([revise(store, ETH, rev({ reason: "a" }), deps()), revise(store, ETH, rev({ reason: "b" }), deps())]);
      expect(both.filter((r) => r.created)).toHaveLength(1);
      const all = await Promise.all(Array.from({ length: 8 }, (_, i) => revise(store, ETH, rev({ reason: `w${i}`, addClaims: [] }), deps())));
      const m = (await readMemory(store, ETH))!;
      expect(m.thesis.headRev).toBe(10);
      expect(new Set(all.map((r) => r.revision.rev)).size).toBe(8);
      expect((await store.read(ETH))!.theses).toHaveLength(1);
      expect((await store.read(ETH))!.theses[0]!.revisions.map((r) => r.rev)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
      expect((await store.index()).map((i) => i.ids.length)).toEqual([1]);
    });

    test("close: final operator revision; a second close is not_open; a new revision opens a fresh thesis", async () => {
      const store = new ThesisStore(make());
      const r1 = await revise(store, ETH, rev(), deps());
      const closed = await closeThesis(store, r1.thesis.id, "done", deps());
      expect(closed).toMatchObject({ status: "closed", headRev: 2 });
      expect((await readMemory(store, ETH))!.head).toMatchObject({ author: "operator", reason: "done" });
      await expect(closeThesis(store, r1.thesis.id, "again", deps())).rejects.toMatchObject({ code: "not_open" });
      await expect(closeThesis(store, "missing", "x", deps())).rejects.toMatchObject({ code: "not_found" });
      const r2 = await revise(store, ETH, rev(), deps());
      expect(r2.created).toBe(true);
      expect(r2.thesis.id).not.toBe(r1.thesis.id);
      expect((await listTheses(store)).items.map((i) => i.thesis.status).sort()).toEqual(["closed", "open"]);
    });

    test("a document stored with rel_move checks loads, rechecks and revises in today's shape", async () => {
      const kv = make();
      const store = new ThesisStore(kv);
      const r1 = await revise(store, ETH, rev({ addClaims: [inv(2000), { kind: "claim", text: "beats BTC", check: { kind: "vs_btc", asset: "ETH", window_h: 24, op: ">", pct: 0 } }, { kind: "claim", text: "beats SOL", check: { kind: "vs_btc", asset: "ETH", window_h: 24, op: ">", pct: 0 } }] }), deps());
      // Rewrite the stored document as the pre-contract code wrote it.
      const { value, version } = await kv.getVersioned(docKey(ETH));
      const raw = structuredClone(value) as { theses: Array<{ claims: Array<{ check: unknown }> }> };
      raw.theses[0]!.claims[1]!.check = { kind: "rel_move", asset: "ETH", vs: "BTC", window_h: 24, op: ">", pct: 0 };
      raw.theses[0]!.claims[2]!.check = { kind: "rel_move", asset: "ETH", vs: "SOL", window_h: 24, op: ">", pct: 0 };
      expect(await kv.setIfVersion(docKey(ETH), version, raw)).toBe(true);
      const m = (await readMemory(store, ETH))!;
      expect(m.claims.map((c) => c.check.kind)).toEqual(["price_vs_level", "vs_btc", "unknown"]);
      expect(m.claims[1]!.check).toEqual({ kind: "vs_btc", asset: "ETH", window_h: 24, op: ">", pct: 0 });
      // The next write stores the new shape.
      await revise(store, ETH, rev({ addClaims: [], retireClaimIds: [r1.addedClaims[2]!.id] }), deps());
      const stored = (await kv.getVersioned(docKey(ETH))).value as { theses: Array<{ claims: Array<{ check: { kind: string } }> }> };
      expect(stored.theses[0]!.claims.map((c) => c.check.kind)).toEqual(["price_vs_level", "vs_btc", "unknown"]);
      expect((await kv.getVersioned(INDEX_KEY)).value).toBeTruthy();
    });

    test("a revision that landed is reported as landed when the index write after it keeps losing", async () => {
      const kv = make();
      let jam = false;
      const cas = (k: string, v: number, value: unknown) => (jam && k === INDEX_KEY ? Promise.resolve(false) : kv.setIfVersion(k, v, value));
      const jammed = new Proxy(kv, { get: (o, p) => (p === "setIfVersion" ? cas : typeof o[p as keyof Kv] === "function" ? (o[p as keyof Kv] as (...a: unknown[]) => unknown).bind(o) : o[p as keyof Kv]) });
      const logs: string[] = [];
      const store = new ThesisStore(jammed, (m) => logs.push(m));
      const r1 = await revise(store, ETH, rev(), deps());
      await closeThesis(store, r1.thesis.id, "done", deps());
      jam = true;
      const r2 = await revise(store, ETH, rev({ reason: "again" }), deps());
      expect(r2.created).toBe(true);
      expect(logs).toEqual([expect.stringContaining(r2.thesis.id)]);
      expect((await store.read(ETH))!.theses.map((t) => t.thesis.id)).toEqual([r1.thesis.id, r2.thesis.id]);
      // The id is missing from the index; the document scan still finds it.
      expect((await store.index())[0]!.ids).toEqual([r1.thesis.id]);
      expect(await store.subjectOf(r2.thesis.id)).toEqual(ETH);
    });

    test("bounded growth: evidence past the cap drops the oldest rows; revisions are never trimmed", async () => {
      const store = new ThesisStore(make());
      await revise(store, ETH, rev(), deps());
      const src = (i: number) => ({ claimRef: null, polarity: "neutral" as const, source: { url: `https://n.example/${i}`, title: "", ts: null, observed: false }, note: "" });
      for (let b = 0; b < 8; b++) await revise(store, ETH, rev({ addClaims: [], evidence: Array.from({ length: 30 }, (_, i) => src(b * 30 + i)) }), deps(NOW + b));
      const rec = (await store.read(ETH))!.theses[0]!;
      expect(rec.evidence).toHaveLength(EVIDENCE_CAP);
      expect(rec.evidenceTrimmed).toBe(240 - EVIDENCE_CAP);
      expect((rec.evidence[0]!.source as { url: string }).url).toBe(`https://n.example/${240 - EVIDENCE_CAP}`);
      expect(rec.revisions).toHaveLength(9);
    });
  });

// ---------- checks ----------

function snap(coin: string, over: Partial<CoinSnapshot> = {}): CoinSnapshot {
  return {
    coin, t: iso(NOW), mark: 100,
    chg: { m15: 0, h1: 0, h4: 0, h24: 0 }, atrPct: { h1: 1, d1: 3 }, z: { m15: 0.5, h1: -2.2 },
    funding: { hl: 12, binance: 10, bybit: null, okx: 8, spread: 4 },
    oi: { hlCoins: 1, hlUsd: 100, hl: { h1: null, h4: null, h24: null }, cex: null, h1: -1, h4: -5, h24: 3 },
    longShort: { binanceAccounts: 1.8, binanceTop: null, bybitAccounts: null }, takerBuyPct: { h1: 55, h4: null },
    liq: { venue: "okx", long1h: 2_000_000, short1h: 0, long4h: 0, short4h: 0, windowMin: 60 },
    clusters: { estimated: null }, zones: [], sweeps: [], levelSweep: null, ...over,
  };
}
/** 1h bars ending at the last closed hour before NOW, closes from `closes` (oldest first). */
const bars = (closes: number[]): Bar[] => closes.map((c, i) => ({ t: NOW - (closes.length - i) * H, o: c, h: c, l: c, c, v: 1 }));
const tape = (coins: Record<string, Partial<CoinTape>>): Tape => ({ now: NOW, coins: Object.fromEntries(Object.entries(coins).map(([k, v]) => [k, { snapshot: snap(k), bars1h: [], oiRing: [], ...v }])) });

describe("check evaluators", () => {
  const liqAt = (min: number, side: "long" | "short", usd: number) => ({ t: NOW - min * 60_000, side, usd });
  /** Hourly funding, oldest first: 48 rows at 1e-5 then the latest at `last` (robust z = (last − 1e-5) / 5e-6 on the floor). */
  const fundingRows = (last: number, endAgoH = 0) => [...Array.from({ length: 48 }, (_, i) => ({ t: NOW - (endAgoH + 48 - i) * H, rate: 1e-5 })), { t: NOW - endAgoH * H, rate: last }];
  const T = tape({
    ETH: {
      snapshot: snap("ETH", { mark: 2050 }),
      bars1h: bars([2100, 2080, 2060, 2040, 2050]),
      oiRing: [{ t: NOW - 4 * H, oi: 100 }, { t: NOW - H, oi: 95 }, { t: NOW, oi: 90 }],
      liq: { venue: "okx", windowMin: 120, longUsd: 2_500_000, shortUsd: 200_000, count: 3, events: [liqAt(90, "long", 1_000_000), liqAt(30, "long", 1_500_000), liqAt(10, "short", 200_000)] },
      funding: fundingRows(6e-5),
    },
    BTC: { snapshot: snap("BTC", { mark: 101 }), bars1h: bars([100, 100, 100, 100, 100]), funding: fundingRows(6e-5, 4) },
    SOL: { snapshot: snap("SOL", { funding: { hl: -15, binance: null, bybit: null, okx: null, spread: null }, liq: null }), funding: fundingRows(6e-5).slice(-20) },
  });
  const cases: Array<[string, ThesisCheck, "supported" | "contradicted" | "unknown", number | string | null]> = [
    ["price above level", { kind: "price_vs_level", asset: "ETH", op: ">", level: 2000 }, "supported", 2050],
    ["price below level", { kind: "price_vs_level", asset: "ETH", op: "<", level: 2000 }, "contradicted", 2050],
    ["untracked coin", { kind: "price_vs_level", asset: "DOGE", op: "<", level: 1 }, "unknown", null],
    ["held above for 4h", { kind: "price_held", asset: "ETH", op: ">", level: 2030, window_h: 4 }, "supported", 2050],
    ["held fails on one close", { kind: "price_held", asset: "ETH", op: ">", level: 2050, window_h: 4 }, "contradicted", 2040],
    ["held: too few bars", { kind: "price_held", asset: "ETH", op: ">", level: 1, window_h: 24 }, "unknown", null],
    ["funding positive", { kind: "funding_sign", asset: "ETH", sign: "positive" }, "supported", 12],
    ["funding negative on SOL", { kind: "funding_sign", asset: "SOL", sign: "negative" }, "supported", -15],
    ["funding extreme", { kind: "metric_threshold", series: "funding_apr:ETH", op: ">=", value: 40 }, "contradicted", 12],
    ["missing venue", { kind: "metric_threshold", series: "funding_apr_bybit:ETH", op: ">", value: 0 }, "unknown", null],
    ["liquidations metric", { kind: "metric_threshold", series: "liq_long_1h_usd:ETH", op: ">", value: 1e6 }, "supported", 2e6],
    ["no liq feed", { kind: "metric_threshold", series: "liq_long_1h_usd:SOL", op: ">", value: 0 }, "unknown", null],
    ["OI change from the ring", { kind: "oi_change", asset: "ETH", window_h: 4, op: "<=", pct: -5 }, "supported", -10],
    ["OI change from the snapshot", { kind: "oi_change", asset: "BTC", window_h: 4, op: "<", pct: 0 }, "supported", -5],
    ["OI change, no data for the window", { kind: "oi_change", asset: "BTC", window_h: 12, op: "<", pct: 0 }, "unknown", null],
    ["OI down with price down", { kind: "oi_change", asset: "ETH", window_h: 4, op: "<", pct: 0, price_dir: "down" }, "supported", "OI -10%, price -2.38%"],
    ["OI down but price not up", { kind: "oi_change", asset: "ETH", window_h: 4, op: "<", pct: 0, price_dir: "up" }, "contradicted", "OI -10%, price -2.38%"],
    ["OI with price_dir, no bars for the window", { kind: "oi_change", asset: "ETH", window_h: 24, op: "<", pct: 0, price_dir: "down" }, "unknown", null],
    ["OI with price_dir, no OI for the window", { kind: "oi_change", asset: "SOL", window_h: 4, op: "<", pct: 0, price_dir: "down" }, "unknown", null],
    ["vs BTC", { kind: "vs_btc", asset: "ETH", window_h: 4, op: "<", pct: 0 }, "supported", (2050 / 2100 - 1) * 100 - 1],
    ["vs BTC, beats it", { kind: "vs_btc", asset: "ETH", window_h: 4, op: ">", pct: -2 }, "contradicted", (2050 / 2100 - 1) * 100 - 1],
    ["vs BTC, no bars for the coin", { kind: "vs_btc", asset: "SOL", window_h: 4, op: "<", pct: 0 }, "unknown", null],
    ["vs BTC, window past the bars", { kind: "vs_btc", asset: "ETH", window_h: 48, op: "<", pct: 0 }, "unknown", null],
    ["funding z high", { kind: "funding_z", asset: "ETH", lookback_h: 48, op: ">=", z: 2.5 }, "supported", 10],
    ["funding z not under", { kind: "funding_z", asset: "ETH", lookback_h: 48, op: "<", z: 2 }, "contradicted", 10],
    ["funding z, latest row stale", { kind: "funding_z", asset: "BTC", lookback_h: 48, op: ">", z: 0 }, "unknown", null],
    ["funding z, too few rows", { kind: "funding_z", asset: "SOL", lookback_h: 48, op: ">", z: 0 }, "unknown", null],
    ["funding z, no funding history (the watch)", { kind: "funding_z", asset: "DOGE", lookback_h: 48, op: ">", z: 0 }, "unknown", null],
    ["liquidations covered, over", { kind: "liquidations", asset: "ETH", side: "long", window_h: 1, op: ">=", usd: 1e6 }, "supported", 1_500_000],
    ["liquidations covered, under", { kind: "liquidations", asset: "ETH", side: "long", window_h: 2, op: ">", usd: 3e6 }, "contradicted", 2_500_000],
    ["liquidations short side", { kind: "liquidations", asset: "ETH", side: "short", window_h: 1, op: "<=", usd: 0 }, "contradicted", 200_000],
    ["liquidations partial feed, above already met", { kind: "liquidations", asset: "ETH", side: "long", window_h: 4, op: ">", usd: 2e6 }, "supported", 2_500_000],
    ["liquidations partial feed, below already broken", { kind: "liquidations", asset: "ETH", side: "long", window_h: 4, op: "<", usd: 1e6 }, "contradicted", 2_500_000],
    ["liquidations partial feed, undecided", { kind: "liquidations", asset: "ETH", side: "long", window_h: 4, op: "<", usd: 5e6 }, "unknown", null],
    ["liquidations, no feed", { kind: "liquidations", asset: "SOL", side: "long", window_h: 1, op: ">", usd: 0 }, "unknown", null],
    ["event checks", { kind: "event_exists", query: "ETF", since_h: 24 }, "unknown", null],
    ["unknown", { kind: "unknown" }, "unknown", null],
  ];
  for (const [label, check, status, value] of cases)
    test(label, () => {
      const r = evaluateCheck(check, T);
      expect(r.status).toBe(status);
      if (value == null) expect(r.evidence?.value ?? null).toBeNull();
      else if (typeof value === "string") expect(r.evidence!.value).toBe(value);
      else expect(r.evidence!.value as number).toBeCloseTo(value, 4);
    });
});

// ---------- recheck and alerts ----------

describe("recheck", () => {
  const price = (mark: number) => tape({ ETH: { snapshot: snap("ETH", { mark }) } });

  test("a flip writes one tape row; a triggered invalidation invalidates with a system revision", async () => {
    const store = new ThesisStore(new MemoryKv());
    await revise(store, ETH, rev({ addClaims: [inv(2000), { kind: "claim", text: "funding stays positive", check: { kind: "funding_sign", asset: "ETH", sign: "positive" } }] }), deps());
    let rec = (await store.read(ETH))!.theses[0]!;
    let r = recheckRecord(rec, price(2050), () => `e${++seq}`);
    expect(r.flips.map((f) => [f.from, f.to])).toEqual([["unknown", "clear"], ["unknown", "supported"]]);
    expect(rec.evidence.filter((e) => e.kind === "tape").map((e) => e.polarity)).toEqual(["confirms", "confirms"]);
    // Same reading again: no flip, nothing to write within the refresh window.
    expect(recheckRecord(rec, price(2050), () => "x")).toMatchObject({ changed: false, flips: [] });
    r = recheckRecord(rec, price(1990), () => `e${++seq}`);
    expect(r.invalidated).toBe(true);
    expect(rec.thesis.status).toBe("invalidated");
    expect(rec.revisions.at(-1)).toMatchObject({ author: "system", rev: 2 });
    expect(rec.revisions.at(-1)!.reason).toContain("ETH under 2000");
    rec = structuredClone(rec);
    expect(recheckRecord(rec, price(1900), () => "x").changed).toBe(false);
  });

  test("the watch pass: each break sent once, only after delivery; a failed send holds it", async () => {
    const store = new ThesisStore(new MemoryKv());
    await revise(store, ETH, rev({ addClaims: [inv(2000), { kind: "claim", text: "funding stays positive", check: { kind: "funding_sign", asset: "ETH", sign: "positive" } }] }), deps());
    const sent: string[] = [];
    let ok = true;
    const push: Push = async (a) => (ok ? (sent.push(`${a.title}\n${a.body}`), true) : false);
    const neg = tape({ ETH: { snapshot: snap("ETH", { mark: 2050, funding: { hl: -5, binance: null, bybit: null, okx: null, spread: null } }) } });
    // A failed send is an error, nothing is marked, and it is tried again.
    ok = false;
    let r = await recheckOpenTheses({ ...deps(), store, tape: neg, push });
    expect(r).toMatchObject({ checked: 1, flips: 2, alerts: 0 });
    expect(r.errors).toHaveLength(1);
    ok = true;
    r = await recheckOpenTheses({ ...deps(), store, tape: neg, push });
    expect(r.alerts).toBe(1);
    expect(sent).toEqual([expect.stringContaining("Thesis claim broke: ETH\nClaim contradicted: funding stays positive [funding_sign ETH positive]. Observed -5")]);
    r = await recheckOpenTheses({ ...deps(), store, tape: neg, push });
    expect(r.alerts).toBe(0);
    // The invalidation breaks later: one more push, naming the invalidation.
    const below = tape({ ETH: { snapshot: snap("ETH", { mark: 1990, funding: { hl: -5, binance: null, bybit: null, okx: null, spread: null } }) } });
    ok = false;
    r = await recheckOpenTheses({ ...deps(), store, tape: below, push });
    expect(r.invalidated).toBe(1);
    ok = true;
    // The thesis is no longer open; its unsent invalidation push still goes, once.
    r = await recheckOpenTheses({ ...deps(), store, tape: below, push });
    expect(r).toMatchObject({ checked: 0, alerts: 1 });
    expect(sent.at(-1)).toContain("Thesis invalidated: ETH\nInvalidation triggered: ETH under 2000 [price_vs_level ETH < 2000]. Observed 1990");
    expect((await recheckOpenTheses({ ...deps(), store, tape: below, push })).alerts).toBe(0);
  });

  test("a healed claim that breaks again is pushed again only 6h or more after its last push", async () => {
    const store = new ThesisStore(new MemoryKv());
    await revise(store, ETH, rev({ addClaims: [inv(1000), { kind: "claim", text: "over 2000", check: { kind: "price_vs_level", asset: "ETH", op: ">", level: 2000 } }] }), deps());
    let n = 0;
    const push = async () => (n++, true);
    const at = (ms: number, m: number) => recheckOpenTheses({ ...deps(ms), store, tape: { ...price(m), now: ms }, push });
    // Pushed at NOW; flapping every 5 minutes for the next hours pushes nothing more.
    await at(NOW, 1990);
    for (let i = 1; i < 6 * 12; i++) await at(NOW + i * 5 * 60_000, i % 2 ? 2010 : 1990);
    expect(n).toBe(1);
    // Healed just before the 6h mark; a break 1 ms short of 6h after the push stays quiet, one at 6h pushes.
    await at(NOW + 6 * H - 2, 2010);
    await at(NOW + 6 * H - 1, 1990);
    expect(n).toBe(1);
    await at(NOW + 6 * H, 2010);
    await at(NOW + 6 * H + 1, 1990);
    expect(n).toBe(2);
    // A claim still broken long after its push is not pushed again.
    await at(NOW + 20 * H, 1990);
    expect(n).toBe(2);
  });

  test("tape flip rows evict each other before the agent's web evidence goes", async () => {
    const store = new ThesisStore(new MemoryKv());
    const web = Array.from({ length: 30 }, (_, i) => ({ claimRef: null, polarity: "neutral" as const, source: { url: `https://n.example/${i}`, title: "", ts: null, observed: false }, note: "" }));
    await revise(store, ETH, rev({ addClaims: [inv(1000), { kind: "claim", text: "over 2000", check: { kind: "price_vs_level", asset: "ETH", op: ">", level: 2000 } }], evidence: web }), deps());
    // 300 flips: a tape row each, past EVIDENCE_CAP.
    for (let i = 0; i < 300; i++) {
      const ms = NOW + i * 5 * 60_000;
      await recheckOpenTheses({ ...deps(ms), store, tape: { ...tape({ ETH: { snapshot: snap("ETH", { mark: i % 2 ? 2010 : 1990, t: iso(ms) }) } }), now: ms } });
    }
    const rec = (await store.read(ETH))!.theses[0]!;
    expect(rec.evidence).toHaveLength(EVIDENCE_CAP);
    expect(rec.evidence.filter((e) => e.kind === "web")).toHaveLength(30);
    expect(rec.evidenceTrimmed).toBeGreaterThan(0);
  });

  const broken = async (kv: Kv, coins: string[]) => {
    const store = new ThesisStore(kv);
    for (const c of coins) await revise(store, { kind: "asset", key: c }, rev({ addClaims: [inv(1000, c), { kind: "claim", text: `${c} over 2000`, check: { kind: "price_vs_level", asset: c, op: ">", level: 2000 } }] }), deps());
    return { store, tape: tape(Object.fromEntries(coins.map((c) => [c, { snapshot: snap(c, { mark: 1990 }) }]))) };
  };

  test("the watch's thesis pass has an overall budget: a slow or hanging notifier holds it no longer, the rest waits a tick", async () => {
    const kv = new MemoryKv();
    const { store, tape: t } = await broken(kv, ["ETH", "SOL", "BTC"]);
    let calls = 0;
    // 200 ms a push against a 300 ms budget: ETH lands, SOL is in flight when the budget ends, BTC is never started.
    const slow: Push = () => (calls++, Bun.sleep(200).then(() => true));
    const started = Date.now();
    const line = await thesisPass({ kv, now: NOW, tape: t, fired: [], push: slow, log: () => {}, budgetMs: 300 });
    expect(Date.now() - started).toBeLessThan(500);
    expect(line).toContain("timed out");
    await Bun.sleep(400);
    expect(calls).toBe(2);
    const r = await recheckOpenTheses({ ...deps(), store, tape: t, push: async () => true });
    expect(r.alerts).toBe(1);
    // A notifier that never answers: the pass still returns at its budget.
    const kv2 = new MemoryKv();
    const b = await broken(kv2, ["ETH"]);
    const at = Date.now();
    expect(await thesisPass({ kv: kv2, now: NOW, tape: b.tape, fired: [], push: () => new Promise<boolean>(() => {}), log: () => {}, budgetMs: 50 })).toContain("timed out");
    expect(Date.now() - at).toBeLessThan(400);
  });

  test("a break is one high thesis_break item on the signal queue, with the thesis, claim and level; a retry is the same item", async () => {
    const kv = new MemoryKv();
    const { store } = await broken(kv, ["ETH"]);
    const t = tape({ ETH: { snapshot: snap("ETH", { mark: 990 }) } });
    const logs: string[] = [];
    const line = await thesisPass({ kv, now: NOW, tape: t, fired: [], push: queueBreaks(kv, () => NOW + 1), log: (m) => logs.push(m) });
    expect(line).toContain("1 alert(s)");
    expect(logs).toEqual([]);
    const { queue } = await readQueue(kv);
    expect(queue.items).toHaveLength(1);
    const it = queue.items[0]!;
    expect([it.kind, it.severity, it.coin, it.reviewedAt, it.ts]).toEqual(["thesis_break", "high", "ETH", null, iso(NOW + 1)]);
    expect(it.text).toContain("Thesis invalidated: ETH");
    expect(it.text).toContain("Invalidation triggered: ETH under 1000 [price_vs_level ETH < 1000]");
    expect(it.text).toContain("Claim contradicted: ETH over 2000 [price_vs_level ETH > 2000]. Observed 990");
    expect(it.text).not.toContain("\n");
    // The queue document keeps a slim payload; the whole one is beside it (signals:payloads).
    const [whole] = await hydrate(kv, [it]);
    const detail = (whole!.payload as { detail: { thesisId: string; claims: Array<{ check: { level?: number } }> } }).detail;
    expect(detail.claims.map((c) => c.check.level)).toEqual([1000, 2000]);
    expect(Object.keys((await store.read(ETH))!.theses[0]!.alerted)).toHaveLength(2);
    // The same alert sent again (its mark failed to write) is the same id: still one item.
    const rec = (await store.read(ETH))!.theses[0]!;
    const again = queueBreaks(kv, () => NOW + 2);
    const { breakAlert } = await import("../src/thesis/recheck.ts");
    const a = breakAlert(rec.thesis, rec.claims.filter((c) => c.status === "triggered" || c.status === "contradicted").map((claim) => ({ claim, tape: rec.evidence.filter((e): e is Extract<typeof e, { kind: "tape" }> => e.kind === "tape" && e.claimId === claim.id).at(-1) ?? null })))!;
    expect(await again(a)).toBe(true);
    expect((await readQueue(kv)).queue.items).toHaveLength(1);
    // No pusher: the pass sends nothing and marks nothing.
    const kv2 = new MemoryKv();
    const b = await broken(kv2, ["ETH"]);
    await thesisPass({ kv: kv2, now: NOW, tape: b.tape, fired: [], log: () => {} });
    expect((await b.store.read(ETH))!.theses[0]!.alerted).toEqual({});
  });
});

// ---------- bridges ----------

describe("bridges", () => {
  test("polarity: direction against stance", () => {
    expect(directionPolarity("up", "long")).toBe("confirms");
    expect(directionPolarity("down", "short")).toBe("confirms");
    expect(directionPolarity("down", "long")).toBe("contradicts");
    expect(directionPolarity("up", "short")).toBe("contradicts");
    expect(directionPolarity(null, "long")).toBe("neutral");
    expect(directionPolarity("up", "neutral")).toBe("neutral");
  });

  const ev = (over: Partial<RadarEvent>): RadarEvent => ({ id: "x", t: iso(NOW), coin: "ETH", kind: "move_2sigma", severity: "high", text: "ETH last 1h bar -3.1σ", facts: { z: -3.1 }, ...over });

  test("signals attach to an open thesis only, once, with the signal's direction; never open a thesis", async () => {
    const store = new ThesisStore(new MemoryKv());
    expect(await bridgeSignals({ ...deps(), store }, [ev({})])).toBe(0);
    expect(await readMemory(store, ETH)).toBeNull();
    await revise(store, ETH, rev(), deps());
    const events = [ev({}), ev({ kind: "funding_extreme", t: iso(NOW + 1000), facts: {} }), ev({ coin: "BTC" })];
    expect(await bridgeSignals({ ...deps(), store }, events)).toBe(2);
    expect(await bridgeSignals({ ...deps(), store }, events)).toBe(0);
    const rows = (await readMemory(store, ETH))!.evidence.filter((e) => e.kind === "record");
    expect(rows.map((e) => [e.polarity, (e.source as { table: string }).table])).toEqual([["neutral", "signals"], ["contradicts", "signals"]]);
    expect((rows[1]!.source as { id: string }).id).toMatch(/^signals\/2026-11-29\/120000-ETH-move_2sigma\.json$/);
  });

  test("narrative tags on a scan idea attach once per narrative view", async () => {
    const store = new ThesisStore(new MemoryKv());
    await revise(store, ETH, rev(), deps());
    const tag = { slug: "eth-etf", title: "ETH ETF flows", outcome: "", odds: 0.7, horizon: "long" as const, expected: "up" as const, expectedBy: null, alignment: "with" as const, crowd: null };
    const idea = { coin: "ETH", side: "long", setup: "flush_reversion", narratives: { tags: [tag, { ...tag, slug: "flat", expected: null, alignment: "none" as const }], alignment: "with", note: "" } } as unknown as Idea;
    expect(await bridgeIdeaNarratives({ ...deps(), store }, [idea, { ...idea, coin: "SOL" } as Idea], iso(NOW))).toBe(1);
    expect(await bridgeIdeaNarratives({ ...deps(), store }, [idea], iso(NOW))).toBe(0);
    const row = (await readMemory(store, ETH))!.evidence.find((e) => e.kind === "record")!;
    expect(row).toMatchObject({ polarity: "confirms", source: { table: "narratives", id: "eth-etf" } });
  });
});

// ---------- migration of the old per-coin theses ----------

describe("migration", () => {
  const row = (over: Partial<Thesis> = {}): Thesis => ({ coin: "ETH", bias: "long", text: "Range low holds", invalidation: 1700, review_by: "2026-12-01", updated: iso(NOW - 24 * H), ...over });

  test("invalidation: a price check with a level and a side, else an unknown check", () => {
    expect(legacyInvalidation(row()).check).toEqual({ kind: "price_vs_level", asset: "ETH", op: "<", level: 1700 });
    expect(legacyInvalidation(row({ bias: "short", invalidation: 2500 })).check).toMatchObject({ op: ">", level: 2500 });
    expect(legacyInvalidation(row({ invalidation: null })).check.kind).toBe("unknown");
    expect(legacyInvalidation(row({ bias: "neutral" })).check.kind).toBe("unknown");
  });

  for (const [name, make] of backends)
    test(`once per row version, operator-authored, old rows untouched, racing instances write one revision (${name})`, async () => {
      const store = new ThesisStore(make());
      const rows = [row(), row({ coin: "SOL", bias: "short", text: "", invalidation: null })];
      const frozen = structuredClone(rows);
      const done = await Promise.all([syncLegacy(store, rows, deps()), syncLegacy(new ThesisStore(store.kv), rows, deps())]);
      expect(done.flat().sort()).toEqual(["ETH", "SOL"]);
      expect(rows).toEqual(frozen);
      const eth = (await readMemory(store, ETH))!;
      expect(eth.head).toMatchObject({ author: "operator", stance: "long", summary: "Range low holds", rev: 1, at: rows[0]!.updated });
      expect(eth.claims[0]!.check).toEqual({ kind: "price_vs_level", asset: "ETH", op: "<", level: 1700 });
      expect((await readMemory(store, { kind: "asset", key: "SOL" }))!.claims[0]!.check.kind).toBe("unknown");
      expect(await syncLegacy(new ThesisStore(store.kv), rows, deps())).toEqual([]);
      // The view shows the row as written while the ledger head is that row.
      expect(legacyView(await store.all(), rows)).toEqual([...rows].sort((a, b) => a.coin.localeCompare(b.coin)));
      // An edit on the old page is a new revision that retires only what the last sync added.
      const agent = await revise(store, ETH, rev({ addClaims: [{ kind: "claim", text: "funding positive", check: { kind: "funding_sign", asset: "ETH", sign: "positive" } }] }), deps());
      const edited = [row({ invalidation: 1800, updated: iso(NOW) }), rows[1]!];
      expect(await syncLegacy(store, edited, deps())).toEqual(["ETH"]);
      const after = (await readMemory(store, ETH))!;
      expect(after.thesis.headRev).toBe(3);
      expect(after.claims.map((c) => c.text)).toEqual(["funding positive", expect.stringContaining("1800")]);
      expect(agent.addedClaims[0]!.id).toBe(after.claims[0]!.id);
    });

  test("userTheses: an agent's head shows through in the old shape", async () => {
    const kv = new MemoryKv();
    const rows = [row()];
    expect(await userTheses(kv, rows)).toEqual(rows);
    await revise(new ThesisStore(kv), ETH, rev({ stance: "short", summary: "Lost the range", addClaims: [{ kind: "invalidation", text: "over 2200", check: { kind: "price_vs_level", asset: "ETH", op: ">", level: 2200 } }] }), deps(NOW + H));
    expect(await userTheses(kv, rows)).toEqual([{ coin: "ETH", bias: "short", text: "Lost the range", invalidation: 1700, review_by: "2026-12-01", updated: iso(NOW + H) }]);
  });
});

// ---------- routes ----------

describe("routes", () => {
  async function setup(env: Record<string, string> = {}) {
    const kv = new MemoryKv();
    const ks = new KeyStore(kv);
    const writeKey = (await ks.create("claude", ["journal:read", "journal:write"])).key;
    const readKey = (await ks.create("reader", ["journal:read"])).key;
    const app = createApp({ env, journal: new Journal(kv), readRegimeFn: async (_e, now) => ({ at: now, m: null, error: null }), agent: { editor: null, now: () => NOW } });
    const call = (path: string, init: { method?: string; key?: string; json?: unknown } = {}) =>
      app(new Request(`https://desk.example${path}`, { method: init.method ?? "GET", headers: init.key ? { authorization: `Bearer ${init.key}` } : {}, body: init.json === undefined ? undefined : JSON.stringify(init.json) }));
    return { kv, call, writeKey, readKey };
  }
  const body = { stance: "long", summary: "Range low holds", reason: "first", addClaims: [{ kind: "invalidation", text: "ETH under 2000", check: { kind: "price_vs_level", asset: "ETH", op: "<", level: 2000 } }] };

  test("operator: revise (201 then 200), list, read, close; refusals carry code or field", async () => {
    const { call } = await setup();
    let r = await call("/api/thesis/asset/eth/revise", { method: "POST", json: body });
    expect(r.status).toBe(201);
    const created = await r.json();
    expect(created).toMatchObject({ created: true, thesis: { subject: { kind: "asset", key: "ETH" }, headRev: 1 }, revision: { author: "operator" } });
    expect((await call("/api/thesis/asset/ETH/revise", { method: "POST", json: { ...body, addClaims: [] } })).status).toBe(200);
    // As Vercel delivers it: rewritten to /api/server with the path in __path.
    const list = await (await call("/api/server?__path=/api/thesis&status=open")).json();
    expect(list.items).toHaveLength(1);
    expect(Object.keys(list.items[0]).sort()).toEqual(["claims", "head", "thesis"]);
    const mem = await (await call("/api/thesis/asset/ETH")).json();
    expect(Object.keys(mem).sort()).toEqual(["claims", "evidence", "head", "revisions", "thesis"]);
    r = await call("/api/thesis/asset/ETH/revise", { method: "POST", json: { ...body, addClaims: [], retireClaimIds: [mem.claims[0].id] } });
    expect([r.status, (await r.json()).code]).toEqual([422, "no_invalidation"]);
    r = await call("/api/thesis/asset/ETH/revise", { method: "POST", json: { ...body, bogus: 1 } });
    expect([r.status, (await r.json()).field]).toEqual([400, "bogus"]);
    r = await call("/api/thesis/asset/BTC");
    expect([r.status, (await r.json()).code]).toEqual([404, "not_found"]);
    r = await call(`/api/thesis/${created.thesis.id}/close`, { method: "POST", json: { reason: "done" } });
    expect([r.status, (await r.json()).thesis.status]).toEqual([200, "closed"]);
    r = await call(`/api/thesis/${created.thesis.id}/close`, { method: "POST", json: { reason: "again" } });
    expect([r.status, (await r.json()).code]).toEqual([409, "not_open"]);
  });

  test("agent API: read scope reads, write scope revises as agent, nobody closes with a key", async () => {
    const { call, writeKey, readKey } = await setup();
    expect((await call("/api/v1/thesis/asset/ETH/revise", { method: "POST", key: readKey, json: body })).status).toBe(403);
    const r = await call("/api/v1/thesis/asset/ETH/revise", { method: "POST", key: writeKey, json: body });
    expect(r.status).toBe(201);
    const out = await r.json();
    expect(out.revision.author).toBe("agent");
    expect((await call("/api/v1/thesis/asset/ETH", { key: readKey })).status).toBe(200);
    expect((await (await call("/api/v1/thesis?status=open", { key: readKey })).json()).items).toHaveLength(1);
    const bad = await call("/api/v1/thesis/asset/ETH/revise", { method: "POST", key: writeKey, json: { ...body, retireClaimIds: ["nope"] } });
    expect([bad.status, (await bad.json()).code]).toEqual([422, "retire_not_live"]);
    expect((await call(`/api/v1/thesis/${out.thesis.id}/close`, { method: "POST", key: writeKey, json: { reason: "x" } })).status).toBe(403);
    expect((await call("/api/v1/thesis/asset/SOL", { key: readKey })).status).toBe(404);
  });

  // AGENT_KEY: the research routine's env-held key (src/agent/api.ts). Thesis list, read and revise only.
  const ENV_KEY = "k".repeat(16) + "0123456789abcdef"; // 32 characters
  const others: Array<[string, string, unknown?]> = [
    ["GET", "/api/v1"],
    ["GET", "/api/v1/tools"],
    ["GET", "/api/v1/journal"],
    ["POST", "/api/v1/journal", { raw: "x" }],
    ["GET", "/api/v1/journal/j1"],
    ["PATCH", "/api/v1/journal/j1", { raw: "x" }],
    ["POST", "/api/v1/journal/j1/trades", { trade_id: "t" }],
    ["GET", "/api/v1/propr/account"],
    ["GET", "/api/v1/propr/positions"],
    ["GET", "/api/v1/propr/orders"],
    ["POST", "/api/v1/propr/ladder", { coin: "ETH" }],
    ["POST", "/api/v1/propr/cancel", {}],
    ["POST", "/api/v1/propr/close", {}],
    ["POST", "/api/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" }],
    ["GET", "/api/v1/verdicts"],
  ];

  test("the inbox feed token reads the live inbox and nothing else, for the current or the last UTC hour only", async () => {
    const { inboxFeedToken } = await import("../src/agent/api.ts");
    const { call } = await setup({ AGENT_KEY: ENV_KEY });
    const tok = inboxFeedToken(ENV_KEY, NOW);
    let r = await call(`/api/v1/inbox?state=live&sort=edge&feed=${tok}`);
    expect(r.status).toBe(200);
    expect(Array.isArray((await r.json()).items)).toBe(true);
    // As Vercel delivers it, and with last hour's token.
    expect((await call(`/api/server?__path=/api/v1/inbox&feed=${inboxFeedToken(ENV_KEY, NOW - 3_600_000)}`)).status).toBe(200);
    // Two hours old, another key, or no key on the server: refused.
    expect((await call(`/api/v1/inbox?feed=${inboxFeedToken(ENV_KEY, NOW - 2 * 3_600_000)}`)).status).toBe(401);
    expect((await call(`/api/v1/inbox?feed=${inboxFeedToken("x".repeat(40), NOW)}`)).status).toBe(401);
    expect((await (await setup()).call(`/api/v1/inbox?feed=${tok}`)).status).toBe(401);
    // Any other route or method: refused, the token never stands in for the key.
    for (const [method, path] of [["POST", "/api/v1/inbox"], ["GET", "/api/v1/inbox/S1"], ["GET", "/api/v1/thesis"], ["GET", "/api/v1/journal"], ["GET", "/api/v1/setups"]] as const) {
      r = await call(`${path}?feed=${tok}`, { method, json: method === "POST" ? { coin: "BTC", side: "long" } : undefined });
      expect([method, path, r.status]).toEqual([method, path, 401]);
    }
    // The token is not the key, and the response never carries it.
    expect(tok).not.toContain(ENV_KEY);
    expect(JSON.stringify(await (await call(`/api/v1/inbox?feed=${tok}`)).json())).not.toContain(ENV_KEY);
  });

  test("the same feed token reads the HTF and LTF frames, read only, and no frame write", async () => {
    const { inboxFeedToken } = await import("../src/agent/api.ts");
    const { call } = await setup({ AGENT_KEY: ENV_KEY });
    const tok = inboxFeedToken(ENV_KEY, NOW);
    let r = await call(`/api/v1/frames?feed=${tok}`);
    expect(r.status).toBe(200);
    const body = await r.json();
    expect(body).toHaveProperty("frames");
    expect(JSON.stringify(body)).not.toContain(ENV_KEY);
    // As Vercel delivers it, and with last hour's token.
    expect((await call(`/api/server?__path=/api/v1/frames&feed=${inboxFeedToken(ENV_KEY, NOW - 3_600_000)}`)).status).toBe(200);
    // Stale or foreign tokens, and no key on the server: refused.
    expect((await call(`/api/v1/frames?feed=${inboxFeedToken(ENV_KEY, NOW - 2 * 3_600_000)}`)).status).toBe(401);
    expect((await call(`/api/v1/frames?feed=${inboxFeedToken("x".repeat(40), NOW)}`)).status).toBe(401);
    expect((await (await setup()).call(`/api/v1/frames?feed=${tok}`)).status).toBe(401);
    // Writes to the frames stay behind the key.
    for (const [method, path] of [["PUT", "/api/v1/frames/htf"], ["PUT", "/api/v1/frames/glassnode"], ["POST", "/api/v1/frames"], ["GET", "/api/v1/frames/htf"]] as const) {
      r = await call(`${path}?feed=${tok}`, { method, json: method === "GET" ? undefined : { markdown: "x", reason: "x" } });
      expect([method, path, r.status]).toEqual([method, path, 401]);
    }
  });

  test("AGENT_KEY lists, reads and revises theses as agent", async () => {
    const { call, kv } = await setup({ AGENT_KEY: ENV_KEY });
    const r = await call("/api/v1/thesis/asset/ETH/revise", { method: "POST", key: ENV_KEY, json: body });
    expect(r.status).toBe(201);
    expect((await r.json()).revision.author).toBe("agent");
    expect((await call("/api/v1/thesis/asset/ETH", { key: ENV_KEY })).status).toBe(200);
    expect((await (await call("/api/server?__path=/api/v1/thesis&status=open", { key: ENV_KEY })).json()).items).toHaveLength(1);
    const log = (await readAudit(kv, 10)) as Array<{ key_id: string | null; tool: string }>;
    expect(log.filter((a) => a.key_id === "env:THESIS_AGENT_KEY").map((a) => a.tool).sort()).toEqual(["thesis_list", "thesis_read", "thesis_revise"]);
  });

  test("AGENT_KEY also lists and acks radar signals; the desk's session mirrors both", async () => {
    const { call, kv, readKey } = await setup({ AGENT_KEY: ENV_KEY });
    const { WatchQueue, toQueued } = await import("../src/watch/queue.ts");
    const event: RadarEvent = { id: "e", t: "2026-11-29T19:00:20.000Z", coin: "BTC", kind: "move_2sigma", severity: "medium", text: "BTC 2σ", facts: {} };
    await new WatchQueue(kv).sync([toQueued({ event, asset: null, snapshot: null, narratives: [], generatedAt: "" })], { regime: null, profiles: null, at: "" });
    const id = "2026-11-29T190020-BTC-move_2sigma";
    const list = await (await call("/api/server?__path=/api/v1/signals&unreviewed=1&limit=5", { key: ENV_KEY })).json();
    expect([list.unreviewed, list.items.map((x: { id: string }) => x.id)]).toEqual([1, [id]]);
    expect((await call("/api/v1/signals/ack", { method: "POST", key: readKey, json: { ids: [id] } })).status).toBe(403);
    let r = await call("/api/v1/signals/ack", { method: "POST", key: ENV_KEY, json: { ids: [id, "nope"] } });
    expect([r.status, (await r.json()).unknown]).toEqual([200, ["nope"]]);
    r = await call("/api/v1/signals/ack", { method: "POST", key: ENV_KEY, json: { ids: [id] } });
    expect((await r.json()).already).toEqual([id]);
    expect((await call("/api/v1/signals/ack", { method: "POST", key: ENV_KEY, json: { ids: [] } })).status).toBe(400);
    expect((await call("/api/v1/signals", { method: "DELETE", key: ENV_KEY })).status).toBe(404);
    // The operator's session routes (no desk password in this setup, so no sign-in needed).
    expect((await (await call("/api/signals?unreviewed=1")).json()).items).toEqual([]);
    expect((await call("/api/signals/ack", { method: "POST", json: { ids: "x" } })).status).toBe(400);
  });

  test("AGENT_KEY reads the volatility windows (GET /api/v1/windows), as prompts/routine.md has it do", async () => {
    const { call } = await setup({ AGENT_KEY: ENV_KEY });
    const r = await call("/api/v1/windows", { key: ENV_KEY });
    expect(r.status).toBe(200);
    const w = await r.json();
    expect(["event", "outlier", "session", "quiet"]).toContain(w.state);
    expect(Array.isArray(w.lines)).toBe(true);
  });

  test("AGENT_KEY reads the trapped-side map (GET /api/v1/coins/:coin/forced)", async () => {
    const { call } = await setup({ AGENT_KEY: ENV_KEY });
    const r = await call("/api/v1/coins/BTC/forced", { key: ENV_KEY });
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ coin: "BTC", forced: null, note: expect.stringContaining("no map yet") });
    expect((await call("/api/v1/coins/forced", { key: ENV_KEY })).status).toBe(200);
  });

  test("AGENT_KEY reads the sector baskets (GET /api/v1/sectors); off the watch's server they say where they live", async () => {
    const { call } = await setup({ AGENT_KEY: ENV_KEY });
    const r = await call("/api/v1/sectors", { key: ENV_KEY });
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ asOf: null, sectors: [], note: expect.stringContaining("server that runs the watch") });
  });

  test("every REST route of a tool AGENT_KEY may call passes its path gate", async () => {
    const { AGENT_KEY_PATHS } = await import("../src/agent/api.ts");
    const routes = ["/api/v1/thesis", "/api/v1/thesis/asset/ETH", "/api/v1/thesis/asset/ETH/revise", "/api/v1/signals", "/api/v1/signals/ack", "/api/v1/setups", "/api/v1/macro", "/api/v1/windows", "/api/v1/goals", "/api/v1/goals/g1", "/api/v1/goals/g1/revise", "/api/v1/inbox", "/api/v1/inbox/s1", "/api/v1/inbox/s1/annotate", "/api/v1/inbox/s1/read", "/api/v1/inbox/s1/hold", "/api/v1/coins/BTC/forced", "/api/v1/coins/forced", "/api/v1/sectors", "/api/v1/relay"];
    expect(routes.filter((p) => !AGENT_KEY_PATHS.test(p))).toEqual([]);
    expect(["/api/v1/verdicts", "/api/v1/journal", "/api/v1/propr/orders", "/api/v1/windowsx"].filter((p) => AGENT_KEY_PATHS.test(p))).toEqual([]);
  });

  test("AGENT_KEY is refused on close and on every other agent route", async () => {
    const { call, writeKey } = await setup({ AGENT_KEY: ENV_KEY });
    const created = await (await call("/api/v1/thesis/asset/ETH/revise", { method: "POST", key: writeKey, json: body })).json();
    const close = await call(`/api/v1/thesis/${created.thesis.id}/close`, { method: "POST", key: ENV_KEY, json: { reason: "x" } });
    expect([close.status, (await close.json()).code]).toEqual([403, "operator_only"]);
    for (const [method, path, json] of others) {
      const r = await call(path, { method, key: ENV_KEY, json });
      expect([path, r.status, (await r.json()).code]).toEqual([path, 403, "agent_key_scope"]);
    }
    // A thesis path that is no route: no tool to reach.
    expect((await call("/api/v1/thesis/asset/ETH", { method: "DELETE", key: ENV_KEY })).status).toBe(404);
    expect((await call("/api/v1/thesis")).status).toBe(401);
  });

  test("the key's old name still works alone, an empty AGENT_KEY falls back to it, and AGENT_KEY wins when both are set", async () => {
    const other = "o".repeat(40);
    const opens = async (env: Record<string, string>, key: string) => (await (await setup(env)).call("/api/v1/thesis", { key })).status;
    expect(await opens({ THESIS_AGENT_KEY: ENV_KEY }, ENV_KEY)).toBe(200);
    expect(await opens({ AGENT_KEY: " ", THESIS_AGENT_KEY: ENV_KEY }, ENV_KEY)).toBe(200);
    expect(await opens({ AGENT_KEY: ENV_KEY, THESIS_AGENT_KEY: other }, ENV_KEY)).toBe(200);
    expect(await opens({ AGENT_KEY: ENV_KEY, THESIS_AGENT_KEY: other }, other)).toBe(401);
  });

  test("AGENT_KEY is off when unset or shorter than 32 characters; tsk_ keys are unchanged", async () => {
    for (const env of [{}, { AGENT_KEY: ENV_KEY.slice(1) }, { AGENT_KEY: "   " }] as Array<Record<string, string>>) {
      const { call, writeKey, readKey } = await setup(env);
      expect((await call("/api/v1/thesis", { key: ENV_KEY })).status).toBe(401);
      expect((await call("/api/v1/thesis", { key: ENV_KEY.slice(1) })).status).toBe(401);
      expect((await call("/api/v1/thesis/asset/ETH/revise", { method: "POST", key: writeKey, json: body })).status).toBe(201);
      expect((await call("/api/v1/thesis", { key: readKey })).status).toBe(200);
    }
    // Set: a near miss is not the key; tsk_ keys keep every route their scopes allow.
    const { call, writeKey } = await setup({ AGENT_KEY: ENV_KEY });
    expect((await call("/api/v1/thesis", { key: ENV_KEY.slice(0, -1) + "X" })).status).toBe(401);
    expect((await call("/api/v1/thesis", { key: `${ENV_KEY}x` })).status).toBe(401);
    expect((await call("/api/v1/journal", { key: writeKey })).status).toBe(200);
    expect((await call("/api/v1/tools", { key: writeKey })).status).toBe(200);
  });
});
