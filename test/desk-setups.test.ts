// The setups log: every entry the desk builds or refuses, with the fields the owner executes from, in dry mode too.
import { afterAll, describe, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setupDesk, ticketTakes } from "../src/desk/main.ts";
import { readSetups, readSetupsSince, setupEntry, SETUPS_KEY, SETUPS_MAX, SETUPS_PAGE, sourceOf, statusOf, type SetupEntry } from "../src/desk/setups.ts";
import { MemoryKv } from "../src/journal/store.ts";
import { recordVerdicts, type VerdictRecord } from "../src/verdicts/record.ts";
import { FORCED_KEY } from "../src/watch/forced-store.ts";
import { flowAt } from "./fixtures/flow.ts";

const NOW = Date.UTC(2026, 11, 7, 14);
const MIN = 60_000;
const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

const bars = Array.from({ length: 48 }, (_, i) => ({ t: NOW - (48 - i) * 3600e3, o: 90_000, h: 90_400, l: 89_600, c: 90_000, v: 1 }));
const market = (mids: Record<string, number> = { BTC: 90_200 }) => ({ mids: async () => mids, candles: async () => bars, radar: async () => ({ at: NOW, universe: ["BTC"], ideas: [], features: { BTC: { atr1h: 400 } }, signals: [] }) }) as never;
const take = (over: Partial<VerdictRecord> = {}): VerdictRecord => ({ id: "sig-x", coin: "BTC", kind: "oi_spike" as never, severity: "high", ts: new Date(NOW - 5 * MIN).toISOString(), px: 90_000, signalSide: "long", verdict: "take", side: "long", kill: 88_900, target: 93_500, reason: "reclaim of the range low", at: new Date(NOW - MIN).toISOString(), mark: 90_000, pTarget: 0.55, ...over });

function desk(o: { dry: boolean; inspect?: boolean; kv: MemoryKv; mids?: Record<string, number> }) {
  const dir = mkdtempSync(join(tmpdir(), "desk-setups-"));
  dirs.push(dir);
  const accounts = join(dir, "accounts.json");
  copyFileSync("test/fixtures/desk-accounts.json", accounts);
  return setupDesk({ DESK_STATE_DIR: dir, DESK_ACCOUNTS_PATH: accounts, DESK_DECIDER: "routine", DESK_QUALITY: "off" }, { dry: o.dry, inspect: o.inspect, kv: o.kv, market: market(o.mids), now: () => NOW });
}

/** A calm trapped-side map for every coin the tests trade, so the ticket-time crowd gate (src/gates.ts) passes. */
const calmMap = (kv: MemoryKv) => kv.set(FORCED_KEY, { at: new Date(NOW).toISOString(), coins: { BTC: flowAt("BTC", NOW), ZZZ: flowAt("ZZZ", NOW) } });

