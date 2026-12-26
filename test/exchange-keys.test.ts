// Exchange keys (src/providers/keys.ts): paste, check, confirm, store, against a fake Propr. All keys are made up per run.
import { describe, expect, test } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KeyStore, readAudit } from "../src/core/auth.ts";
import { accountsSource } from "../src/desk/accounts.ts";
import { readModes, setMode } from "../src/engine/modes.ts";
import { createApp } from "../src/journal/app.ts";
import { Journal, MemoryKv } from "../src/journal/store.ts";
import type { ProviderKeysDeps } from "../src/providers/keys.ts";
import { readFloor } from "../src/hyperliquid/floor.ts";
import { propr } from "../src/providers/propr.ts";
import { CheckError } from "../src/providers/types.ts";
import { applySecrets, readSecrets, SECRET_NAMES, secretsFile, storeSecret, storeSecrets } from "../src/server/secrets.ts";
import { fakeHl, HL_ID } from "./hyperliquid.fixture.ts";

const PW = randomUUID();
const proprKey = () => `pk_live_${randomBytes(16).toString("hex")}`;
const basic = `Basic ${Buffer.from(`desk:${PW}`).toString("base64")}`;
const A = "propr-aaaa1111", B = "propr-bbbb2222";

/** `reach`: the accounts each key lists; any other key is refused, with the key in the refusal. */
function boot(reach: Record<string, string[]>, o: { saved?: string; host?: string; restarts?: boolean; providers?: ProviderKeysDeps["providers"] } = {}) {
  const env: Record<string, string | undefined> = { APP_PASSWORD: PW, SERVER_SECRETS_FILE: join(mkdtempSync(join(tmpdir(), "xk-")), "secrets.enc"), PROPR_API_KEY: o.host };
  if (o.saved) storeSecret(env, "PROPR_API_KEY", o.saved);
  const hostSet = new Set<string>(SECRET_NAMES.filter((n) => env[n]));
  applySecrets(env);
  const calls: Array<{ method: string; url: string; key: string | null }> = [];
  const st = { down: false };
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const key = new Headers(init?.headers).get("x-api-key");
    calls.push({ method: init?.method ?? "GET", url, key });
    if (st.down) throw new Error(`socket closed for ${key}`);
    const ids = reach[key ?? ""];
    if (!ids) return Response.json({ message: `bad key ${key}` }, { status: 401 });
    if (url.includes("/challenge-attempts")) return Response.json({ data: ids.map((x) => ({ accountId: `urn:prp-account:${x.slice(6).toUpperCase()}`, status: "active", initialBalance: 25_000, challenge: { name: "25K Pro" } })), total: ids.length });
    return Response.json({ balance: "25100", marginBalance: "25100", totalUnrealizedPnl: "0" });
  }) as typeof fetch;
  const kv = new MemoryKv();
  const logs: string[] = [];
  let changes = 0;
  const reader = env.PROPR_API_KEY ? { activeAttempts: async () => (await f("x/challenge-attempts", { headers: { "x-api-key": env.PROPR_API_KEY! } }).then((r) => (r.ok ? r.json() : Promise.reject(new Error("401"))))).data, account: async () => ({ balance: 25_100 }) } : null;
  const app = createApp({
    env, journal: new Journal(kv), readRegimeFn: async (_e, at) => ({ at, m: null, error: null }),
    deskAccounts: accountsSource(env, { reader: reader as never }),
    server: { exchangeKeys: { hostSet, fetch: f, log: (m) => void logs.push(m), onChange: () => (changes++, o.restarts ?? true), providers: o.providers } },
  });
  const call = async (method: string, path = "", body?: unknown, headers: Record<string, string> = { authorization: basic }) => {
    const r = await app(new Request(`https://desk.example/api/exchange-keys${path}`, { method, headers: { "content-type": "application/json", ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) }));
    const text = await r.text();
    return { status: r.status, text, body: JSON.parse(text) as Record<string, any> };
  };
  return { env, kv, call, calls, logs, st, changes: () => changes };
}

