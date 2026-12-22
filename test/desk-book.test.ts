// What the desk says when the book changes. On 22 Dec 2026 it woke the owner with "the book changed (a fill, close or
// balance the owner reported)" when the only visible difference was 8 cents of balance with the same short still open.
import { describe, expect, test } from "bun:test";
import { bookChanges, bookKey } from "../src/desk/book.ts";
import type { LedgerState } from "../src/desk/ledger.ts";
import { loadAccounts, parseAccount } from "../src/desk/rules.ts";
import type { AccountState, FirmBook, Ticket } from "../src/desk/types.ts";

const policy = loadAccounts("test/fixtures/desk-accounts.json")[0]!.policy;
const p10 = parseAccount({ id: "propr-10k", label: "Propr 10K", platform: "propr", broker: "propr", plan: "pro", size: 10_000, stage: "eval", policy });
const bo = parseAccount({ id: "bo-10k", label: "Breakout 10K", platform: "breakout", broker: "manual", plan: "pro", size: 10_000, stage: "eval", policy });
type Pos = FirmBook["positions"][number];
const short = (o: Partial<Pos> = {}): Pos => ({ coin: "BTC", side: "short", qty: 0.05, entry: 45_700, stop: 46_500, ...o });
const base = { equity: 9_610, dayStartBalance: 9_603.24, highWater: 10_000, positions: [], pending: [], updatedAt: "" };
const propr = (balance: number, positions: Pos[] | null, o: Partial<AccountState> = {}): AccountState => ({ ...base, accountId: p10.id, balance, ...(positions ? { firm: { openRiskUsd: 40, pendingRiskUsd: 0, marginUsd: 0, positions } } : {}), ...o });
const manual = (balance: number, o: Partial<LedgerState> = {}): LedgerState => ({ ...base, accountId: bo.id, balance, dayStartMs: 0, daysTraded: [], closed: [], history: [], ...o });
const say = (a: AccountState, b: AccountState) => bookChanges([a], [b], [p10, bo]).map((t) => [`${t.tier}:${t.kind}`, t.reason]);

describe("a balance that moved with no position change", () => {
  test("8 cents of funding, the 22 Dec wake: nothing, and the review gate sees the same book", () => {
    const a = propr(9_603.24, [short()]), b = propr(9_603.32, [short()]);
    expect(say(a, b)).toEqual([]);
    expect(bookKey([a])).toBe(bookKey([b]));
  });
  test("the daily reset moving the day-start balance: nothing", () => expect(say(propr(9_603.24, [short()], { dayStartBalance: 9_700 }), propr(9_603.24, [short()]))).toEqual([]));
  test("the bar follows each account's size and risk per trade", () => {
    const at = (size: number, riskPctPerTrade: number, d: number) => bookChanges([propr(size, [])], [propr(size - d, [])], [{ ...p10, size, policy: { ...policy, riskPctPerTrade } }]).length;
    expect([at(10_000, 0.5, 24), at(10_000, 0.5, 26), at(10_000, 1, 26), at(50_000, 0.5, 26), at(50_000, 0.5, 126)]).toEqual([0, 1, 0, 0, 1]);
  });
  test("a jump past half a trade's risk is its own kind, not a fill", () => {
    expect(say(propr(9_603.24, []), propr(9_600, []))).toEqual([]);
    expect(say(propr(9_603.24, []), propr(9_403, []))).toEqual([["hard:balance", "Propr 10K: balance $9,603.24 -> $9,403.00 (-$200.24), no open position changed"]]);
  });
});

