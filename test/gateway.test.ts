// The order gateway's pure checks and its send-with-read-back (src/orders/gateway.ts). The agent path through it, end
// to end, is in test/agent-safety.test.ts ("the order gateway").
import { describe, expect, test } from "bun:test";
import type { ProprOrderRequest } from "../src/exec/propr.ts";
import { entryLimitReasons, fromTrades, limitTradesSince, readLimits, submitOrders, submitReduce, type LimitAccount } from "../src/orders/gateway.ts";
import { SendUnsure } from "../src/orders/send.ts";
import { Glob } from "bun";
import { LIMITS_DEFAULT } from "../src/journal/limits.ts";
import { GUARD_KEY } from "../src/guard/propr-guard.ts";
import { MemoryKv } from "../src/journal/store.ts";

const NOW = Date.UTC(2026, 11, 16, 12, 0); // a Wednesday
const MIN = 60_000;
const acct = (over: Partial<LimitAccount> = {}): LimitAccount => ({ start: 25_000, balance: 25_000, equity: 25_000, dayStart: 25_000, weekStart: 25_000, losses: [], openRiskUsd: 0, ...over });
const btc = (over: Partial<{ riskUsd: number; rr: number[] }> = {}) => ({ coin: "BTC", riskUsd: 125, rr: [2.5], ...over });
const check = (a = acct(), e = btc(), L = LIMITS_DEFAULT) => entryLimitReasons(a, e, L, null, NOW);

describe("entryLimitReasons", () => {
  test("a 0.5% BTC trade at 2.5R on a flat account passes", () => expect(check()).toEqual([]));
  test("risk per trade: 0.75% on majors, scaled down by tier on alts", () => {
    expect(check(acct(), btc({ riskUsd: 187.5 }))).toEqual([]);
    expect(check(acct(), btc({ riskUsd: 190 })).join()).toMatch(/over the 0.75% cap for BTC \(\$188\)/);
    // An alt outside the tier table gets half: $93.75.
    expect(check(acct(), { coin: "HYPE", riskUsd: 100, rr: [3] }).join()).toMatch(/cap for HYPE/);
  });
  test("open risk counts what is already open", () => {
    expect(check(acct({ openRiskUsd: 125 }))).toEqual([]);
    expect(check(acct({ openRiskUsd: 130 })).join()).toMatch(/open risk would be \$255, over 1%/);
    expect(check(acct({ openRiskUsd: Infinity })).join()).toMatch(/open risk unknown/);
  });
  test("R:R: the mean over the targets against the floor; none is refused", () => {
    expect(check(acct(), btc({ rr: [1, 1.5] }))).toEqual([]);
    expect(check(acct(), btc({ rr: [0.8, 1.4] })).join()).toMatch(/R:R 1.10 is under the floor of 1.2/);
    expect(check(acct(), btc({ rr: [] })).join()).toMatch(/a target is required/);
  });
  test("day stop and week stop", () => {
    expect(check(acct({ dayStart: 25_400, equity: 25_000 })).join()).toMatch(/day stop/);
    expect(check(acct({ weekStart: 25_800, equity: 25_000, dayStart: 25_000 })).join()).toMatch(/week stop/);
  });
  test("losses a day, cooldown and the coin lock", () => {
    const loss = (ago: number, coin = "ETH") => ({ coin, at: NOW - ago, pnl: -100 });
    expect(check(acct({ losses: [loss(10 * MIN)] })).join()).toMatch(/cooldown after a loss/);
    // ETH stopped out 2h ago: BTC may enter, ETH may not.
    expect(check(acct({ losses: [loss(120 * MIN)] }))).toEqual([]);
    expect(check(acct({ losses: [loss(120 * MIN)] }), { coin: "ETH", riskUsd: 100, rr: [2] }).join()).toMatch(/ETH locked after a stop-out/);
    expect(check(acct({ losses: [loss(120 * MIN, "SOL"), loss(100 * MIN, "XRP")] })).join()).toMatch(/2 losing trades today/);
  });
  test("probation from the guard's memo", () => {
    const guard = { seen: {}, entries: { day: "", keys: [] }, probation: { since: new Date(NOW - MIN).toISOString(), until: new Date(NOW + 60 * MIN).toISOString() }, belowHalf: true };
    expect(entryLimitReasons(acct(), btc(), LIMITS_DEFAULT, guard, NOW).join()).toMatch(/probation/);
  });
});