describe("setups log", () => {
  test("a routine take in dry mode lands in the log, one sized record per account, and nothing in the ledger", async () => {
    const kv = new MemoryKv(() => NOW);
    await calmMap(kv);
    await recordVerdicts(kv, [take()], new Date(NOW).toISOString());
    const d = desk({ dry: true, kv });
    await ticketTakes(d);
    const { items } = await readSetups(kv);
    const enabled = d.accounts.filter((a) => a.enabled);
    expect(items.length).toBe(enabled.length);
    for (const x of items) {
      expect(x).toMatchObject({ source: "routine", status: "dry", coin: "BTC", side: "long", orderType: "limit", entry: 90_000, stop: 88_900, targets: [93_500], setup: "routine_oi_spike" });
      expect(x.qty).toBeGreaterThan(0);
      expect(x.riskUsd).toBeGreaterThan(0);
      expect(x.room?.dailyUsd).toBeGreaterThan(0);
      expect(x.riskOfDailyPct).toBeCloseTo((x.riskUsd! / x.room!.dailyUsd) * 100, 0);
      expect(x.trigger).toContain("oi_spike on BTC");
      expect(x.invalidation).toContain("88900");
      // A dry run through the engine only logs: no ticket exists, so there is no ticket id or expiry to show.
      expect(x.ticketId).toBeUndefined();
    }
    expect(d.ctx.book.states().every((s) => s.pending.length === 0)).toBe(true);
    // One routine take reached every enabled account, each sized to its own balance (the 25K account holds the larger quantity).
    const qtyOf = (id: string) => items.find((x) => x.accountId === id)!.qty!;
    expect(qtyOf("breakout-25k-pro")).toBeGreaterThan(qtyOf("breakout-10k-pro") * 2);
    // handled once: a second pass logs nothing new
    await ticketTakes(d);
    expect((await readSetups(kv)).items.length).toBe(enabled.length);
  });

  test("--once writes nothing: no log, take not marked seen", async () => {
    const kv = new MemoryKv(() => NOW);
    await calmMap(kv);
    await recordVerdicts(kv, [take()], new Date(NOW).toISOString());
    const d = desk({ dry: true, inspect: true, kv });
    expect(d.ctx.setups).toBeUndefined();
    const out = await ticketTakes(d);
    expect(out.length).toBe(1);
    expect(await kv.list(SETUPS_KEY, 10)).toEqual([]);
    expect(d.spend.state.seen["verdict:sig-x"]).toBeUndefined();
    expect(existsSync(d.journalFile)).toBe(false);
  });

  test("a refusal before sizing is logged once, for every account", async () => {
    const kv = new MemoryKv(() => NOW);
    await calmMap(kv);
    await recordVerdicts(kv, [take({ coin: "ZZZ" })], new Date(NOW).toISOString());
    const d = desk({ dry: true, kv });
    await ticketTakes(d);
    const { items } = await readSetups(kv);
    expect(items.length).toBe(1);
    expect(items[0]).toMatchObject({ status: "refused", accountId: null, coin: "ZZZ", refusal: "no price for ZZZ" });
    expect((await readSetups(kv, { account: "breakout" })).items.length).toBe(1);
  });

  test("filters: account id or platform, status, limit; newest first", async () => {
    const kv = new MemoryKv(() => NOW);
    await calmMap(kv);
    const base = { at: "", source: "routine" as const, coin: "BTC", side: "long" as const, orderType: "limit" as const, entry: 1, stop: 0.9, targets: [1.2], setup: null, trigger: "t", reason: "r", invalidation: "i" };
    const acct = (id: string, platform: string) => ({ id, label: id, platform }) as never;
    const xs: SetupEntry[] = [
      setupEntry({ ...base, at: "2026-12-07T10:00:00Z" }, { account: acct("breakout-10k-pro", "breakout"), status: "dry" }),
      setupEntry({ ...base, at: "2026-12-07T11:00:00Z" }, { account: acct("propr-eval", "propr"), status: "refused", refusal: "no room" }),
      setupEntry({ ...base, at: "2026-12-07T12:00:00Z" }, { account: acct("breakout-25k-pro", "breakout"), status: "ready" }),
    ];
    for (const x of xs) await kv.push(SETUPS_KEY, x, 500);
    expect((await readSetups(kv)).items.map((x) => x.accountId)).toEqual(["breakout-25k-pro", "propr-eval", "breakout-10k-pro"]);
    expect((await readSetups(kv, { account: "breakout" })).total).toBe(2);
    expect((await readSetups(kv, { account: "propr-eval" })).items[0]!.refusal).toBe("no room");
    expect((await readSetups(kv, { status: "dry" })).items.length).toBe(1);
    expect((await readSetups(kv, { limit: 1 })).items.length).toBe(1);
  });

  test("source and status mapping", () => {
    expect(sourceOf("routine_oi_spike", "x")).toBe("routine");
    expect(sourceOf("flush_reversion", "rules-only flush")).toBe("rules");
    expect(sourceOf(undefined, "my read")).toBe("agent");
    expect(statusOf("dry_run")).toBe("dry");
    expect(statusOf("proposed")).toBe("ready");
    expect(statusOf("duplicate")).toBe("skipped");
    expect(statusOf("failed")).toBe("failed");
  });
});