describe("a position at Propr, placed by hand", () => {
  test("opened, with its stop and without one", () => {
    expect(say(propr(9_603.32, []), propr(9_602.3, [short()]))).toEqual([["hard:fill", "Propr 10K: opened short 0.05 BTC, entry 45,700, stop 46,500; balance $9,603.32 -> $9,602.30 (-$1.02)"]]);
    expect(say(propr(9_603.32, []), propr(9_603.32, [short({ stop: null })]))[0]![1]).toBe("Propr 10K: opened short 0.05 BTC, entry 45,700, NO STOP; balance $9,603.32, unchanged");
  });
  test("closed, resized and flipped", () => {
    expect(say(propr(9_603.32, [short()]), propr(9_613.1, []))[0]).toEqual(["hard:fill", "Propr 10K: closed short 0.05 BTC (entry 45,700); balance $9,603.32 -> $9,613.10 (+$9.78)"]);
    expect(say(propr(9_603.32, [short()]), propr(9_603, [short({ qty: 0.08, entry: 45_800, stop: null })]))[0]![1]).toContain("added to short BTC: size 0.05 -> 0.08, entry 45,800, NO STOP (was 46,500)");
    expect(say(propr(9_603.32, [short()]), propr(9_603, [short({ qty: 0.02 })]))[0]![1]).toContain("reduced short BTC: size 0.05 -> 0.02");
    expect(say(propr(9_603.32, [short()]), propr(9_600, [short({ side: "long", stop: 45_000 })]))[0]![1]).toContain("closed short 0.05 BTC (entry 45,700); opened long 0.05 BTC, entry 45,700, stop 45,000");
  });
  test("a stop removed is hard, one moved or set is soft", () => {
    expect(say(propr(9_600, [short()]), propr(9_600, [short({ stop: null })]))).toEqual([["hard:nostop", "Propr 10K: stop REMOVED from short 0.05 BTC, entry 45,700 (was 46,500): it has NO stop now"]]);
    expect(say(propr(9_600, [short()]), propr(9_600, [short({ stop: 45_600 })]))).toEqual([["soft:stopmove", "Propr 10K: stop on short 0.05 BTC, entry 45,700, moved 46,500 -> 45,600"]]);
    expect(say(propr(9_600, [short({ stop: null })]), propr(9_600, [short()]))[0]![1]).toContain("set at 46,500 (had none)");
  });
  test("the first read of an account is a baseline, never an opening", () => {
    expect(say(propr(9_603.32, null), propr(9_603.32, [short()]))).toEqual([]);
    expect(bookChanges([], [propr(9_603.32, [short()])], [p10])).toEqual([]);
  });
});

describe("a hand-reported account", () => {
  const ticket = { id: "T7K2", accountId: bo.id, status: "sent", intent: { kind: "open", coin: "ETH", side: "long", orderType: "limit", entry: 1_450, stop: 1_420, targets: [1_520], reason: "" }, checks: [], warnings: [], createdAt: "", expiresAt: "" } as Ticket;
  const pos = { id: "P-T7K2", accountId: bo.id, coin: "ETH", side: "long" as const, qty: 1.5, entry: 1_450, stop: 1_420, target: 1_520, openedAt: "", ticketId: "T7K2" };
  test("a filled ticket is one fill", () => expect(say(manual(10_000, { pending: [ticket] }), manual(10_000, { positions: [pos], history: [{ ...ticket, status: "filled" }] }))).toEqual([["hard:fill", "Breakout 10K: opened long 1.5 ETH, entry 1,450, stop 1,420; balance $10,000.00, unchanged"]]));
  test("a close gives the exit and the P&L", () => {
    const closed = [{ positionId: pos.id, accountId: bo.id, coin: "ETH", side: "long" as const, qty: 1.5, entry: 1_450, exit: 1_500, pnl: 73.2, fees: 1.8, closedAt: "x" }];
    expect(say(manual(10_000, { positions: [pos] }), manual(10_073.2, { closed }))[0]![1]).toBe("Breakout 10K: closed long 1.5 ETH (entry 1,450, exit 1,500, P&L +$73.20); balance $10,000.00 -> $10,073.20 (+$73.20)");
  });
  test("a ticket sent or expired says which, softly", () => {
    expect(say(manual(10_000), manual(10_000, { pending: [ticket] }))).toEqual([["soft:ticket", "Breakout 10K: ticket T7K2 (long ETH limit 1,450, stop 1,420) sent, not confirmed filled yet"]]);
    expect(say(manual(10_000, { pending: [ticket] }), manual(10_000, { history: [{ ...ticket, status: "expired" }] }))[0]).toEqual(["soft:ticket", "Breakout 10K: ticket T7K2 (long ETH limit 1,450, stop 1,420) expired"]);
  });
});
