// What the desk prints about positions held at Propr. On 21 Dec 2026 it said "no positions" beside a short the owner had
// opened by hand, and the routine told him to cancel that short's stop as an orphan.
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openOrders } from "../src/core/propr.ts";
import { loadAccounts, parseAccount } from "../src/desk/rules.ts";
import { balanceOf } from "../src/desk/balances.ts";
import { loadState, noteFirmUnread, setBalance } from "../src/desk/ledger.ts";
import { roomText } from "../src/desk/prompt.ts";
import type { AccountState, FirmBook } from "../src/desk/types.ts";

const NOW = Date.parse("2026-12-21T21:21:00Z");
const policy = loadAccounts("test/fixtures/desk-accounts.json")[0]!.policy;
const p10 = parseAccount({ id: "propr-10k", label: "Propr 10K", platform: "propr", broker: "propr", plan: "pro", size: 10_000, stage: "eval", policy });
const firm: FirmBook = {
  openRiskUsd: 193, pendingRiskUsd: 43, marginUsd: 4_041, readAt: "2026-12-21T21:20:30.000Z",
  positions: [{ coin: "ETH", side: "short", qty: 8.2, entry: 1475.7, stop: 1500 }],
  orders: [
    { coin: "ETH", side: "short", kind: "stop", qty: 8.2, price: 1500, of: "position" },
    { coin: "ETH", side: "short", kind: "entry", qty: 1.5, price: 1490, of: "new" },
  ],
};
const st = (o: Partial<AccountState> = {}): AccountState => ({ accountId: p10.id, balance: 9_724.82, equity: 9_718.65, dayStartBalance: 9_760, highWater: 10_000, positions: [], pending: [], updatedAt: new Date(NOW).toISOString(), ...o });
const text = (s: AccountState) => roomText([p10], [s], { ETH: 1476.7 }, NOW);

describe("roomText on a Propr account", () => {
  test("a position opened by hand is printed with its stop and orders, never as no positions", () => {
    const t = text(st({ firm }));
    expect(t).not.toContain("no positions");
    expect(t).toContain("HELD AT PROPR short 8.2 ETH @1,475.7 stop 1,500 mark 1,476.7 uPnL $-8 (read 2026-12-21T21:20Z)");
    expect(t).toContain("ORDER AT PROPR stop short 8.2 ETH at 1,500: protects or closes the held position: leave it");
    expect(t).toContain("ORDER AT PROPR entry short 1.5 ETH at 1,490: opens a new position if filled");
  });
  test("a flat book is said only on a good read", () => {
    expect(text(st({ firm: { ...firm, positions: [], orders: [] } }))).toContain("no positions at Propr (read 2026-12-21T21:20Z)");
    const never = text(st());
    expect(never).toContain("UNKNOWN");
    expect(never).not.toContain("no positions");
  });
  test("a failed read says so and still shows the last good one", () => {
    const t = text(st({ firm, firmUnread: { since: "2026-12-21T21:20:45.000Z", why: "HTTP 503" } }));
    expect(t).toContain("PROPR NOT READ since 2026-12-21T21:20Z (HTTP 503)");
    expect(t).toContain("HELD AT PROPR short");
  });
});

test("the ledger keeps the last book through a failed read and clears the note on the next good one", () => {
  let now = NOW;
  const c = { dir: mkdtempSync(join(tmpdir(), "held-")), accounts: [p10], now: () => now };
  setBalance(p10.id, 9_724, 9_718, c, 9_760, firm);
  const stamp = loadState(p10.id, c).updatedAt;
  now += 60_000;
  noteFirmUnread(p10.id, "HTTP 503", c);
  now += 60_000;
  const s = noteFirmUnread(p10.id, "timeout", c);
  expect(s.firmUnread).toEqual({ since: new Date(NOW + 60_000).toISOString(), why: "HTTP 503" });
  expect(s.updatedAt).toBe(stamp);
  expect(s.firm?.positions).toEqual(firm.positions);
  expect(setBalance(p10.id, 9_724, 9_718, c, 9_760, firm).firmUnread).toBeUndefined();
  expect(loadState(p10.id, c).firm?.readAt).toBe(new Date(now).toISOString());
  expect(balanceOf(p10, loadState(p10.id, c)).openPositions).toBe(1);
});

test("openOrders ties each order to its position or entry; only a true leftover has none", () => {
  const o = (x: Record<string, unknown>) => ({ status: "open", base: "ETH", positionSide: "short", quantity: "1", ...x });
  const got = openOrders({
    positions: [{ coin: "ETH", side: "short", qty: 8, entry: 1475, mark: 1476, stop: 1500 }],
    orders: [
      o({ type: "stop_market", reduceOnly: true, triggerPrice: "1500", quantity: "8" }),
      o({ type: "limit", price: "1490", orderGroupId: "g" }),
      o({ type: "stop_market", reduceOnly: true, triggerPrice: "1520", orderGroupId: "g" }),
      o({ type: "take_profit_market", reduceOnly: true, triggerPrice: "50", base: "SOL" }),
      o({ type: "limit", price: "1", status: "cancelled" }),
    ],
  });
  expect(got.map((x) => [x.coin, x.kind, x.price, x.of])).toEqual([["ETH", "stop", 1500, "position"], ["ETH", "entry", 1490, "new"], ["ETH", "stop", 1520, "entry"], ["SOL", "target", 50, "none"]]);
});

test("the stop of a short opened by hand belongs to it, whatever side Propr gives the order", () => {
  // On 21 Dec 2026 the live desk read the stop of a held short as "long" and said it matched no position.
  const position = { coin: "ETH", side: "short" as const, qty: 8, entry: 1475, mark: 1476, stop: 1500, positionId: "P1" };
  const o = { status: "open", base: "ETH", type: "stop_market", reduceOnly: true, triggerPrice: "1500", quantity: "8", positionSide: "long" };
  const of = (x: Record<string, unknown>) => openOrders({ positions: [position], orders: [{ ...o, ...x }] })[0]!.of;
  expect(of({ positionId: "P1" })).toBe("position");
  expect(of({ side: "buy" })).toBe("position");
  // A sell can only close a long, and none is held.
  expect(of({ side: "sell" })).toBe("none");
});
