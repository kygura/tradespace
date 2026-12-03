import { describe, expect, test } from "bun:test";
import { breachText, intentText, ntfySink, sinksFromEnv, telegramSink, ticketText } from "../src/desk/alerts.ts";
import { loadAccounts } from "../src/desk/rules.ts";
import type { OpenPosition, Ticket } from "../src/desk/types.ts";

const a25 = loadAccounts().find((a) => a.id === "breakout-25k-pro")!;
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
    for (const s of ["0.15 BTC", "$13,688", "10x (fixed)", "Stop 90,000", "94,000 / 96,000", "$187 (0.75%", "R:R 2.2", "daily $600", "T7K2", "expires in 90m", "desk fill T7K2 --price 91,250", "desk skip T7K2"]) expect(x.body).toContain(s);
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
  test("ntfy posts to the topic with title, priority, tags and Actions", async () => {
    const { calls, f } = mock();
    const ok = await ntfySink("my topic", "https://ntfy.example/", f).send({ title: "BREAKOUT 25K · LONG BTC", body: "x", priority: "urgent", tags: ["a", "b"], actions: [{ label: "Open", url: "https://x.y/z" }] });
    expect(ok).toBe(true);
    expect(calls[0]!.url).toBe("https://ntfy.example/my%20topic");
    const h = calls[0]!.init.headers as Record<string, string>;
    expect(h.Priority).toBe("5");
    expect(h.Tags).toBe("a,b");
    expect(h.Actions).toBe("view, Open, https://x.y/z");
    expect(/^[\x20-\x7e]*$/.test(h.Title ?? "")).toBe(true); // non-ASCII is encoded
    expect(h.Title ?? "").toContain("=?UTF-8?B?");
    expect(calls[0]!.init.body).toBe("x");
  });
  test("ntfy failure returns false, never throws", async () => {
    const f = (async () => { throw new Error("down"); }) as unknown as typeof fetch;
    expect(await ntfySink("t", undefined, f).send({ title: "a", body: "b", priority: "low" })).toBe(false);
  });
  test("telegram posts JSON", async () => {
    const { calls, f } = mock();
    await telegramSink("TOK", "42", f).send({ title: "T", body: "B", priority: "urgent" });
    expect(calls[0]!.url).toBe("https://api.telegram.org/botTOK/sendMessage");
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({ chat_id: "42", text: "URGENT T\nB" });
  });
  test("sinksFromEnv: console always, others by env", () => {
    expect(sinksFromEnv({}).map((s) => s.name)).toEqual(["console"]);
    expect(sinksFromEnv({ NTFY_TOPIC: "x", TELEGRAM_BOT_TOKEN: "t", TELEGRAM_CHAT_ID: "1" }).map((s) => s.name)).toEqual(["console", "ntfy", "telegram"]);
    expect(sinksFromEnv({ TELEGRAM_BOT_TOKEN: "t" }).length).toBe(1);
  });
  test("ntfy default url", async () => {
    const { calls, f } = mock();
    await sinksFromEnv({ NTFY_TOPIC: "x" }, f)[1]!.send({ title: "a", body: "b", priority: "default" });
    expect(calls[0]!.url).toBe("https://ntfy.sh/x");
  });
});
