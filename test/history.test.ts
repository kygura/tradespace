// The off-server history in Turso (src/history/turso.ts), its first fill (src/history/backfill.ts), the daily document
// snapshot (src/history/docs.ts) and its restore (src/history/restore.ts).
import { afterEach, describe, expect, test } from "bun:test";
import { backfillHistory } from "../src/history/backfill.ts";
import { DOC_KEYS, docKind, snapshotDocs } from "../src/history/docs.ts";
import { ACTIVE_KEY } from "../src/algo/store.ts";
import { outsideKey } from "../src/engine/outside.ts";
import { LEDGER_KEY } from "../src/flow-ledger.ts";
import { STANDING_KEY } from "../src/say/waiting.ts";
import { MODES_KEY } from "../src/engine/modes.ts";
import { ENGINE_LOG_KEY } from "../src/engine/executor.ts";
import { RESTING_KEY } from "../src/engine/expiry.ts";
import { PROPOSALS_KEY } from "../src/exec/approvals.ts";
import { INBOX_STATE_KEY } from "../src/desk/inbox-store.ts";
import { ROSTER_KEY } from "../src/desk/roster.ts";
import { UPKEEP_KEY } from "../src/guard/upkeep.ts";
import { COOLDOWN_KEY } from "../src/journal/cooldown.ts";
import { ledgerKey } from "../src/desk/balances.ts";
import { applyRestore, planRestore } from "../src/history/restore.ts";
import { CONFLICT_TRIES, OffHistory, TursoHistory, httpUrl, historyFromEnv, historyKeepMs, resetHistory } from "../src/history/turso.ts";
import { framesVersion } from "../src/desk/frames.ts";
import { GUARD_KEY } from "../src/guard/propr-guard.ts";
import { MemoryKv, journalVersion, writeJournal } from "../src/journal/store.ts";
import { makeUpkeep } from "../src/server/upkeep.ts";
import { CAL_WINDOWS } from "../src/verdicts/calibration.ts";
import { mergeHistory } from "../src/verdicts/read.ts";
import { PAYLOAD_KEY, signalRow } from "../src/watch/queue.ts";
import { fakeTurso } from "./fixtures/turso.ts";

const D = 86_400_000;
afterEach(() => resetHistory());

describe("historyFromEnv", () => {
  test("off without both settings, or with an address that isn't a database's", () => {
    expect(historyFromEnv({}).on).toBe(false);
    expect(historyFromEnv({ TURSO_DATABASE_URL: "libsql://x-y.turso.io" }).on).toBe(false);
    expect(historyFromEnv({ TURSO_DATABASE_URL: "javascript:alert(1)", TURSO_AUTH_TOKEN: "t" }, { log: () => {} }).on).toBe(false);
    const h = historyFromEnv({ TURSO_DATABASE_URL: "libsql://tradespace-history-me.turso.io", TURSO_AUTH_TOKEN: "t" }) as TursoHistory;
    expect(h.on).toBe(true);
    expect(h.writeMode).toBe("concurrent");
    expect(httpUrl("turso://tradespace-history-me.aws-eu-west-1.turso.io/")).toBe("https://tradespace-history-me.aws-eu-west-1.turso.io");
  });

  test("HISTORY_KEEP is a timeframe: 90d by default, 90d (calibration's longest window) to 3y", () => {
    expect(historyKeepMs({})).toBe(90 * D);
    expect(historyKeepMs({ HISTORY_KEEP: "180d" })).toBe(180 * D);
    expect(historyKeepMs({ HISTORY_KEEP: "30d" })).toBe(90 * D);
    expect(historyKeepMs({ HISTORY_KEEP: "1d" })).toBe(90 * D);
    expect(historyKeepMs({ HISTORY_KEEP: "2000d" })).toBe(3 * 365 * D);
    expect(Math.max(...CAL_WINDOWS) * D).toBeLessThanOrEqual(historyKeepMs({ HISTORY_KEEP: "1d" }));
  });

});

