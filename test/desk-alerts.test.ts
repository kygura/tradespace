import { describe, expect, test } from "bun:test";
import { alertKind, breachText, intentText, queueSink, sinksFromEnv, ticketText } from "../src/desk/alerts.ts";
import { MemoryKv } from "../src/journal/store.ts";
import { readQueue } from "../src/watch/queue.ts";
import { URGENT_KINDS } from "../src/watch/wake.ts";
import { loadAccounts } from "../src/desk/rules.ts";
import type { OpenPosition, Ticket } from "../src/desk/types.ts";

const a25 = loadAccounts("test/fixtures/desk-accounts.json").find((a) => a.id === "breakout-25k-pro")!;
const now = Date.parse("2026-12-03T10:00:00Z");
const t: Ticket = {
  id: "T7K2", accountId: a25.id, intent: { kind: "open", coin: "BTC", side: "long", orderType: "limit", entry: 91250, stop: 90000, targets: [94000, 96000], reason: "sweep and reclaim" },
  qty: 0.15, notionalUsd: 13687.5, leverage: 10, riskUsd: 187, riskPct: 0.75, rr: 2.2, checks: [], warnings: [], createdAt: "", expiresAt: new Date(now + 90 * 60_000).toISOString(), status: "sent",
};

function mock() {
  const calls: { url: string; init: RequestInit }[] = [];
  const f = (async (url: string, init: RequestInit) => (calls.push({ url, init }), { ok: true })) as unknown as typeof fetch;
  return { calls, f };
}

describe("ticketText", () => {
  test("manual order ticket", () => {
    const x = ticketText(t, a25, { dailyUsd: 600, floorUsd: 1100, toTargetUsd: 2900, binding: "daily" }, now);
    expect(x.title).toBe("BREAKOUT 25K · LONG BTC · limit 91,250");
    for (const s of ["0.15 BTC", "$13,688", "10x (fixed)", "Stop 90,000", "94,000 / 96,000", "$187 (0.75%", "R:R 2.2", "daily $600", "T7K2", "expires in 90m", "desk fill T7K2 --price 91250", "desk skip T7K2"]) expect(x.body).toContain(s);
    expect(x.body.length).toBeLessThan(600);
  });
  test("other intents and breaches", () => {
    const p = { id: "P1", coin: "BTC", side: "long", qty: 0.2, entry: 90000, stop: 89000 } as OpenPosition;
    const ms = intentText({ ...t, id: "T8", intent: { kind: "move_stop", positionId: "P1", stop: 90100, reason: "BE" } }, a25, p);
    expect(ms.title).toContain("MOVE STOP LONG BTC to 90,100");
    expect(ms.body).toContain("Was 89,000");
    const cl = intentText({ ...t, id: "T9", intent: { kind: "close", positionId: "P1", reason: "news" } }, a25, p);
    expect(cl.priority).toBe("urgent");
    const b = breachText(a25, "daily", { dailyUsd: -5, floorUsd: 900, toTargetUsd: 2000, binding: "daily" });
    expect(b.title).toContain("DAILY LIMIT BREACHED");
    expect(b.priority).toBe("urgent");
  });
});

describe("sinks", () => {
  test("sinksFromEnv: console always, the queue with the desk store", () => {
    expect(sinksFromEnv({}).map((s) => s.name)).toEqual(["console"]);
    expect(sinksFromEnv({}, new MemoryKv()).map((s) => s.name)).toEqual(["console", "queue"]);
  });
  test("a ticket becomes one urgent-kind desk item, kept once on resend", async () => {
    const kv = new MemoryKv();
    const sink = queueSink(kv, () => Date.parse("2026-12-03T10:00:00Z"));
    const a = { title: "BREAKOUT 25K · LONG BTC · limit 91,250", body: "Qty 0.05 BTC\nStop 90,000", priority: "high" as const, coin: "BTC", id: "T7K2" };
    expect(await sink.send(a)).toBe(true);
    await sink.send(a);
    const { queue } = await readQueue(kv);
    expect(queue.items.length).toBe(1);
    expect(queue.items[0]).toMatchObject({ kind: "manual_order", severity: "high", coin: "BTC", id: "desk-manual_order-T7K2" });
    expect(queue.items[0]!.text).toContain("Stop 90,000");
    expect(URGENT_KINDS.has("manual_order")).toBe(true);
  });
  test("an urgent warning is a limit breach", () => {
    expect(alertKind({ title: "x", body: "y", priority: "urgent", tags: ["rotating_light", "warning"] })).toBe("limit_breach");
  });
  test("a store failure returns false, never throws", async () => {
    const bad = { get: async () => { throw new Error("down"); } } as unknown as MemoryKv;
    expect(await queueSink(bad).send({ title: "a", body: "b", priority: "low" })).toBe(false);
  });
});