describe("adding a Propr key", () => {
  test("check says whose it is and what it reaches, with reads only, and stores nothing", async () => {
    const k = proprKey();
    const x = boot({ [k]: [A] });
    const r = await x.call("POST", "/check", { key: `  ${k}\n` });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ provider: { id: "propr", name: "Propr" }, accounts: [{ id: A, balance: 25_100, is_new: true, mode: "dry" }], replaces: false, dropped: [] });
    expect(x.calls.every((c) => c.method === "GET" && c.url.startsWith("https://api.propr.xyz/v1/"))).toBe(true);
    expect([existsSync(secretsFile(x.env)), x.changes()]).toEqual([false, 0]);
  });
  test("saving stores it encrypted, restarts, and never gives it back", async () => {
    const k = proprKey();
    const x = boot({ [k]: [A] });
    const r = await x.call("POST", "", { key: k });
    expect([r.status, r.body.restarting, x.changes()]).toEqual([201, true, 1]);
    expect(readSecrets(x.env).PROPR_API_KEY).toBe(k);
    expect(readFileSync(secretsFile(x.env), "utf8")).not.toContain(k);
    const list = await x.call("GET");
    expect(list.body.providers[0]).toMatchObject({ id: "propr", set: true, by_host: false, pending: true });
    expect(r.text + list.text + x.logs.join() + JSON.stringify(await readAudit(x.kv, 20))).not.toContain(k);
    expect(JSON.stringify(await readAudit(x.kv, 20))).toContain("exchange_key_save");
  });
  test("a key Propr refuses, or no answer, saves nothing and the key is in no message", async () => {
    const k = proprKey();
    const x = boot({});
    const refused = await x.call("POST", "", { key: k });
    x.st.down = true;
    const down = await x.call("POST", "", { key: k });
    expect([refused.status, refused.body.error, down.status, down.body.error]).toEqual([400, expect.stringContaining("refused"), 400, expect.stringContaining("did not answer")]);
    expect(refused.text + down.text + x.logs.join()).not.toContain(k);
    expect(x.changes()).toBe(0);
  });
  test("a store that breaks says nothing about the key", async () => {
    const k = proprKey();
    const x = boot({ [k]: [A] });
    x.kv.setIfVersion = async () => { throw new Error(`boom ${k}`); };
    const r = await x.call("POST", "", { key: k });
    expect(r.status).toBe(500);
    expect(r.text + x.logs.join()).not.toContain(k);
    expect(readSecrets(x.env).PROPR_API_KEY).toBeUndefined();
  });
});

describe("account modes", () => {
  test("a new account starts in dry even if it had auto before; one the desk has keeps its mode", async () => {
    const old = proprKey(), k = proprKey();
    const x = boot({ [old]: [A], [k]: [A, B] }, { saved: old });
    await setMode(x.kv, 0, A, "auto");
    await setMode(x.kv, 0, B, "auto");
    const seen = await x.call("POST", "/check", { key: k });
    expect(seen.body.accounts.map((a: any) => [a.id, a.is_new, a.mode])).toEqual([[A, false, "auto"], [B, true, "dry"]]);
    expect(await readModes(x.kv)).toEqual({ [A]: "auto", [B]: "auto" });
    await x.call("POST", "", { key: k });
    expect(await readModes(x.kv)).toEqual({ [A]: "auto" });
  });
  test("a regenerated key (the old one is dead) changes no mode", async () => {
    const old = proprKey(), k = proprKey();
    const x = boot({ [k]: [A] }, { saved: old });
    await setMode(x.kv, 0, A, "auto");
    expect((await x.call("POST", "", { key: k })).body).toMatchObject({ replaces: true, accounts: [{ id: A, is_new: false, mode: "auto" }] });
    expect(await readModes(x.kv)).toEqual({ [A]: "auto" });
  });
  test("a key that reaches fewer accounts says which ones drop out", async () => {
    const old = proprKey(), k = proprKey();
    const x = boot({ [old]: [A, B], [k]: [B] }, { saved: old });
    expect((await x.call("POST", "/check", { key: k })).body.dropped).toEqual([{ id: A, label: expect.stringContaining("aaaa1111") }]);
  });
});

