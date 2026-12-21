// Engine order ids (tag ENG) in the old executor's helpers: a ladder is one entry for the day, and the stale-ladder
// sweep (which owns "PRX" ids) never matches an engine order.
import { describe, expect, test } from "bun:test";
import { DEFAULT_EXEC } from "../exec/config.ts";
import { countEntriesToday, sweepLadders } from "../exec/execute.ts";
import { agentId } from "../core/propr.ts";
import { ladderId, isLadderId, ulid } from "../exec/ulid.ts";
import { evaluate } from "./engine.ts";
import { engineRequests, isEngineId } from "./orders.ts";
import { defaultProfile, type AccountSnapshot, type Intent } from "./index.ts";

const NOW = Date.UTC(2026, 11, 16, 12, 0);
const PID = "urn:prp-account:ids00001";
const snap: AccountSnapshot = {
  id: "propr-ids00001", source: "propr", firm: "propr", plan: "classic", active: true, mode: "auto", balance: 10_000, equity: 10_000, startBalance: 10_000, dayStartBalance: 10_000, weekStartBalance: 10_000,
  positions: [], working: [], pendingEntries: 0, pendingRiskUsd: 0, entriesToday: 0, realisedPnlToday: 0, losses: [],
};
const intent: Intent = { coin: "BTC", side: "long", ladder: [{ price: 100_000, weight: 1 }, { price: 99_500, weight: 1 }, { price: 99_000, weight: 1 }], stop: 98_000, targets: [105_000, 108_000], reason: "t", market: { mid: 100_400, atr1h: 600, szDecimals: 5 } };
const d = evaluate(intent, snap, { ...defaultProfile("propr", "classic", snap.id), switches: { tradingEnabled: true, killed: false } }, NOW);
if (!d.accepted) throw new Error(d.reasons.join("; "));
const created = new Date(NOW).toISOString();
/** What Propr would list for the engine's requests: every order of every leg. */
const rows = engineRequests(d, intent, PID, NOW).flatMap((r) => r.orders.map((o) => ({ ...o, status: "open", createdAt: created, orderId: `id-${o.intentId}` })));

describe("countEntriesToday", () => {
  test("an engine ladder of three legs is one entry, as the executor's and the agent's ladders are", () => {
    expect(rows.filter((o) => !o.reduceOnly)).toHaveLength(3);
    expect(rows.every((o) => isEngineId(o.intentId))).toBe(true);
    expect(countEntriesToday(rows, NOW)).toBe(1);
  });
  test("an engine ladder, an old ladder, an agent ladder and a manual order are four entries", () => {
    const t = created;
    const old = (rung: number) => ({ type: "limit", reduceOnly: false, status: "open", base: "ETH", positionSide: "long", createdAt: t, intentId: ladderId(NOW, "x", rung, "entry") });
    const agent = (rung: number) => ({ type: "limit", reduceOnly: false, status: "open", base: "SOL", positionSide: "long", createdAt: t, intentId: agentId(NOW, "y", rung, "entry") });
    const manual = { type: "limit", reduceOnly: false, status: "open", base: "LINK", positionSide: "long", createdAt: t, intentId: ulid(NOW, "manual") };
    expect(countEntriesToday([...rows, old(0), old(1), agent(0), agent(1), manual], NOW)).toBe(4);
  });
  test("a rejected engine leg and yesterday's engine ladder do not count", () => {
    const entries = rows.filter((o) => !o.reduceOnly);
    expect(countEntriesToday([{ ...entries[0]!, status: "rejected" }, { ...entries[1]!, status: "rejected" }, { ...entries[2]!, status: "rejected" }], NOW)).toBe(0);
    expect(countEntriesToday(entries.map((o) => ({ ...o, createdAt: new Date(NOW - 36 * 3_600_000).toISOString() })), NOW)).toBe(0);
  });
});

describe("the stale-ladder sweep never matches an engine id", () => {
  test("engine ids are not ladder ids, and a sweep over a day-old engine ladder with its position gone cancels nothing", async () => {
    expect(rows.some((o) => isLadderId(o.intentId))).toBe(false);
    const cancelled: string[] = [];
    const client = { cancelOrder: async (_a: string, id: string) => (cancelled.push(id), true), positions: async () => [] } as never;
    const old = rows.map((o) => ({ ...o, status: o.reduceOnly ? "open" : "filled", cumulativeQuantity: o.reduceOnly ? "0" : o.quantity }));
    const out = await sweepLadders(client, PID, old, [], NOW + 48 * 3_600_000, DEFAULT_EXEC);
    expect([out, cancelled]).toEqual([[], []]);
  });
});
