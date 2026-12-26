import { describe, expect, test } from "bun:test";
import { KeyStore, readAudit } from "../src/core/auth.ts";
import { createApp } from "../src/journal/app.ts";
import { Journal, MemoryKv } from "../src/journal/store.ts";

// The desk's Agent keys page (web/src/ui/pages/AgentKeys.tsx): create, list and revoke over /api/agent-keys, his
// password session only.

const basic = "Basic " + Buffer.from("desk:pw").toString("base64");

function setup(env: Record<string, string> = { APP_PASSWORD: "pw" }) {
  const kv = new MemoryKv();
  const app = createApp({ env, journal: new Journal(kv), readRegimeFn: async (_e, at) => ({ at, m: null, error: null }) });
  const call = (path: string, auth: string | null, init: { method?: string; json?: unknown; origin?: string } = {}) =>
    app(
      new Request(`https://desk.example/api/server?__path=${path}`, {
        method: init.method ?? (init.json !== undefined ? "POST" : "GET"),
        headers: { ...(auth ? { authorization: auth } : {}), ...(init.json !== undefined ? { "content-type": "application/json" } : {}), ...(init.origin ? { origin: init.origin } : {}) },
        body: init.json !== undefined ? JSON.stringify(init.json) : undefined,
      }),
    );
  return { kv, call };
}

describe("agent keys from the web app", () => {
  test("create returns the key once; list never shows it; the key opens the agent API", async () => {
    const { kv, call } = setup();
    const r = await call("/api/agent-keys", basic, { json: { name: "Claude", scopes: ["journal:read", "journal:write"] } });
    expect(r.status).toBe(201);
    const made = (await r.json()) as { key: string; record: { id: string; name: string; scopes: string[] } };
    expect(made.key).toMatch(/^tsk_[0-9a-f]{10}_/);
    expect(made.record.name).toBe("claude");

    const list = await (await call("/api/agent-keys", basic)).text();
    expect(list).not.toContain(made.key);
    expect(list).not.toContain("hash");
    const keys = (JSON.parse(list) as { keys: Array<{ id: string; last_used_at: string | null }> }).keys;
    expect(keys.map((k) => k.id)).toEqual([made.record.id]);
    expect(keys[0]!.last_used_at).toBeNull();

    expect((await call("/api/v1/journal&q=x", `Bearer ${made.key}`)).status).toBe(200);
    const after = (await (await call("/api/agent-keys", basic)).json()) as { keys: Array<{ last_used_at: string | null }> };
    expect(after.keys[0]!.last_used_at).toBeTruthy();

    const audit = JSON.stringify(await readAudit(kv, 20));
    expect(audit).toContain("key_create");
    expect(audit).not.toContain(made.key);
  });

  test("trade:execute needs confirm_execute and its own key", async () => {
    const { call } = setup();
    expect((await call("/api/agent-keys", basic, { json: { name: "trader", scopes: ["trade:read", "trade:execute"] } })).status).toBe(400);
    expect((await call("/api/agent-keys", basic, { json: { name: "x", scopes: ["journal:read", "trade:execute"], confirm_execute: true } })).status).toBe(400);
    expect((await call("/api/agent-keys", basic, { json: { name: "trader", scopes: ["trade:read", "trade:execute"], account: "paper", confirm_execute: true } })).status).toBe(201);
    expect((await call("/api/agent-keys", basic, { json: { name: "x", scopes: ["nope"] } })).status).toBe(400);
  });

  test("revoke turns the key off and is logged", async () => {
    const { kv, call } = setup();
    const made = (await (await call("/api/agent-keys", basic, { json: { name: "claude", scopes: ["journal:read"] } })).json()) as { key: string; record: { id: string } };
    const rv = await call(`/api/agent-keys/${made.record.id}/revoke`, basic, { json: {} });
    expect(rv.status).toBe(200);
    expect(((await rv.json()) as { keys: Array<{ revoked_at: string | null }> }).keys[0]!.revoked_at).toBeTruthy();
    expect((await call("/api/v1/journal&q=x", `Bearer ${made.key}`)).status).toBe(401);
    expect((await call(`/api/agent-keys/${made.record.id}/revoke`, basic, { json: {} })).status).toBe(404);
    expect(JSON.stringify(await readAudit(kv, 20))).toContain("key_revoke");
  });

  test("only his session: no auth, an agent key, cross-origin writes and a server with no password are refused", async () => {
    const { kv, call } = setup();
    const key = (await new KeyStore(kv).create("claude", ["journal:read", "journal:write"])).key;
    expect((await call("/api/agent-keys", null)).status).toBe(401);
    expect((await call("/api/agent-keys", `Bearer ${key}`)).status).toBe(401);
    expect((await call("/api/agent-keys", `Bearer ${key}`, { json: { name: "x", scopes: ["journal:read"] } })).status).toBe(401);
    expect((await call("/api/agent-keys", basic, { json: { name: "x", scopes: ["journal:read"] }, origin: "https://evil.example" })).status).toBe(403);
    const open = setup({} as Record<string, string>);
    expect((await open.call("/api/agent-keys", null)).status).toBe(403);
  });
});
