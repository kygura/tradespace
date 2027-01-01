// What a key may do inside its account (src/agent/key-limits.ts), the pause, and what the agents did in plain sentences.
import { describe, expect, test } from "bun:test";
import { SAID_TOOLS, activityOf, readActivity, whyNot } from "../src/agent/activity.ts";
import { COIN_AT, cleanLimits, isEntry, keyGate, narrow, withinDay } from "../src/agent/key-limits.ts";
import { TOOLS, toolByName } from "../src/agent/tools.ts";
import { KeyStore, audit, type AuditRow, type Scope } from "../src/core/auth.ts";
import { createApp } from "../src/journal/app.ts";
import { Journal, MemoryKv } from "../src/journal/store.ts";

const NOW = Date.UTC(2026, 11, 26, 10, 0);
const basic = `Basic ${Buffer.from("desk:pw").toString("base64")}`;
const ROUTINE = "r".repeat(40);
type Row = Record<string, any>;

async function desk(scopes: Scope[] = ["journal:read", "journal:write"]) {
  const kv = new MemoryKv();
  const { key, record } = await new KeyStore(kv).create("claude", scopes, scopes.includes("trade:execute") ? "paper" : undefined);
  const fetch = (async () => new Response("{}", { status: 503 })) as unknown as typeof globalThis.fetch;
  const app = createApp({ env: { APP_PASSWORD: "pw", AGENT_KEY: ROUTINE }, journal: new Journal(kv), readRegimeFn: async (_e, at) => ({ at, m: null, error: null }), agent: { editor: null, fetch, now: () => NOW } });
  const call = async (method: string, path: string, json?: unknown, auth = `Bearer ${key}`, headers: Record<string, string> = {}) => {
    const r = await app(new Request(`https://desk.example${path}`, { method, headers: { authorization: auth, "content-type": "application/json", ...headers }, ...(json ? { body: JSON.stringify(json) } : {}) }));
    return { status: r.status, body: (await r.json()) as Row };
  };
  const own = (path: string, json: unknown = {}) => call("POST", path, json, basic);
  return { kv, key, id: record.id, call, own };
}
const SETUP = { coin: "BTC", side: "long", entries: [60_000], stop: 58_000, targets: [66_000], rationale: "A retest of the range low." };