describe("fromTrades", () => {
  test("week start backs out this week's realized P&L; losses are the last two days' losing positions", () => {
    const t = (ms: number, pnl: number, pos: string) => ({ positionId: pos, base: "BTC", realizedPnl: String(pnl), fee: "5", executedAt: new Date(ms).toISOString() });
    const r = fromTrades([t(NOW - 3 * 3_600_000, -200, "a"), t(NOW - 26 * 3_600_000, 300, "b"), t(NOW - 9 * 86_400_000, -1000, "c")], 25_000, NOW);
    // Monday 00:00 to now: -205 and +295.
    expect(r.weekStart).toBe(25_000 - 90);
    expect(r.losses.map((l) => l.pnl)).toEqual([-205]);
    expect(limitTradesSince(NOW)).toBe(Date.UTC(2026, 11, 14));
  });
});

describe("readLimits", () => {
  test("the gate doc in force, and the guard's memo for this account", async () => {
    const kv = new MemoryKv();
    await kv.set("journal", { gate: { limits: { openRisk: 2 }, pending: null, updatedAt: null } });
    await kv.set(GUARD_KEY, { accounts: { A: { seen: {}, entries: { day: "", keys: [] }, probation: null, belowHalf: false } } });
    const r = await readLimits(kv, "A", NOW);
    expect(r.limits.openRisk).toBe(2);
    expect(r.guard?.belowHalf).toBe(false);
    expect((await readLimits(kv, "B", NOW)).guard).toBeNull();
  });
  test("an empty store reads as the defaults", async () => expect((await readLimits(new MemoryKv(), null, NOW)).limits).toEqual(LIMITS_DEFAULT));
});

describe("submitOrders", () => {
  const req = { orderGroupId: "G", orders: [{ intentId: "I1", reduceOnly: false }, { intentId: "I2", reduceOnly: true }] as unknown as ProprOrderRequest[] };
  const ROWS = [{ intentId: "I1", orderId: "O1", status: "open" }, { intentId: "I2", orderId: "O2", status: "open" }];
  const client = (create: () => Promise<Array<Record<string, unknown>>>, orders: () => Promise<Array<Record<string, unknown>>>) => ({ createOrders: create, orders }) as never;

  test("a clean send returns Propr's rows", async () => {
    const r = await submitOrders(client(async () => ROWS, async () => Promise.reject(new Error("not asked"))), "A", req);
    expect(r).toEqual({ rows: ROWS, reconciled: false });
  });
  test("an answer that leaves an order out is read back by id; an entry still unknown is unsure, never failed", async () => {
    expect(await submitOrders(client(async () => [], async () => ROWS), "A", req)).toEqual({ rows: ROWS, reconciled: false });
    expect(await submitOrders(client(async () => [ROWS[0]!], async () => ROWS), "A", req)).toEqual({ rows: ROWS, reconciled: false });
    // The stop is the one missing: the entry is known, the caller undoes it.
    expect((await submitOrders(client(async () => [ROWS[0]!], async () => [ROWS[0]!]), "A", req)).rows).toEqual([ROWS[0]!]);
    for (const rows of [[], [ROWS[1]!], [{ orderId: "?" }]]) await expect(submitOrders(client(async () => rows, async () => []), "A", req)).rejects.toBeInstanceOf(SendUnsure);
    await expect(submitOrders(client(async () => [], async () => Promise.reject(new Error("down"))), "A", req)).rejects.toBeInstanceOf(SendUnsure);
  });
  test("an error with the orders at the venue: they are returned, reconciled", async () => {
    const r = await submitOrders(client(async () => Promise.reject(new Error("504")), async () => [...ROWS, { intentId: "X", orderId: "O9" }]), "A", req);
    expect(r).toEqual({ rows: ROWS, reconciled: true });
  });
  test("an error and nothing at the venue: the error stands", async () => {
    await expect(submitOrders(client(async () => Promise.reject(new Error("400 bad qty")), async () => []), "A", req)).rejects.toThrow("400 bad qty");
  });
  test("an error and the read-back fails too: thrown with a warning to check first", async () => {
    await expect(submitOrders(client(async () => Promise.reject(new Error("504")), async () => Promise.reject(new Error("down"))), "A", req)).rejects.toThrow(/could not be read back: check the account/);
  });
});