describe("reading the setups log in pages", () => {
  const entry = (i: number, o: { status?: SetupEntry["status"]; accountId?: string } = {}): SetupEntry =>
    ({ id: `e${i}`, at: new Date(NOW - i * MIN).toISOString(), coin: "BTC", side: "long", status: o.status ?? "dry", accountId: o.accountId ?? "propr-a", platform: "propr" }) as SetupEntry;
  /** A store holding `n` entries (newest first, e0 newest) that records each list() size asked. */
  async function store(n: number, make: (i: number) => SetupEntry = (i) => entry(i)) {
    const kv = new MemoryKv(() => NOW);
    await kv.set(SETUPS_KEY, Array.from({ length: n }, (_, i) => make(i)));
    const sizes: number[] = [];
    const list = kv.list.bind(kv);
    kv.list = async (k: string, m: number) => (sizes.push(m), list(k, m));
    return { kv, sizes };
  }

  test("enough matches in the first page: one read of 100, not the whole list", async () => {
    const { kv, sizes } = await store(500);
    const r = await readSetups(kv, { limit: 15 });
    expect(sizes).toEqual([SETUPS_PAGE]);
    expect(r.items.map((x) => x.id)).toEqual(Array.from({ length: 15 }, (_, i) => `e${i}`));
    expect(r.more).toBe(true);
    expect(r.total).toBe(100);
  });

  test("too few matches in the first page: reads on to the end, and says the list was read whole", async () => {
    const { kv, sizes } = await store(500, (i) => entry(i, { status: i % 50 === 0 ? "refused" : "dry" }));
    const r = await readSetups(kv, { status: "refused,skipped,failed", limit: 15 });
    expect(sizes).toEqual([SETUPS_PAGE, SETUPS_MAX]);
    expect(r.items.map((x) => x.id)).toEqual(["e0", "e50", "e100", "e150", "e200", "e250", "e300", "e350", "e400", "e450"]);
    expect(r).toMatchObject({ total: 10, more: false });
  });

  test("a short list is one read; a comma list of statuses and the account filter still apply", async () => {
    const { kv, sizes } = await store(30, (i) => entry(i, { status: i % 3 === 0 ? "ready" : i % 3 === 1 ? "dry" : "refused", accountId: i % 2 ? "propr-a" : "breakout-b" }));
    const r = await readSetups(kv, { account: "propr-a", status: "ready,dry" });
    expect(sizes).toEqual([SETUPS_PAGE]);
    expect(r.items.every((x) => x.accountId === "propr-a" && (x.status === "ready" || x.status === "dry"))).toBe(true);
    expect(r.items.length).toBe(10);
    expect(r.more).toBe(false);
  });

  test("the ledger export's limit 500 reads the whole list in one go", async () => {
    const { kv, sizes } = await store(500);
    const r = await readSetups(kv, { limit: SETUPS_MAX });
    expect(sizes).toEqual([SETUPS_MAX]);
    expect(r).toMatchObject({ total: 500, more: false });
  });

  test("readSetupsSince: the newest 50, and up to the cap only when all 50 are newer than the cutoff", async () => {
    const { kv, sizes } = await store(300); // one a minute
    expect((await readSetupsSince(kv, NOW - 30 * MIN, { first: 50, cap: 100 })).length).toBe(50);
    expect(sizes).toEqual([50]);
    sizes.length = 0;
    expect((await readSetupsSince(kv, NOW - 80 * MIN, { first: 50, cap: 100 })).length).toBe(100);
    expect(sizes).toEqual([50, 100]);
  });
});