describe("what is not an exchange key", () => {
  test("wallet keys, recovery phrases, agent keys and unknown text go nowhere", async () => {
    const x = boot({});
    for (const [key, says] of [[Array(12).fill("word").join(" "), "recovery phrase"], ["tsk_0123456789_x", "agent key"], ["hello", "doesn't recognise"], ["", "Paste a key"], ["x".repeat(600), "too long"]] as const) {
      const r = await x.call("POST", "", { key });
      expect([r.status, r.body.error]).toEqual([400, expect.stringContaining(says)]);
    }
    expect([x.calls, x.changes()]).toEqual([[], 0]);
  });
  test("two providers with the same shape: nothing is sent until the owner picks one", async () => {
    const asked: string[] = [];
    const fake = (id: string) => ({ ...propr, id, name: id, recognise: () => true, check: async () => { asked.push(id); throw new CheckError("no"); } });
    const x = boot({}, { providers: [fake("one"), fake("two")] });
    expect((await x.call("POST", "/check", { key: "abc" })).body.choose.map((p: any) => p.id)).toEqual(["one", "two"]);
    expect((await x.call("POST", "", { key: "abc" })).status).toBe(409);
    expect(asked).toEqual([]);
    await x.call("POST", "/check", { key: "abc", provider: "two" });
    expect(asked).toEqual(["two"]);
  });
});

describe("the key already there", () => {
  test("one saved before this page shows as saved and needs nothing", async () => {
    const x = boot({}, { saved: proprKey() });
    expect((await x.call("GET")).body.providers[0]).toMatchObject({ set: true, by_host: false, pending: false });
  });
  test("one set on the host can't be changed here", async () => {
    const k = proprKey();
    const x = boot({ [k]: [A] }, { host: proprKey() });
    expect((await x.call("GET")).body.providers[0]).toMatchObject({ set: true, by_host: true, pending: false });
    expect([(await x.call("POST", "", { key: k })).status, (await x.call("POST", "/propr/remove")).status, x.changes()]).toEqual([409, 409, 0]);
  });
  test("remove takes only that key out of the file", async () => {
    const x = boot({}, { saved: proprKey(), restarts: false });
    storeSecrets(x.env, { TURSO_AUTH_TOKEN: "keep" });
    const r = await x.call("POST", "/propr/remove");
    expect(r.body).toMatchObject({ restarting: false, providers: expect.arrayContaining([expect.objectContaining({ id: "propr", set: false, pending: true })]) });
    expect(readSecrets(x.env)).toEqual({ TURSO_AUTH_TOKEN: "keep" });
    expect((await x.call("POST", "/propr/remove")).status).toBe(404);
  });
  test("a secrets file another password sealed is left alone", async () => {
    const k = proprKey();
    const x = boot({ [k]: [A] }, { saved: k });
    const before = readFileSync(secretsFile(x.env), "utf8");
    x.env.APP_PASSWORD = randomUUID();
    const r = await x.call("POST", "", { key: k });
    expect(r.status).toBe(409);
    expect(readFileSync(secretsFile(x.env), "utf8")).toBe(before);
  });
});

test("only the owner's session: no agent key, no stranger, no other site", async () => {
  const k = proprKey();
  const x = boot({ [k]: [A] });
  const agent = await new KeyStore(x.kv).create("a", ["journal:read", "journal:write"]);
  for (const headers of [{}, { authorization: `Bearer ${agent.key}` }] as Record<string, string>[])
    for (const [m, p] of [["GET", ""], ["POST", ""], ["POST", "/check"], ["POST", "/propr/remove"]] as const) expect([401, 403]).toContain((await x.call(m, p, m === "POST" ? { key: k } : undefined, headers)).status);
  expect((await x.call("POST", "", { key: k }, { authorization: basic, origin: "https://evil.example" })).status).toBe(403);
  expect([x.calls, x.changes()]).toEqual([[], 0]);
});

