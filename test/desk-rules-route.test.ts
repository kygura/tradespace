// /api/desk-rules: the owner's page writes the same records the shell does, and no agent key reaches it.
import { describe, expect, test } from "bun:test";
import { createApp } from "../src/journal/app.ts";
import { readExitPolicy } from "../src/desk/exit-policy.ts";
import { INBOX_STATE_KEY } from "../src/desk/inbox.ts";
import { readMandates } from "../src/desk/mandate.ts";
import { Journal, MemoryKv } from "../src/journal/store.ts";

const PASSWORD = "correct horse battery staple", KEY = "k".repeat(40);

async function page() {
  const kv = new MemoryKv();
  await kv.set(INBOX_STATE_KEY, { at: new Date().toISOString(), accounts: [{ id: "propr-a", label: "A", enabled: true, equity: 10_000, openPositions: 0, pendingTickets: 0 }], lastReviewWakeAt: null });
  const app = createApp({ env: { APP_PASSWORD: PASSWORD, AGENT_KEY: KEY }, journal: new Journal(kv) });
  const call = (method: string, path: string, body?: unknown, auth = `Basic ${btoa(`:${PASSWORD}`)}`) =>
    app(new Request(`http://desk.test${path}`, { method, headers: { authorization: auth, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) }));
  return { kv, call };
}
const until = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);
const MANDATE = { account: "propr-a", coins: "BTC", until, lossUsd: "100", maxRiskPct: "0.5", maxOpenTrades: "2" };
const EXITS = { hold: "1d", close: "own", trail: "1M", fallback: "4h:3", until, note: "" };

describe("the page's mandates and exits", () => {
  test("the owner writes and ends them", async () => {
    const { kv, call } = await page();
    expect((await call("PUT", "/api/desk-rules/mandate", MANDATE)).status).toBe(200);
    expect((await call("PUT", "/api/desk-rules/exits", EXITS)).status).toBe(200);
    const seen = (await (await call("GET", "/api/desk-rules")).json()) as { mandates: Array<{ account: string; live: boolean }>; exits: { current: boolean } };
    expect([seen.mandates[0]!.account, seen.mandates[0]!.live, seen.exits.current]).toEqual(["propr-a", true, true]);
    await call("DELETE", "/api/desk-rules/mandate", { account: "propr-a" });
    await call("DELETE", "/api/desk-rules/exits", {});
    expect(await readMandates(kv)).toEqual({});
    expect(Date.parse((await readExitPolicy(kv))!.until)).toBeLessThan(Date.now());
    expect((await call("PUT", "/api/desk-rules/mandate", { ...MANDATE, lossUsd: "" })).status).toBe(400);
  });

  test("the routine's key is refused, to read or write", async () => {
    const { kv, call } = await page();
    for (const [m, p] of [["GET", "/api/desk-rules"], ["PUT", "/api/desk-rules/mandate"], ["PUT", "/api/desk-rules/exits"]] as const) expect((await call(m, p, m === "PUT" ? MANDATE : undefined, `Bearer ${KEY}`)).status).toBeGreaterThanOrEqual(401);
    expect(await readMandates(kv)).toEqual({});
  });
});
