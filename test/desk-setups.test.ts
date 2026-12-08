// The setups log: every entry the desk builds or refuses, with the fields the owner executes from, in dry mode too.
import { afterAll, describe, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setupDesk, ticketTakes } from "../src/desk/main.ts";
import { readSetups, setupEntry, SETUPS_KEY, sourceOf, statusOf, type SetupEntry } from "../src/desk/setups.ts";
import { MemoryKv } from "../src/journal/store.ts";
import { recordVerdicts, type VerdictRecord } from "../src/verdicts/record.ts";
import { FORCED_KEY } from "../src/watch/forced-store.ts";
import { flowAt } from "./fixtures/flow.ts";

const NOW = Date.UTC(2026, 11, 7, 14);
const MIN = 60_000;
const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

const bars = Array.from({ length: 48 }, (_, i) => ({ t: NOW - (48 - i) * 3600e3, o: 90_000, h: 90_400, l: 89_600, c: 90_000, v: 1 }));
const market = (mids: Record<string, number> = { BTC: 90_000 }) => ({ mids: async () => mids, candles: async () => bars, radar: async () => ({ at: NOW, universe: ["BTC"], ideas: [], features: { BTC: { atr1h: 400 } }, signals: [] }) }) as never;
const take = (over: Partial<VerdictRecord> = {}): VerdictRecord => ({ id: "sig-x", coin: "BTC", kind: "oi_spike" as never, severity: "high", ts: new Date(NOW - 5 * MIN).toISOString(), px: 90_000, signalSide: "long", verdict: "take", side: "long", kill: 88_900, target: 93_500, reason: "reclaim of the range low", at: new Date(NOW - MIN).toISOString(), mark: 90_000, ...over });

function desk(o: { dry: boolean; inspect?: boolean; kv: MemoryKv; mids?: Record<string, number> }) {
  const dir = mkdtempSync(join(tmpdir(), "desk-setups-"));
  dirs.push(dir);
  const accounts = join(dir, "accounts.json");
  copyFileSync("radar/desk-accounts.json", accounts);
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
      expect(x.ticketId).toBeTruthy();
      expect(x.expiresAt).toBeTruthy();
    }
    expect(d.ctx.book.states().every((s) => s.pending.length === 0)).toBe(true);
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