describe("TursoHistory", () => {
  const make = (fail = false, logs: string[] = [], o: Parameters<typeof fakeTurso>[0] = {}) => {
    const t = fakeTurso({ fail, ...o });
    return { t, h: new TursoHistory("libsql://db-org.turso.io", "tok", 90 * D, t.client, (m) => logs.push(m)) };
  };
  const rec = (id: string, at: string) => ({ id, at, coin: "BTC", kind: "funding_extreme", verdict: "watch", side: "long", pTarget: 0.4, reason: "r" });

  test("verdicts are written once and read back newest first within the window", async () => {
    const { t, h } = make();
    await h.verdicts([rec("a", "2026-12-01T00:00:00Z"), rec("b", "2026-12-10T00:00:00Z")].map((r) => ({ in: r, rec: r })));
    await h.verdicts([{ in: rec("a", "2026-12-01T00:00:00Z"), rec: { ...rec("a", "2026-12-01T00:00:00Z"), reason: "changed" } }]);
    expect(t.db.query("SELECT COUNT(*) AS n FROM verdicts").get()).toEqual({ n: 2 });
    const back = (await h.verdictsSince(Date.parse("2026-11-30T00:00:00Z"))) as Array<{ id: string; reason: string }>;
    expect(back.map((x) => x.id)).toEqual(["b", "a"]);
    expect(back[1]!.reason).toBe("r");
    expect((await h.verdictsSince(Date.parse("2026-12-05T00:00:00Z"))).length).toBe(1);
    // Writes are concurrent transactions; the schema and reads commit statement by statement.
    expect(t.modes.filter((m) => m !== "none").every((m) => m === "concurrent")).toBe(true);
    expect(t.modes).toContain("none");
  });

  test("a concurrent clash is rolled back and retried; only too many in a row lose the chunk", async () => {
    const logs: string[] = [];
    const { t, h } = make(false, logs, { clashes: 2 });
    await h.verdicts([{ in: rec("a", "2026-12-01T00:00:00Z"), rec: rec("a", "2026-12-01T00:00:00Z") }]);
    expect(t.db.query("SELECT COUNT(*) AS n FROM verdicts").get()).toEqual({ n: 1 });
    expect(h.stats.conflicts).toBe(2);
    expect(h.stats.failures).toBe(0);
    const worse = make(false, logs, { clashes: CONFLICT_TRIES });
    await worse.h.verdicts([{ in: rec("b", "2026-12-01T00:00:00Z"), rec: rec("b", "2026-12-01T00:00:00Z") }]);
    expect(worse.t.db.query("SELECT COUNT(*) AS n FROM verdicts").get()).toEqual({ n: 0 });
    expect(worse.h.stats.failures).toBe(1);
  });

  test("a database that refuses concurrent transactions drops to one writer at a time, and says so once", async () => {
    const logs: string[] = [];
    const { t, h } = make(false, logs, { noConcurrent: true });
    await h.verdicts([{ in: rec("a", "2026-12-01T00:00:00Z"), rec: rec("a", "2026-12-01T00:00:00Z") }]);
    await h.verdicts([{ in: rec("b", "2026-12-02T00:00:00Z"), rec: rec("b", "2026-12-02T00:00:00Z") }]);
    expect(t.db.query("SELECT COUNT(*) AS n FROM verdicts").get()).toEqual({ n: 2 });
    expect(h.writeMode).toBe("immediate");
    expect(t.modes.filter((m) => m === "concurrent").length).toBe(1);
    expect(logs.filter((l) => l.includes("refuses concurrent")).length).toBe(1);
    expect(logs.filter((l) => l.startsWith("history: first write landed")).length).toBe(1);
    expect(logs.find((l) => l.startsWith("history: first write landed"))).toContain("into verdicts as immediate");
    expect(h.stats.failures).toBe(0);
  });

  test("a once-only job whose writes fail leaves no marker, so the next run tries again", async () => {
    const logs: string[] = [];
    const { t, h } = make(false, logs);
    let calls = 0;
    const r = rec("x", "2026-12-01T00:00:00Z");
    const bad = async () => {
      calls++;
      await h.verdicts([{ in: r, rec: r }]);
    };
    let refuse = true;
    const orig = t.client.batch;
    t.client.batch = async (stmts, mode) => {
      if (refuse && stmts.some((x) => x.sql.startsWith("INSERT OR IGNORE INTO verdicts"))) throw new Error("HTTP error! status: 400");
      return orig(stmts, mode);
    };
    expect(await h.once("job", bad)).toBe(false);
    expect(logs.some((l) => l.includes("job failed"))).toBe(true);
    refuse = false;
    expect(await h.once("job", bad)).toBe(true);
    expect(await h.once("job", bad)).toBe(false);
    expect(calls).toBe(2);
  });

  test("signals and document snapshots land in their tables, repeats ignored; no stop map or sector table is made", async () => {
    const { t, h } = make();
    const sig = { id: "s1", ts: "2026-12-10T00:00:00Z", coin: "ETH", kind: "oi_drop", severity: "high", side: "short", px: 1350.5, text: "ETH OI -8%", facts: { oiPct: -8 } };
    await h.signals([sig, sig]);
    await h.docs([{ key: "journal", at: 5, value: { trades: [] } }, { key: "journal", at: 5, value: { trades: [1] } }, { key: "gone", at: 5, value: null }]);
    expect(t.db.query("SELECT coin, kind, side, px, facts FROM signals").get()).toEqual({ coin: "ETH", kind: "oi_drop", side: "short", px: 1350.5, facts: '{"oiPct":-8}' });
    expect(t.db.query("SELECT key, at_ms, json FROM docs").all()).toEqual([{ key: "journal", at_ms: 5, json: '{"trades":[]}' }]);
    const tables = (t.db.query("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>).map((x) => x.name);
    expect(tables).toEqual(["docs", "meta", "signals", "verdicts"]);
    expect((t.db.query("SELECT name FROM sqlite_master WHERE name = 'docs_at'").get() as { name: string }).name).toBe("docs_at");
    expect(h.stats.failures).toBe(0);
  });

  test("signalsSince reads the signal rows back, newest first, facts parsed", async () => {
    const { h } = make();
    await h.signals([
      { id: "a", ts: "2026-12-01T00:00:00Z", coin: "ETH", kind: "oi_drop", severity: "high", side: "short", px: 1300, text: "x", facts: { oiPct: -8 } },
      { id: "b", ts: "2026-12-10T00:00:00Z", coin: "BTC", kind: "funding_spread", severity: "low", side: null, px: null, text: "y", facts: null },
    ]);
    const back = await h.signalsSince(Date.parse("2026-11-30T00:00:00Z"));
    expect(back).toEqual([
      { id: "b", ts: "2026-12-10T00:00:00.000Z", coin: "BTC", kind: "funding_spread", severity: "low", side: null, px: null, text: "y", facts: null },
      { id: "a", ts: "2026-12-01T00:00:00.000Z", coin: "ETH", kind: "oi_drop", severity: "high", side: "short", px: 1300, text: "x", facts: { oiPct: -8 } },
    ]);
    expect((await h.signalsSince(Date.parse("2026-12-05T00:00:00Z"))).map((x) => x.id)).toEqual(["b"]);
  });

  test("a failed write is logged once and never throws; a failed read gives nothing", async () => {
    const logs: string[] = [];
    const { h } = make(true, logs);
    await h.signals([{ id: "s", ts: "2026-12-10T00:00:00Z", coin: "E", kind: "k", severity: "low", side: null, px: null, text: "", facts: null }]);
    await h.docs([{ key: "journal", at: 1, value: {} }]);
    expect(h.stats.failures).toBe(2);
    expect(logs.filter((l) => l.startsWith("history write failed")).length).toBe(1);
    expect(await h.verdictsSince(0)).toEqual([]);
    expect(await h.signalsSince(0)).toEqual([]);
  });

  test("the prune drops verdicts, signals and snapshots past 90 days, at most once a day, and leaves the old tables alone", async () => {
    const { t, h } = make();
    const now = Date.parse("2026-12-16T00:00:00Z");
    // The tables an older layout made: still there, never pruned or dropped.
    t.db.run("CREATE TABLE stop_maps (coin TEXT NOT NULL, map TEXT NOT NULL, ts_ms INTEGER NOT NULL, PRIMARY KEY (coin, map, ts_ms))");
    t.db.run("CREATE TABLE sector_rows (coin TEXT NOT NULL, ts_ms INTEGER NOT NULL, PRIMARY KEY (coin, ts_ms))");
    t.db.run("INSERT INTO stop_maps VALUES ('BTC', 'liq', ?)", [now - 400 * D]);
    t.db.run("INSERT INTO sector_rows VALUES ('ZEC', ?)", [now - 400 * D]);
    const sig = (id: string, at: number) => ({ id, ts: new Date(at).toISOString(), coin: "E", kind: "k", severity: "low", side: null, px: null, text: "", facts: null });
    await h.signals([sig("old", now - 91 * D), sig("new", now - 10 * D)]);
    await h.docs([{ key: "journal", at: now - 91 * D, value: {} }, { key: "journal", at: now - 89 * D, value: {} }]);
    await h.verdicts([{ in: rec("old", new Date(now - 91 * D).toISOString()), rec: {} }]);
    const prunes: string[] = [];
    const orig = t.client.batch;
    t.client.batch = async (stmts, mode) => {
      for (const x of stmts) if (/^DELETE/.test(x.sql)) prunes.push(`${x.sql} [${x.args!.join(",")}]`);
      return orig(stmts, mode);
    };
    expect(await h.maybePrune(now)).toBe(3);
    const cutoff = now - 90 * D;
    expect(prunes).toEqual([`DELETE FROM verdicts WHERE at_ms < ? [${cutoff}]`, `DELETE FROM signals WHERE ts_ms < ? [${cutoff}]`, `DELETE FROM docs WHERE at_ms < ? [${cutoff}]`]);
    expect(t.db.query("SELECT id FROM signals").all()).toEqual([{ id: "new" }]);
    expect(t.db.query("SELECT COUNT(*) AS n FROM docs").get()).toEqual({ n: 1 });
    expect(t.db.query("SELECT COUNT(*) AS n FROM verdicts").get()).toEqual({ n: 0 });
    expect(t.db.query("SELECT COUNT(*) AS n FROM stop_maps").get()).toEqual({ n: 1 });
    expect(t.db.query("SELECT COUNT(*) AS n FROM sector_rows").get()).toEqual({ n: 1 });
    await h.signals([sig("older", now - 500 * D)]);
    expect(await h.maybePrune(now + 1000)).toBe(0);
    expect(await h.maybePrune(now + D)).toBe(1);
  });

  test("the first fill copies the live verdicts once, whole, with their crowd readings put back", async () => {
    const { h } = make();
    const kv = new MemoryKv();
    await kv.set("signals:verdicts", { items: [{ ...rec("v1", "2026-12-15T00:00:00Z"), crowd: { src: [], proof: [] }, crowdStored: true }], updatedAt: null });
    await kv.hset("signals:verdicts:src", { v1: { src: [{ venue: "hyperliquid" }], proof: ["p"] } });
    const first = await backfillHistory(h, { kv });
    expect(first).toEqual({ verdicts: 1 });
    expect(await backfillHistory(h, { kv })).toBeNull();
    const [row] = (await h.verdictsSince(0)) as Array<{ crowd: { src: unknown[] }; crowdStored?: true }>;
    expect(row!.crowd.src).toEqual([{ venue: "hyperliquid" }]);
    expect(row!.crowdStored).toBeUndefined();
  });

  test("daily runs a job at most once per UTC day, and again the next hour when a write failed", async () => {
    const logs: string[] = [];
    const { t, h } = make(false, logs);
    const now = Date.parse("2026-12-16T10:00:00Z");
    let calls = 0;
    const job = async () => {
      calls++;
      await h.docs([{ key: "journal", at: now + calls, value: { n: calls } }]);
    };
    expect(await h.daily("docs", now, job)).toBe(true);
    expect(await h.daily("docs", now + 3_600_000, job)).toBe(false);
    // A second process (a restart) reads the marker: still today, no run.
    const other = new TursoHistory("libsql://db-org.turso.io", "tok", 90 * D, t.client, () => {});
    expect(await other.daily("docs", now + 2 * 3_600_000, job)).toBe(false);
    expect(calls).toBe(1);
    // The next UTC day it runs again; a failed write leaves the marker, so the next hour retries.
    let refuse = true;
    const orig = t.client.batch;
    t.client.batch = async (stmts, mode) => {
      if (refuse && stmts.some((x) => x.sql.startsWith("INSERT OR IGNORE INTO docs"))) throw new Error("HTTP error! status: 400");
      return orig(stmts, mode);
    };
    expect(await h.daily("docs", now + 14 * 3_600_000, job)).toBe(false);
    expect(logs.some((l) => l.includes("history docs failed"))).toBe(true);
    refuse = false;
    expect(await h.daily("docs", now + 15 * 3_600_000, job)).toBe(true);
    expect(await h.daily("docs", now + 16 * 3_600_000, job)).toBe(false);
    expect(calls).toBe(3);
  });
});

describe("the daily document snapshot and its restore", () => {
  const NOW = Date.parse("2026-12-16T10:00:00Z");
  const make = () => {
    const t = fakeTurso();
    return { t, h: new TursoHistory("libsql://db-org.turso.io", "tok", 90 * D, t.client, () => {}) };
  };
  async function seeded() {
    const kv = new MemoryKv();
    await writeJournal(kv, { trades: [{ id: "t1" }] } as never);
    await kv.set("journal:meta", { lastSync: "x" });
    await kv.set(GUARD_KEY, { positions: { a: 1 } });
    await kv.setIfVersion("desk:inbox", 0, { items: [{ id: "i1" }] });
    await kv.push("desk:setups", { id: "old" }, 500);
    await kv.push("desk:setups", { id: "new" }, 500);
    await kv.set("desk:frame:htf", { bias: "long" });
    await kv.setIfVersion("goal:index", 0, { goals: [{ id: "g1", title: "G", status: "active", updatedAt: "x" }] });
    await kv.setIfVersion("goal:d:g1", 0, { id: "g1", title: "G" });
    await kv.setIfVersion("thesis:index", 0, { subjects: { "asset:ETH": ["th1"] } });
    await kv.setIfVersion("thesis:s:asset:ETH", 0, { subject: "asset:ETH", theses: [] });
    await kv.setIfVersion("signals:verdicts", 0, { items: [], updatedAt: null });
    await kv.set("agent:journal", [{ id: "je_1", kind: "lesson" }]);
    await kv.set("goal:chat:g1", [{ role: "user", text: "x" }]);
    await kv.set("server:file:desk/breakevens.json", { at: 1, text: "{}" });
    return kv;
  }

  test("the fixed keys match their stores' own names", () => {
    expect(DOC_KEYS.map((d) => d.key)).toContain(GUARD_KEY);
    expect(docKind("goal:d:abc")).toBe("versioned");
    expect(docKind("thesis:s:asset:BTC")).toBe("versioned");
    expect(docKind("desk:setups")).toBe("list");
    const held = Object.fromEntries(DOC_KEYS.map((d) => [d.key, d.kind]));
    expect(held).toMatchObject({ [MODES_KEY]: "versioned", [ENGINE_LOG_KEY]: "versioned", [RESTING_KEY]: "versioned", [PROPOSALS_KEY]: "versioned", [INBOX_STATE_KEY]: "plain", [ROSTER_KEY]: "plain", [UPKEEP_KEY]: "plain", [COOLDOWN_KEY]: "plain" });
    expect(docKind(ledgerKey("propr-1"))).toBe("plain");
    expect(docKind("desk:cases")).toBe("versioned");
    expect(docKind("keys:audit")).toBeNull();
  });

  test("takes every key the store holds (goals and theses by their index), skips absent ones, once a UTC day", async () => {
    const { t, h } = make();
    const kv = await seeded();
    const logs: string[] = [];
    const keys = await snapshotDocs(h, kv, NOW, (m) => logs.push(m));
    expect(keys!.sort()).toEqual(["agent:journal", "desk:frame:htf", "desk:inbox", "desk:setups", "goal:chat:g1", "goal:d:g1", "goal:index", "guard:propr", "journal", "journal:meta", "server:file:desk/breakevens.json", "signals:verdicts", "thesis:index", "thesis:s:asset:ETH"]);
    expect(logs).toEqual(["history: daily snapshot of 14 store document(s)"]);
    expect(await snapshotDocs(h, kv, NOW + 13 * 3_600_000)).toBeNull(); // 23:00 the same UTC day
    expect(t.db.query("SELECT COUNT(DISTINCT at_ms) AS n FROM docs").get()).toEqual({ n: 1 });
    expect((await snapshotDocs(h, kv, NOW + 14 * 3_600_000))!.length).toBe(14); // 00:00 the next day
    expect(t.db.query("SELECT COUNT(DISTINCT at_ms) AS n FROM docs").get()).toEqual({ n: 2 });
    expect(await snapshotDocs(new OffHistory(), kv, NOW)).toBeNull();
  });

  test("restore round trip: each kind goes back the way its writers write it; dry by default", async () => {
    const { h } = make();
    const src = await seeded();
    await snapshotDocs(h, src, NOW);
    await writeJournal(src, { trades: [] } as never);
    await snapshotDocs(h, src, NOW + D);
    const list = await h.docsList();
    expect(list.filter((x) => x.key === "journal").map((x) => x.at)).toEqual([NOW + D, NOW]);

    const kv = new MemoryKv();
    await kv.setIfVersion("desk:inbox", 0, { items: [] });
    await kv.push("desk:setups", { id: "stray" }, 500);
    // The newest snapshot, or the one at or before --at.
    expect(((await planRestore(h, kv, "journal"))!.value as { trades: unknown[] }).trades).toEqual([]);
    const j = (await planRestore(h, kv, "journal", NOW + 1000))!;
    expect([j.kind, j.at, j.current, (j.value as { trades: unknown[] }).trades]).toEqual(["plain", NOW, "absent", [{ id: "t1" }]]);
    expect(await planRestore(h, kv, "journal", NOW - 1)).toBeNull();
    await expect(planRestore(h, kv, "keys:audit")).rejects.toThrow("not a key the daily snapshot takes");
    expect(await kv.get("journal")).toBeNull(); // planning writes nothing

    await applyRestore(kv, j);
    expect(await kv.get("journal")).toEqual({ trades: [{ id: "t1" }] });
    expect(await journalVersion(kv)).toBe(1);
    const inbox = (await planRestore(h, kv, "desk:inbox"))!;
    expect(inbox.current).toBe("present");
    await applyRestore(kv, inbox);
    expect(await kv.getVersioned("desk:inbox")).toEqual({ value: { items: [{ id: "i1" }] }, version: 2 });
    await applyRestore(kv, (await planRestore(h, kv, "desk:setups"))!);
    expect(await kv.list("desk:setups", 10)).toEqual([{ id: "new" }, { id: "old" }]);
    await applyRestore(kv, (await planRestore(h, kv, "desk:frame:htf"))!);
    expect([await kv.get("desk:frame:htf"), await framesVersion(kv)]).toEqual([{ bias: "long" }, 1]);
    await applyRestore(kv, (await planRestore(h, kv, "thesis:s:asset:ETH"))!);
    expect((await kv.getVersioned("thesis:s:asset:ETH")).value).toEqual({ subject: "asset:ETH", theses: [] });
  });
});

describe("the records of orders and instructions in the snapshot", () => {
  test("are taken for the accounts on the roster and go back; running algos go back paused", async () => {
    const t = fakeTurso();
    const h = new TursoHistory("libsql://db-org.turso.io", "tok", 90 * D, t.client, () => {});
    const src = new MemoryKv();
    await src.set("desk:roster", { accounts: [{ id: "hl-1" }, { id: "m1" }] });
    const docs: Record<string, unknown> = { [STANDING_KEY]: [{ id: "s1" }], [outsideKey("m1")]: [{ id: "T1" }], "hl:orders:hl-1": [{ intentId: "i1" }], [ACTIVE_KEY]: { a: { id: "a", status: "running" }, b: { id: "b", want: "cancel" } } };
    for (const [k, v] of Object.entries(docs)) await src.setIfVersion(k, 0, v);
    await src.set(LEDGER_KEY, [{ id: "e1" }]);
    const at = Date.parse("2026-12-16T10:00:00Z");
    expect((await snapshotDocs(h, src, at))!.sort()).toEqual([...Object.keys(docs), LEDGER_KEY, "desk:roster"].sort());
    const kv = new MemoryKv();
    for (const k of [...Object.keys(docs), LEDGER_KEY]) await applyRestore(kv, (await planRestore(h, kv, k))!);
    for (const k of Object.keys(docs).filter((x) => x !== ACTIVE_KEY)) expect((await kv.getVersioned(k)).value).toEqual(docs[k]);
    expect(await kv.get(LEDGER_KEY)).toEqual([{ id: "e1" }]);
    expect((await kv.getVersioned(ACTIVE_KEY)).value).toEqual({ a: { id: "a", status: "running", want: "pause" }, b: { id: "b", want: "cancel" } });
  });
});

describe("the server's hourly upkeep", () => {
  test("drops orphan payloads once a UTC day, and with Turso fills, snapshots and prunes", async () => {
    const kv = new MemoryKv();
    await kv.hset(PAYLOAD_KEY, { orphan: { x: 1 } });
    let now = Date.parse("2026-12-16T10:00:00Z");
    const t = fakeTurso();
    const h = new TursoHistory("libsql://db-org.turso.io", "tok", 90 * D, t.client, () => {});
    await kv.set("journal", { trades: [] });
    const logs: string[] = [];
    const upkeep = makeUpkeep({ kv, hist: h, log: (m) => logs.push(m), now: () => now });
    await upkeep();
    expect(await kv.hkeys(PAYLOAD_KEY)).toEqual([]);
    expect(logs).toContain("queue: dropped 1 orphan signal payload(s)");
    expect(logs).toContain("history: daily snapshot of 1 store document(s)");
    expect(t.db.query("SELECT key FROM meta ORDER BY key").all()).toEqual([{ key: "backfill:v2" }, { key: "docs" }, { key: "pruned" }]);
    await kv.hset(PAYLOAD_KEY, { orphan2: { x: 1 } });
    now += 3_600_000;
    await upkeep();
    expect(await kv.hkeys(PAYLOAD_KEY)).toEqual(["orphan2"]); // not again the same day
    now += D;
    await upkeep();
    expect(await kv.hkeys(PAYLOAD_KEY)).toEqual([]);
    // Without Turso only the payload prune runs.
    const off = makeUpkeep({ kv, hist: new OffHistory(), log: () => {} });
    await off();
  });
});

test("OffHistory does nothing", async () => {
  const h = new OffHistory();
  await h.verdicts([]);
  await h.docs([]);
  expect(await h.verdictsSince(0)).toEqual([]);
  expect(await h.signalsSince(0)).toEqual([]);
  expect(await h.docsList()).toEqual([]);
  expect(await h.docAt("journal")).toBeNull();
  expect(await h.daily("docs", 0, async () => {})).toBe(false);
  expect(await h.maybePrune(0)).toBe(0);
});

test("mergeHistory keeps the live record per id and adds older records, newest first", () => {
  const v = (id: string, at: string, reason = "live") => ({ id, at, reason, verdict: "pass" }) as never;
  const live = { items: [v("b", "2026-12-15T00:00:00Z")] };
  const merged = mergeHistory(live, [v("b", "2026-12-15T00:00:00Z", "old"), v("a", "2026-11-01T00:00:00Z", "old")]);
  expect(merged.items.map((x: { id: string; reason: string }) => `${x.id}:${x.reason}`)).toEqual(["b:live", "a:old"]);
  expect(mergeHistory(live, [])).toBe(live);
});

test("mergeHistory reads old slim rows and new whole rows alike, and skips rows that are not records", () => {
  const base = { coin: "ETH", kind: "move_2sigma", severity: "high", ts: "2026-11-01T00:00:00Z", px: null, signalSide: null, verdict: "watch", side: "long", kill: 1, target: 2, reason: "r", mark: 1.5 };
  const slim = { ...base, id: "slim", at: "2026-11-02T00:00:00Z", crowd: { crowdSide: "long", src: [], proof: [] }, crowdStored: true };
  const whole = { ...base, id: "whole", at: "2026-11-03T00:00:00Z", crowd: { crowdSide: "long", src: [{ venue: "hyperliquid" }], proof: ["p"] } };
  const merged = mergeHistory({ items: [] as never[] }, [slim, whole, null, { id: "x" }, { id: "y", at: "not a time", verdict: "pass" }, "junk"]);
  expect(merged.items.map((x: { id: string }) => x.id)).toEqual(["whole", "slim"]);
  expect((merged.items[0] as unknown as typeof whole).crowd.src).toEqual([{ venue: "hyperliquid" }]);
  expect((merged.items[1] as unknown as typeof slim).crowdStored).toBe(true);
});

test("signalRow keeps the event's facts and the mark, not the payload", () => {
  const row = signalRow({ id: "x", ts: "2026-12-16T00:00:00Z", severity: "high", coin: "META", kind: "oi_drop", text: "META OI -10%", blocked: false, reviewedAt: null, payload: { event: { kind: "oi_drop", facts: { oiPct: -10 } } as never, asset: { big: true }, snapshot: { mark: 600, rows: [1, 2, 3] }, narratives: null, generatedAt: "2026-12-16T00:00:00Z" } });
  expect(row).toMatchObject({ id: "x", coin: "META", kind: "oi_drop", px: 600, facts: { oiPct: -10 } });
});