describe("a Hyperliquid key", () => {
  const start = async () => {
    const x = fakeHl({ now: Date.now(), cash: 10_000 });
    const env: Record<string, string | undefined> = { APP_PASSWORD: PW, SERVER_SECRETS_FILE: join(mkdtempSync(join(tmpdir(), "xk-")), "secrets.enc"), TRADING_ENABLED: "true" };
    const kv = new MemoryKv();
    const app = createApp({ env, journal: new Journal(kv), readRegimeFn: async (_e, at) => ({ at, m: null, error: null }), deskAccounts: async () => ({ accounts: [], error: null }), server: { exchangeKeys: { hostSet: new Set(), fetch: x.f, onChange: () => true } } });
    const call = async (path: string, body?: unknown, auth = basic) => {
      const r = await app(new Request(`https://desk.example/api/exchange-keys${path}`, { method: body ? "POST" : "GET", headers: { "content-type": "application/json", authorization: auth }, ...(body ? { body: JSON.stringify(body) } : {}) }));
      return { status: r.status, body: (await r.json()) as Record<string, any> };
    };
    const mine = (r: { body: Record<string, any> }) => r.body.providers.find((p: any) => p.id === "hyperliquid");
    return { ...x, kv, call, mine, key: randomBytes(32).toString("hex") };
  };

  test("saved: dry whatever TRADING_ENABLED says, with a 10% floor counted from now", async () => {
    const x = await start();
    expect((await x.call("/check", { key: x.key })).body).toMatchObject({ provider: { id: "hyperliquid" }, accounts: [{ id: HL_ID, balance: 10_000, mode: "dry" }] });
    expect(await readFloor(x.kv, HL_ID)).toBeNull();
    await setMode(x.kv, 0, HL_ID, "auto");
    const r = await x.call("", { key: x.key });
    expect([r.status, (await readModes(x.kv))[HL_ID] ?? "dry"]).toEqual([201, "dry"]);
    expect(x.mine(r)).toMatchObject({ set: true, floor: { account: HL_ID, pct: 10, equity: 10_000, change_pct: 0, floor_usd: 9_000, locked_at: null } });
    expect(x.st.actions).toEqual([]);
  });
  test("the floor is the owner's to change and reset, 1 to 50, and each change is in the audit log", async () => {
    const x = await start();
    expect((await x.call("/hyperliquid/floor", { reset: true })).status).toBe(404);
    await x.call("", { key: x.key });
    expect(x.mine(await x.call("/hyperliquid/floor", { pct: 15 })).floor).toMatchObject({ pct: 15, floor_usd: 8_500 });
    for (const b of [{ pct: 0 }, { pct: 51 }, { pct: "x" }, { other: 1 }]) expect([b, (await x.call("/hyperliquid/floor", b)).status]).toEqual([b, 400]);
    expect((await x.call("/propr/floor", { pct: 5 })).status).toBe(404);
    const agent = await new KeyStore(x.kv).create("t", ["trade:read", "trade:execute"], HL_ID);
    expect((await x.call("/hyperliquid/floor", { pct: 50 }, `Bearer ${agent.key}`)).status).toBe(401);
    expect((await readFloor(x.kv, HL_ID))!.pct).toBe(15);
    expect((await readAudit(x.kv, 20)).filter((a) => (a as { tool?: string }).tool === "exchange_floor_set")).toHaveLength(1);
  });
  test("an account in portfolio margin is not saved", async () => {
    const x = await start();
    x.st.mode = "portfolioMargin";
    const r = await x.call("", { key: x.key });
    expect([r.status, r.body.error]).toEqual([400, expect.stringContaining("not supported")]);
    expect(x.mine(await x.call("")).set).toBe(false);
  });
});