describe("one gateway", () => {
  test("submitReduce refuses anything that is not reduce-only, before sending", async () => {
    let sent = 0;
    const c = { createOrders: async () => (sent++, []), orders: async () => [] } as never;
    await expect(submitReduce(c, "A", { orders: [{ intentId: "I", reduceOnly: false }] as unknown as ProprOrderRequest[] })).rejects.toThrow(/reduce-only orders only/);
    await expect(submitReduce(c, "A", { orders: [] })).rejects.toThrow(/reduce-only orders only/);
    expect(sent).toBe(0);
    await submitReduce(c, "A", { orders: [{ intentId: "I", reduceOnly: true }] as unknown as ProprOrderRequest[] });
    expect(sent).toBe(1);
  });
  test("nothing in src/ sends orders to Propr but the gateway", async () => {
    const callers: string[] = [];
    for (const f of new Glob("src/**/*.ts").scanSync(".")) {
      if (f === "src/orders/send.ts" || f === "src/exec/propr.ts") continue;
      if (/\.createOrders\(/.test(await Bun.file(f).text())) callers.push(f);
    }
    expect(callers).toEqual([]);
  });
  test("only the execution engine sends an entry: submitOrders is called nowhere else, every other caller is reduce-only", async () => {
    const entry: string[] = [];
    const reduce: string[] = [];
    for (const f of new Glob("src/**/*.ts").scanSync(".")) {
      if (f.endsWith(".test.ts") || f.startsWith("src/orders/")) continue;
      const text = await Bun.file(f).text();
      if (/\bsubmitOrders\(/.test(text)) entry.push(f);
      if (/\bsubmitReduce\(/.test(text)) reduce.push(f);
    }
    expect(entry).toEqual(["src/engine/executor.ts"]);
    // Closes and protective stops: the engine, the guard and the agent's close; none of them can open exposure.
    // The algo runner sends its exits, and the stop and targets of what it opened, down the same lane.
    expect(reduce.sort()).toEqual(["src/algo/api.ts", "src/algo/run.ts", "src/core/propr.ts", "src/desk/conjecture-run.ts", "src/engine/executor.ts", "src/guard/propr-guard.ts"]);
  });
  test("no old entry path or per-server account id is left in src/ or web/src/", async () => {
    const hits: string[] = [];
    const banned = /PROPR_ACCOUNT_ID|CRON_EXECUTE|\bplaceLadder\b|\bplanLadder\b|\bsizeOpen\b|\brunExecutor\b|\bsweepLadders\b|--execute/;
    for (const dir of ["src", "web/src"]) {
      for (const f of new Glob(`${dir}/**/*.{ts,tsx}`).scanSync(".")) {
        const lines = (await Bun.file(f).text()).split("\n");
        lines.forEach((l, i) => banned.test(l) && hits.push(`${f}:${i + 1}: ${l.trim().slice(0, 100)}`));
      }
    }
    expect(hits).toEqual([]);
  });
});
