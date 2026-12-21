import { beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closePosition, expireTickets, loadState, markFilled, markSkipped, markToMarket, recordTicket, rollDay, setBalance, type LedgerCtx } from "../src/desk/ledger.ts";
import { ledgerKey } from "../src/desk/balances.ts";
import { MemoryKv } from "../src/journal/store.ts";
import { loadAccounts } from "../src/desk/rules.ts";
import type { Ticket } from "../src/desk/types.ts";

// Without the owner's last dashboard read, so a new ledger starts at the account's size.
const accounts = loadAccounts("test/fixtures/desk-accounts.json").map(({ lastRead: _, ...a }) => a);
const ID = "breakout-25k-pro";
let t = Date.parse("2026-12-03T10:00:00Z");
let c: LedgerCtx;
beforeEach(() => {
  t = Date.parse("2026-12-03T10:00:00Z");
  c = { dir: mkdtempSync(join(tmpdir(), "desk-")), now: () => t, accounts, mirror: null };
});
const ticket = (id: string, o: Partial<Ticket> = {}): Ticket => ({
  id, accountId: ID, intent: { kind: "open", coin: "BTC", side: "long", orderType: "limit", entry: 90000, stop: 89000, targets: [93000], reason: "t" },
  qty: 0.1, notionalUsd: 9000, leverage: 10, riskUsd: 100, riskPct: 0.4, rr: 3, checks: [], warnings: [], createdAt: new Date(t).toISOString(), expiresAt: new Date(t + 3_600_000).toISOString(), status: "sent", ...o,
});

describe("ledger", () => {
  test("new account starts at its size", () => {
    const s = loadState(ID, c);
    expect([s.balance, s.equity, s.dayStartBalance, s.highWater]).toEqual([25000, 25000, 25000, 25000]);
  });
  test("unknown account throws", () => {
    expect(() => loadState("nope", c)).toThrow();
  });
  test("ticket -> fill -> close realizes P&L after fees", () => {
    recordTicket(ticket("T1"), c);
    expect(loadState(ID, c).pending.length).toBe(1);
    const { position } = markFilled("T1", { price: 90000 }, c);
    expect(position?.stop).toBe(89000);
    let s = loadState(ID, c);
    expect(s.pending.length).toBe(0);
    expect(s.positions.length).toBe(1);
    const { closed } = closePosition("P-T1", { price: 91000 }, c);
    // gross 100, fees 0.08% x 0.1 x (90000 + 91000) = 14.48
    expect(closed.pnl).toBeCloseTo(85.52, 2);
    s = loadState(ID, c);
    expect(s.balance).toBeCloseTo(25085.52, 2);
    expect(s.positions.length).toBe(0);
    expect(s.equity).toBe(s.balance);
    expect(s.highWater).toBeCloseTo(25085.52, 2);
    expect(s.daysTraded.length).toBe(1);
  });
  test("a losing close lowers balance", () => {
    recordTicket(ticket("T2"), c);
    markFilled("T2", { price: 90000 }, c);
    closePosition("P-T2", { price: 89000 }, c);
    expect(loadState(ID, c).balance).toBeCloseTo(25000 - 100 - 14.32, 2);
  });
  test("close and reduce tickets, move_stop ticket", () => {
    recordTicket(ticket("T3"), c);
    markFilled("T3", { price: 90000 }, c);
    recordTicket(ticket("T4", { intent: { kind: "move_stop", positionId: "P-T3", stop: 90000, reason: "be" } }), c);
    markFilled("T4", {}, c);
    expect(loadState(ID, c).positions[0]!.stop).toBe(90000);
    recordTicket(ticket("T5", { intent: { kind: "reduce", positionId: "P-T3", qtyFrac: 0.5, reason: "" } }), c);
    markFilled("T5", { price: 91000 }, c);
    expect(loadState(ID, c).positions[0]!.qty).toBeCloseTo(0.05, 8);
    expect(loadState(ID, c).closed.length).toBe(1);
  });
  test("skip and expire clear pending", () => {
    recordTicket(ticket("T6"), c);
    recordTicket(ticket("T7"), c);
    markSkipped("T6", c);
    expect(expireTickets(t + 1000, c).length).toBe(0);
    const e = expireTickets(t + 3_600_001, c);
    expect(e.map((x) => x.id)).toEqual(["T7"]);
    const s = loadState(ID, c);
    expect(s.pending.length).toBe(0);
    expect(s.history.map((x) => x.status).sort()).toEqual(["expired", "skipped"]);
  });
  test("missing ticket / price errors", () => {
    expect(() => markFilled("ZZZ", { price: 1 }, c)).toThrow();
    recordTicket(ticket("T8"), c);
    expect(() => markFilled("T8", {}, c)).toThrow();
  });
  test("day rolls at 00:30 UTC, not 00:00", () => {
    t = Date.parse("2026-12-03T00:10:00Z");
    loadState(ID, c);
    setBalance(ID, 24800, undefined, c);
    expect(loadState(ID, c).dayStartBalance).toBe(25000);
    t = Date.parse("2026-12-03T00:29:59Z");
    expect(loadState(ID, c).dayStartBalance).toBe(25000);
    t = Date.parse("2026-12-03T00:30:01Z");
    expect(loadState(ID, c).dayStartBalance).toBe(24800);
    setBalance(ID, 24900, undefined, c);
    expect(rollDay(Date.parse("2026-12-03T23:00:00Z"), c)).toEqual([]);
    expect(rollDay(Date.parse("2026-12-04T00:31:00Z"), c)).toEqual([ID]);
    t = Date.parse("2026-12-04T00:31:00Z");
    expect(loadState(ID, c).dayStartBalance).toBe(24900);
  });
  test("setBalance syncs balance and equity and raises the high water", () => {
    const s = setBalance(ID, 25500, 25550, c);
    expect([s.balance, s.equity, s.highWater]).toEqual([25500, 25550, 25550]);
  });
  test("writes are atomic: no temp files left", () => {
    recordTicket(ticket("T9"), c);
    expect(readdirSync(c.dir!).every((f) => f.endsWith(".json"))).toBe(true);
  });
});

describe("the store mirror (desk:state:<id>)", () => {
  test("a change goes at once; marks alone go at most every 5m", async () => {
    const kv = new MemoryKv();
    let sets = 0;
    const set = kv.set.bind(kv);
    kv.set = async (k: string, v: unknown) => (k === ledgerKey(ID) && sets++, set(k, v));
    const m: LedgerCtx = { ...c, mirror: kv };
    loadState(ID, m); // the new ledger
    recordTicket(ticket("T1"), m);
    markFilled("T1", { price: 90000 }, m);
    expect(sets).toBe(3);
    // Marks every minute for four minutes: nothing new in the store.
    for (let i = 1; i <= 4; i++) {
      t += 60_000;
      markToMarket(ID, { BTC: 90000 + i * 100 }, m);
    }
    expect(sets).toBe(3);
    t += 60_000; // five minutes since the last write
    markToMarket(ID, { BTC: 90600 }, m);
    expect(sets).toBe(4);
    await Bun.sleep(0);
    expect(((await kv.get(ledgerKey(ID))) as { equity: number }).equity).toBe(25060);
    // A balance change (or a close) goes at once, whatever the marks did.
    t += 60_000;
    setBalance(ID, 25010, undefined, m);
    expect(sets).toBe(5);
    t += 60_000;
    closePosition("P-T1", { price: 90500 }, m);
    expect(sets).toBe(6);
    await Bun.sleep(0);
    expect(((await kv.get(ledgerKey(ID))) as { positions: unknown[] }).positions).toHaveLength(0);
  });
});