describe("a pause", () => {
  test("the key's next call fails, over REST and MCP, and goes through again after", async () => {
    const d = await desk();
    const mcp = () => d.call("POST", "/api/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "goals_list", arguments: {} } });
    expect((await d.call("GET", "/api/v1/goals")).status).toBe(200);
    expect((await d.own(`/api/agent-keys/${d.id}/pause`)).body.keys[0].paused_at).toBeString();
    const r = await d.call("GET", "/api/v1/goals");
    expect([r.status, r.body.error]).toEqual([403, expect.stringContaining("paused")]);
    expect((await mcp()).body.result.isError).toBe(true);
    expect((await d.call("GET", "/api/v1/goals", undefined, `Bearer ${ROUTINE}`)).status).toBe(200);
    expect((await d.own(`/api/agent-keys/${d.id}/resume`)).status).toBe(200);
    expect((await d.call("GET", "/api/v1/goals")).status).toBe(200);
    expect((await mcp()).body.result.isError).toBe(false);
  });
  test("all at once stops every key and the routine; one paused on its own stays paused after", async () => {
    const d = await desk();
    await d.own(`/api/agent-keys/${d.id}/pause`);
    expect((await d.own("/api/agent-keys/all/pause")).body.paused.all).toBeString();
    expect((await d.call("GET", "/api/v1/goals", undefined, `Bearer ${ROUTINE}`)).status).toBe(403);
    await d.own("/api/agent-keys/all/resume");
    expect((await d.call("GET", "/api/v1/goals", undefined, `Bearer ${ROUTINE}`)).status).toBe(200);
    expect((await d.call("GET", "/api/v1/goals")).status).toBe(403);
  });
  test("only the owner, from this site, may pause or let go on", async () => {
    const d = await desk();
    expect((await d.call("POST", `/api/agent-keys/${d.id}/resume`, {})).status).toBeGreaterThanOrEqual(401);
    expect((await d.call("POST", "/api/agent-keys/all/pause", {}, basic, { origin: "https://elsewhere.example" })).status).toBe(403);
    expect((await d.call("GET", "/api/agent-activity")).status).toBeGreaterThanOrEqual(401);
  });
});

describe("limits per key", () => {
  test("every tool that writes says where its coin is", () => {
    expect(Object.keys(COIN_AT).sort()).toEqual(TOOLS.filter((t) => !t.readOnly).map((t) => t.name).sort());
  });
  test("coins: another coin is refused on every tool that names one, and no spelling slips past", async () => {
    const kv = new MemoryKv();
    const key = { limits: { coins: ["BTC"] } };
    for (const [name, at] of Object.entries(COIN_AT)) {
      if (at !== "symbol" && at !== "coin") continue;
      for (const coin of ["ETH", " eth ", "ETH-PERP"]) expect(await narrow(kv, key, toolByName(name)!, { [at]: coin })).toEqual({ error: expect.stringContaining("may only trade BTC") });
      expect(await narrow(kv, key, toolByName(name)!, { [at]: "btc" })).toHaveProperty("args");
    }
    expect(await narrow(kv, key, { ...toolByName("propr_close")!, name: "propr_new" }, {})).toHaveProperty("error");
  });
  test("risk: over it is refused, and nothing it does ever raises what was asked for", async () => {
    const kv = new MemoryKv();
    const key = { limits: { maxRiskPct: 0.25 } };
    const ladder = toolByName("propr_place_ladder")!, submit = toolByName("setup_submit")!;
    expect(await narrow(kv, key, ladder, { risk_pct: 0.5 })).toHaveProperty("error");
    expect(await narrow(kv, key, ladder, { risk_pct: "abc" })).toHaveProperty("error");
    expect(await narrow(kv, key, ladder, { total_risk_usd: 1 })).toHaveProperty("error");
    expect(await narrow(kv, key, ladder, { risk_pct: 0.1 })).toEqual({ args: { risk_pct: 0.1 } });
    expect(await narrow(kv, key, submit, {})).toEqual({ args: { max_risk_pct: 0.25 } });
    expect(await narrow(kv, key, submit, { max_risk_pct: 0.1 })).toEqual({ args: { max_risk_pct: 0.1 } });
    expect(await narrow(kv, key, submit, { max_risk_pct: 1 })).toHaveProperty("error");
    expect(await narrow(kv, key, toolByName("conjecture_submit")!, { coin: "BTC" })).toHaveProperty("error");
  });
  test("a plan by id is held to its coin and its risk", async () => {
    const d = await desk();
    const btc = (await d.call("POST", "/api/v1/inbox", { ...SETUP, arm: false })).body.id as string;
    const eth = (await d.call("POST", "/api/v1/inbox", { ...SETUP, coin: "ETH", entries: [3_000], stop: 2_900, targets: [3_300], arm: false })).body.id as string;
    expect((await d.own(`/api/agent-keys/${d.id}/limits`, { limits: { coins: ["btc"], maxRiskPct: 0.25 } })).body.keys[0].limits).toEqual({ coins: ["BTC"], maxRiskPct: 0.25 });
    expect((await d.call("POST", `/api/v1/inbox/${eth}/hold`, { reason: "x" })).status).toBe(403);
    expect((await d.call("POST", "/api/v1/inbox", { ...SETUP, arm: false, replaces: [eth] })).status).toBe(403);
    expect((await d.call("POST", `/api/v1/inbox/${btc}/arm`, {})).status).toBe(403);
    expect((await d.call("PATCH", `/api/v1/inbox/${btc}`, { max_risk_pct: null })).status).toBe(200);
    expect((await d.call("GET", `/api/v1/inbox/${btc}`)).body.maxRiskPct).toBe(0.25);
    expect((await d.call("POST", `/api/v1/inbox/${btc}/arm`, {})).status).toBe(200);
  });
  test("entries a day: counted once each, given back when refused, and a preview is free", async () => {
    const kv = new MemoryKv();
    const key = { id: "k", limits: { entriesPerDay: 2 } };
    const go = (status: number, args: Row = { dry_run: false }, now = NOW) => withinDay(kv, key, "propr_place_ladder", args, now, async () => ({ status, out: {} })).then((r) => r.status);
    expect([await go(200), await go(422), await go(200, {}), await go(502), await go(200), await go(200, { dry_run: "false" })]).toEqual([200, 422, 200, 502, 403, 403]);
    expect(await go(200, { dry_run: false }, NOW + 86_400_000)).toBe(200);
    expect([isEntry("propr_place_algo", { dry_run: false, reduce_only: true }), isEntry("propr_close", { dry_run: false }), isEntry("setup_submit", { arm: false }), isEntry("setup_submit", {})]).toEqual([false, false, false, true]);
  });
  test("what the page sends is cleaned, and nothing set is no limits", () => {
    expect(cleanLimits({ coins: [], maxRiskPct: "", entriesPerDay: null })).toBeUndefined();
    expect(cleanLimits({ coins: ["btc", "BTC", "xyz:nvda"], entriesPerDay: "0" })).toEqual({ coins: ["BTC", "XYZ:NVDA"], entriesPerDay: 0 });
    for (const bad of [{ coins: "BTC" }, { coins: ["B TC"] }, { maxRiskPct: 11 }, { maxRiskPct: "x" }, { entriesPerDay: 1.5 }]) expect(() => cleanLimits(bad)).toThrow();
  });
});

describe("the last day", () => {
  const KEY = { limits: { until: "2026-12-31" } };
  const LAST = Date.UTC(2026, 11, 31, 23, 59), AFTER = Date.UTC(2027, 0, 1);
  const go = (limits: { until?: string } | undefined, name: string, args: Row, now: number) => narrow(new MemoryKv(), { limits }, toolByName(name)!, args, now);
  const OPENS: Array<[string, Row]> = [["propr_place_order", { dry_run: false }], ["propr_place_ladder", { dry_run: false }], ["propr_place_algo", { dry_run: false }], ["setup_submit", {}], ["setup_arm", { id: "S1" }], ["setup_release", { id: "S1" }], ["setup_update", { id: "S1" }], ["conjecture_submit", { coin: "BTC" }], ["plan_write", { coin: "BTC" }]];
  test("the clock passes it: what opens risk is refused, and a key without one is not", async () => {
    for (const [name, args] of OPENS) {
      expect(await go(KEY.limits, name, args, LAST)).toHaveProperty("args");
      expect(await go(KEY.limits, name, args, AFTER)).toEqual({ error: "This key ended on 2026-12-31, so it can't open anything new. It can still close, cancel and read." });
      expect(await go(undefined, name, args, AFTER + 365 * 86_400_000)).toEqual({ args });
    }
  });
  test("ways out, previews and reads still go through after it", async () => {
    for (const [name, args] of [["propr_close", { dry_run: false }], ["propr_cancel", { dry_run: false }], ["propr_set_exits", { stop: 1 }], ["propr_trailing_stop", {}], ["propr_standing_add", {}], ["propr_algo_action", { id: "x", action: "cancel" }], ["propr_place_algo", { dry_run: false, reduce_only: true }], ["propr_place_order", {}], ["setup_cancel", { id: "S1" }], ["setup_hold", { id: "S1" }], ["setup_submit", { arm: false }], ["propr_positions", {}], ["goals_list", {}]] as Array<[string, Row]>)
      expect(await go(KEY.limits, name, args, AFTER)).toHaveProperty("args");
  });
  test("the owner sets a real day that isn't past", async () => {
    expect(cleanLimits({ until: "2026-12-26" }, NOW)).toEqual({ until: "2026-12-26" });
    for (const until of ["2026-12-25", "2027-02-30", "soon", "2027-1-1", 5]) expect(() => cleanLimits({ until }, NOW)).toThrow("Last day");
    const d = await desk();
    expect((await d.own(`/api/agent-keys/${d.id}/limits`, { limits: { until: "2026-12-25" } })).status).toBe(400);
    expect((await d.own(`/api/agent-keys/${d.id}/limits`, { limits: { until: "2026-12-26" } })).body.keys[0].limits).toEqual({ until: "2026-12-26" });
  });
  test("its refusal reads as it is in the activity", async () => {
    const { error } = (await go(KEY.limits, "setup_arm", { id: "S1" }, AFTER)) as { error: string };
    expect(whyNot({ status: 403, result: { error } })).toBe(error);
  });
});

test("who may still open what it left: only a revoked or ended key may not, and unknown ones wait", async () => {
  const kv = new MemoryKv(), keys = new KeyStore(kv);
  const ids = [];
  for (const n of ["live", "gone", "past"]) ids.push((await keys.create(n, ["journal:write"])).record.id);
  await keys.revoke(ids[1]!);
  await keys.setLimits(ids[2]!, { until: "2026-12-25" });
  const all = [...ids, "0123456789", undefined, "owner", "env:THESIS_AGENT_KEY", "desk-agent"];
  const gate = await keyGate(kv, NOW);
  expect(all.map((id) => gate(id)?.over ?? null)).toEqual([null, true, true, false, null, null, null, null]);
  kv.get = async () => { throw new Error("down"); };
  const blind = await keyGate(kv, NOW);
  expect(all.map((id) => blind(id)?.over ?? null)).toEqual([false, false, false, false, null, null, null, null]);
});

const row = (i: number, x: Partial<AuditRow> = {}): AuditRow => ({ at: new Date(NOW - i * 60_000).toISOString(), key_id: "a", key_name: "claude", via: "mcp", tool: "goals_list", args: { i }, ok: true, status: 200, result: null, ms: 1, ...x });

describe("activity", () => {
  test("every tool has its words", () => {
    expect(TOOLS.map((t) => t.name).filter((n) => !SAID_TOOLS.includes(n))).toEqual([]);
  });
  test("a call reads as a sentence, and a refused one gives its reason", () => {
    const say = (x: Partial<AuditRow>) => { const a = activityOf(row(0, x))!; return [a.text, a.why]; };
    const args = { symbol: "BTC", side: "long", dry_run: false };
    expect(say({ tool: "propr_place_ladder", args, result: { status: "proposed" } })).toEqual(["Asked you to approve: send a ladder to go long on BTC.", null]);
    expect(say({ tool: "propr_place_ladder", args: { symbol: "BTC", side: "long" }, result: { status: "dry_run" } })).toEqual(["Previewed: send a ladder to go long on BTC.", null]);
    expect(say({ tool: "propr_close", args, ok: true, result: {} })).toEqual(["Closed the position on BTC long.", null]);
    expect(say({ tool: "propr_place_order", args, ok: false, status: 422, result: { status: "refused", reasons: ["min_rr: R:R 0.92 (lowest of fee-in)"] } })).toEqual(["Tried to send an order to go long on BTC.", "The reward is too small for the risk after fees."]);
    expect(say({ ok: false, status: 403, result: { error: "this key lacks trade:execute" } })).toEqual(["Tried to read the goals.", "This key may not trade."]);
    expect(activityOf(row(0, { via: "web", key_name: "You", tool: "order_place" }))).toBeNull();
    expect(activityOf(row(0, { via: "web", tool: "key_pause", args: { name: "claude" } }))).toMatchObject({ agent: "You", text: "Paused claude." });
  });
  test("a raw error never gets through", () => {
    for (const error of ["ECONNRESET at fetch", '{"code":1}', "account: propr_x is undefined", "HTTP 500", "https://x.y/api/v1"]) expect(whyNot({ status: 502, result: { error } })).toBe("It broke off, so check whether it went through.");
  });
  test("200 calls page through once each, in order, while new ones come in", async () => {
    const kv = new MemoryKv();
    for (let i = 199; i >= 0; i--) await audit(kv, row(i, { ok: i % 10 !== 0, status: i % 10 ? 200 : 403, key_id: i % 2 ? "a" : "b" }));
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const p = await readActivity(kv, { cursor });
      seen.push(...p.items.map((x) => x.at));
      cursor = p.next;
      pages++;
      await audit(kv, row(-pages));
    } while (cursor);
    expect([pages, seen.length, new Set(seen).size]).toEqual([4, 200, 200]);
    expect(seen).toEqual([...seen].sort().reverse());
    expect((await readActivity(kv, { refused: true })).items).toHaveLength(20);
    expect((await readActivity(kv, { agent: "b", refused: true })).items).toHaveLength(20);
    expect((await readActivity(kv, { cursor: `gone~${row(150).at}` })).items).toHaveLength(49);
  });
});
