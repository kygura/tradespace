// Safe approvals (src/devices): the fingerprint before an order, a switch to Automatic or a change of exchange keys, what
// a computer may do, and Remove. The orders are made up and no venue is reached.
import { describe, expect, test } from "bun:test";
import { createHmac, randomUUID, scryptSync } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Fingerprints } from "../src/devices/fingerprint.ts";
import { DEVICES_KEY, readDevices, updateDevices } from "../src/devices/store.ts";
import { KeyStore } from "../src/core/auth.ts";
import { readInbox } from "../src/desk/inbox.ts";
import { readModes, setMode } from "../src/engine/modes.ts";
import { ProposalStore } from "../src/exec/approvals.ts";
import { createApp } from "../src/journal/app.ts";
import { Journal, MemoryKv } from "../src/journal/store.ts";
import { readPhones, updatePhones } from "../src/push/phones.ts";
import { authenticator } from "./authenticator.fixture.ts";

const PW = randomUUID();
const ORIGIN = "https://desk.example";
const PHONE = "Mozilla/5.0 (Linux; Android 16; K) AppleWebKit/537.36 Chrome/140.0 Mobile Safari/537.36";
const COMPUTER = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/140.0 Safari/537.36";
const basic = `Basic ${Buffer.from(`desk:${PW}`).toString("base64")}`;

function boot() {
  const kv = new MemoryKv();
  const env: Record<string, string | undefined> = { APP_PASSWORD: PW, TRADING_ENABLED: "false", SERVER_SECRETS_FILE: join(mkdtempSync(join(tmpdir(), "dev-")), "secrets.enc") };
  const st = { runs: 0 };
  const app = createApp({
    env, journal: new Journal(kv), readRegimeFn: async (_e, at) => ({ at, m: null, error: null }),
    // No live price: the fresh check runs, sends nothing and leaves the order waiting.
    engine: { client: null, mid: async () => (st.runs++, null), state: { accounts: async () => ({ accounts: [], manual: [], notes: [], error: null, at: "" }), propr: null, kv, switches: { tradingEnabled: false, killed: false } } as never },
    server: { exchangeKeys: { hostSet: new Set(), onChange: () => false, fetch: (async () => new Response("{}", { status: 401 })) as unknown as typeof fetch }, phones: { onPhone: () => {} } },
  });
  const browser = (ua: string) => {
    const jar = new Map<string, string>();
    const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
      const r = await app(new Request(`${ORIGIN}${path}`, { method, headers: { origin: ORIGIN, "content-type": "application/json", "user-agent": ua, cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; "), ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) }));
      for (const c of r.headers.getSetCookie()) {
        const [k, v] = [c.slice(0, c.indexOf("=")), c.slice(c.indexOf("=") + 1, c.indexOf(";"))];
        v ? jar.set(k, v) : jar.delete(k);
      }
      const text = await r.text();
      return { status: r.status, body: (text ? JSON.parse(text) : {}) as Record<string, any> };
    };
    return { jar, call, signIn: async () => ((await call("POST", "/api/login", { password: PW })), (await call("GET", "/api/devices")).body.items?.find((d: any) => d.here)?.id as string) };
  };
  const order = async (coin = "BTC", stop = 98_500) => (await new ProposalStore(kv).add({ source: "engine", accountId: "propr-made0001", intent: { coin, side: "long", entry: 100_000, stop, targets: [105_000], reason: "test" } as never, sized: {} as never, ttlMs: 3_600_000 }, Date.now())).id;
  return { kv, app, st, browser, order };
}
type World = ReturnType<typeof boot>;

/** A phone with its fingerprint set up. */
async function phoneOf(x: World) {
  const b = x.browser(PHONE), print = authenticator(ORIGIN);
  const id = await b.signIn();
  const { options } = (await b.call("POST", "/api/devices/fingerprint/options", {})).body;
  expect(options.authenticatorSelection).toMatchObject({ userVerification: "required", authenticatorAttachment: "platform" });
  expect((await b.call("POST", "/api/devices/fingerprint", { response: print.create(options) })).status).toBe(201);
  const approve = (order: string, fingerprint?: unknown) => b.call("POST", `/api/propr/proposals/${order}/approve`, fingerprint ? { fingerprint } : {});
  const ask = async (order: string) => {
    const r = await approve(order);
    expect([r.status, r.body.code]).toEqual([428, "fingerprint"]);
    return r.body.options as { challenge: string; userVerification: string; allowCredentials: { id: string }[] };
  };
  return { ...b, id, print, approve, ask };
}
const waits = async (x: World, id: string) => (await new ProposalStore(x.kv).list(Date.now())).find((p) => p.id === id)!.status;

describe("an order on the phone", () => {
  test("refused without a fingerprint; with it, the fresh check runs", async () => {
    const x = boot(), p = await phoneOf(x), id = await x.order();
    const options = await p.ask(id);
    expect(options).toMatchObject({ userVerification: "required", allowCredentials: [{ id: p.print.id }] });
    expect([x.st.runs, await waits(x, id)]).toEqual([0, "pending"]);
    const r = await p.approve(id, p.print.get(options));
    expect([r.status, r.body.proposal.reasons[0]]).toEqual([200, expect.stringContaining("no live price")]);
    expect(x.st.runs).toBe(1);
  });

  test("refused with another order's, or this order's once its numbers changed", async () => {
    const x = boot(), p = await phoneOf(x), a = await x.order("BTC"), b = await x.order("ETH");
    expect((await p.approve(b, p.print.get(await p.ask(a)))).status).toBe(403);
    const asked = await p.ask(a);
    const store = new ProposalStore(x.kv);
    await store.mutate((l) => ({ list: l.map((q) => (q.id === a && q.source === "engine" ? { ...q, intent: { ...q.intent, stop: 90_000 } } : q)) }));
    const r = await p.approve(a, p.print.get(asked));
    expect([r.status, r.body.code, x.st.runs, await waits(x, a)]).toEqual([403, "fingerprint_wrong", 0, "pending"]);
  });

  test("refused with a used one, right or wrong the first time", async () => {
    const x = boot(), p = await phoneOf(x), id = await x.order(), other = await x.order("ETH");
    const answer = p.print.get(await p.ask(id));
    expect((await p.approve(id, answer)).status).toBe(200);
    expect((await p.approve(id, answer)).status).toBe(403);
    const wasted = p.print.get(await p.ask(id));
    await p.approve(other, wasted);
    expect((await p.approve(id, wasted)).status).toBe(403);
    expect(x.st.runs).toBe(1);
  });

  test("refused after two minutes, from another phone's key, another site, or without the owner being checked", async () => {
    const x = boot(), p = await phoneOf(x), id = await x.order();
    expect((await p.approve(id, authenticator(ORIGIN).get(await p.ask(id)))).status).toBe(403);
    expect((await p.approve(id, p.print.get(await p.ask(id), { uv: false }))).status).toBe(403);
    expect((await p.approve(id, p.print.get(await p.ask(id), { origin: "https://desk.example.evil" }))).status).toBe(403);
    for (const junk of [true, "x", {}, { response: { clientDataJSON: "e30" } }]) expect((await p.approve(id, junk)).status).toBe(403);
    let t = Date.now();
    const prints = new Fingerprints(x.kv, () => t);
    const req = new Request(ORIGIN);
    const ask = async () => ((await (await prints.check(req, p.id, "a", undefined))!.json()) as { options: { challenge: string } }).options;
    const late = p.print.get(await ask());
    t += 120_000;
    expect((await prints.check(req, p.id, "a", late))!.status).toBe(403);
    const inTime = p.print.get(await ask());
    t += 119_000;
    expect(await prints.check(req, p.id, "a", inTime)).toBeNull();
    expect(x.st.runs).toBe(0);
  });

  test("an order already answered or gone never asks", async () => {
    const x = boot(), p = await phoneOf(x), id = await x.order();
    await p.call("POST", `/api/propr/proposals/${id}/reject`);
    expect([(await p.approve(id)).status, (await p.approve("nope")).status]).toEqual([409, 404]);
  });

  test("Automatic and exchange keys take one too; asking first, and only checking a key, don't", async () => {
    const x = boot(), p = await phoneOf(x);
    const mode = (account: string, fingerprint?: unknown) => p.call("PUT", "/api/desk-modes", { account, mode: "auto", fingerprint });
    const asked = await mode("propr-a");
    expect(asked.status).toBe(428);
    expect((await mode("propr-b", p.print.get(asked.body.options))).status).toBe(403);
    expect(await readModes(x.kv)).toEqual({});
    expect((await mode("propr-a", p.print.get((await mode("propr-a")).body.options))).body.modes).toEqual({ "propr-a": "auto" });
    expect((await p.call("PUT", "/api/desk-modes", { account: "propr-a", mode: "approve" })).status).toBe(200);
    const save = (key: string, fingerprint?: unknown) => p.call("POST", "/api/exchange-keys", { key, provider: "propr", fingerprint });
    const one = await save("key-one");
    expect(one.status).toBe(428);
    expect((await save("key-two", p.print.get(one.body.options))).status).toBe(403);
    // Past the fingerprint: the provider refuses the made-up key.
    expect((await save("key-one", p.print.get((await save("key-one")).body.options))).status).toBe(400);
    expect((await p.call("POST", "/api/exchange-keys/propr/remove", {})).status).toBe(428);
    expect((await p.call("POST", "/api/exchange-keys/check", { key: "key-one", provider: "propr" })).status).toBe(400);
  });
});

describe("who needs a fingerprint", () => {
  test("before the first one everything works as it did, but a phone is asked to set it up", async () => {
    const x = boot(), id = await x.order(), c = x.browser(COMPUTER), p = x.browser(PHONE);
    await c.signIn();
    await p.signIn();
    expect((await p.call("POST", `/api/propr/proposals/${id}/approve`, {})).body.code).toBe("set_up");
    expect((await c.call("POST", `/api/propr/proposals/${id}/approve`, {})).status).toBe(200);
    expect((await x.browser("curl/8").call("POST", `/api/propr/proposals/${id}/approve`, {}, { authorization: basic })).status).toBe(200);
  });

  test("a phone can't skip it by saying it is a computer", async () => {
    const x = boot(), p = await phoneOf(x), id = await x.order(), path = `/api/propr/proposals/${id}/approve`;
    // The same phone with a computer's name.
    expect((await p.call("POST", path, {}, { "user-agent": COMPUTER, "sec-ch-ua-mobile": "?0" })).status).toBe(428);
    // The same phone as a browser never seen before, signed in with the password.
    const fresh = x.browser(COMPUTER);
    await fresh.signIn();
    expect((await fresh.call("POST", path, {})).body.code).toBe("allow_first");
    // The password with no page behind it.
    expect((await x.browser(COMPUTER).call("POST", path, {}, { authorization: basic })).status).toBe(403);
    // It can't let itself in, or set up a key of its own on an older sign-in.
    const me = (await fresh.call("GET", "/api/devices")).body.items.find((d: any) => d.here).id;
    expect((await fresh.call("POST", `/api/devices/${me}/allow`, {})).body.code).toBe("phone_only");
    expect((await fresh.call("PUT", "/api/desk-modes", { account: "propr-a", mode: "auto" })).status).toBe(403);
    expect((await fresh.call("POST", "/api/exchange-keys", { key: "k", provider: "propr" })).status).toBe(403);
    expect(x.st.runs).toBe(0);
  });

  test("a computer the phone allowed keeps its two presses, also after signing in again, until it is removed", async () => {
    const x = boot(), p = await phoneOf(x), id = await x.order(), c = x.browser(COMPUTER), path = `/api/propr/proposals/${id}/approve`;
    const cid = await c.signIn();
    const other = await x.browser(COMPUTER).signIn();
    const allow = (d: string, fingerprint?: unknown) => p.call("POST", `/api/devices/${d}/allow`, { fingerprint });
    const asked = await allow(cid);
    expect(asked.status).toBe(428);
    expect((await allow(other, p.print.get(asked.body.options))).status).toBe(403);
    expect((await allow(cid, p.print.get((await allow(cid)).body.options))).body.items.find((d: any) => d.id === cid)).toMatchObject({ allowed: true, phone: false });
    expect((await c.call("POST", path, {})).status).toBe(200);
    await c.call("POST", "/api/logout");
    expect((await c.call("POST", path, {})).status).toBe(401);
    expect(await c.signIn()).toBe(cid);
    expect((await c.call("POST", path, {})).status).toBe(200);
    expect((await p.call("POST", `/api/devices/${cid}/remove`, {})).status).toBe(200);
    expect((await c.call("POST", path, {})).status).toBe(401);
    expect(await c.signIn()).not.toBe(cid);
    expect((await c.call("POST", path, {})).body.code).toBe("allow_first");
  });

  test("once one exists, another is set up only soon after the password, and never over the first", async () => {
    const x = boot(), p = await phoneOf(x), two = x.browser(PHONE);
    expect((await p.call("POST", "/api/devices/fingerprint/options", {})).status).toBe(409);
    await two.signIn();
    expect((await two.call("POST", "/api/devices/fingerprint/options", {})).status).toBe(200);
    const exp = Math.floor(Date.now() / 1000) + 30 * 86400 - 601;
    two.jar.set("desk_session", oldCookie(exp));
    await two.call("GET", "/api/session");
    expect((await two.call("POST", "/api/devices/fingerprint/options", {})).status).toBe(403);
    // A script's password is no page.
    expect((await x.browser(PHONE).call("POST", "/api/devices/fingerprint/options", {}, { authorization: basic })).status).toBe(403);
  });
});

/** A cookie as they were before they named their device. */
function oldCookie(exp: number) {
  const key = scryptSync(PW, "tradespace:desk-cookie", 32, { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  return `${exp}.${createHmac("sha256", key).update("desk-session:" + exp).digest("base64url")}`;
}

describe("sign-ins", () => {
  test("Remove ends the phone's sign-in, alerts and fingerprint, and nobody else's", async () => {
    const x = boot(), p = await phoneOf(x), c = x.browser(COMPUTER), id = await x.order();
    await c.signIn();
    await updatePhones(x.kv, () => ({ [p.id]: { id: p.id, name: "", since: "", key: "k", sub: { endpoint: "e", keys: { p256dh: "", auth: "" } } } }));
    const kept = new Map(p.jar);
    const answer = p.print.get(await p.ask(id));
    expect((await c.call("POST", `/api/devices/${p.id}/remove`, {})).status).toBe(200);
    expect(await readPhones(x.kv)).toEqual({});
    expect((await readDevices(x.kv)).list[p.id]).toBeUndefined();
    expect((await p.approve(id, answer)).status).toBe(401);
    expect((await p.call("GET", "/api/state")).status).toBe(401);
    expect((await p.call("GET", "/api/session")).body.authed).toBe(false);
    expect((await c.call("GET", "/api/session")).body.authed).toBe(true);
    // Signing in again makes it a new device with nothing set up, and the rule stays on.
    p.jar.clear();
    for (const [k, v] of kept) p.jar.set(k, v);
    expect(await p.signIn()).not.toBe(p.id);
    expect((await p.approve(id)).body.code).toBe("set_up");
    expect((await readDevices(x.kv)).strict).toBeString();
    expect(x.st.runs).toBe(0);
  });

  test("a phone removes itself and loses its cookies", async () => {
    const x = boot(), p = await phoneOf(x);
    expect((await p.call("POST", `/api/devices/${p.id}/remove`, {})).status).toBe(200);
    expect(p.jar.size).toBe(0);
  });

  test("one from before cookies named their device keeps working, gets a name at the next load, and can be removed", async () => {
    const x = boot(), c = x.browser(COMPUTER), old = x.browser(PHONE);
    await c.signIn();
    const exp = Math.floor(Date.now() / 1000) + 9 * 86400, was = oldCookie(exp);
    old.jar.set("desk_session", was);
    expect((await old.call("GET", "/api/state")).status).toBe(200);
    expect((await old.call("GET", "/api/session")).body.authed).toBe(true);
    const id = (await old.call("GET", "/api/devices")).body.items.find((d: any) => d.here).id;
    expect(old.jar.get("desk_session")).toStartWith(`${exp}.${id}.`);
    await c.call("POST", `/api/devices/${id}/remove`, {});
    expect((await old.call("GET", "/api/state")).status).toBe(401);
    // Nor with the cookie it had before, alone.
    old.jar.clear();
    old.jar.set("desk_session", was);
    expect((await old.call("GET", "/api/state")).status).toBe(401);
  });

  test("a cookie changed by hand is no sign-in", async () => {
    const x = boot(), a = x.browser(PHONE), b = x.browser(COMPUTER);
    const ida = await a.signIn(), idb = await b.signIn();
    const [exp, , sig] = a.jar.get("desk_session")!.split(".");
    for (const v of [`${exp}.${idb}.${sig}`, `${exp}.${sig}`, `${Number(exp) + 1}.${ida}.${sig}`, `${exp}.${ida}.${sig}.x`]) {
      a.jar.set("desk_session", v);
      expect((await a.call("GET", "/api/state")).status).toBe(401);
    }
  });

  test("sign-ins that ran out leave the list; a fingerprint and an allowed computer stay", async () => {
    const kv = new MemoryKv(), row = { name: "x", phone: false, since: "", exp: 1 };
    await kv.setIfVersion(DEVICES_KEY, await kv.version(DEVICES_KEY), { list: { gone: row, ok: { ...row, allowed: "2026-01-01T00:00:00Z" } }, removed: { ancient: { at: "2020-01-01T00:00:00Z" } } });
    const d = await updateDevices(kv, Date.now(), () => {});
    expect([Object.keys(d.list), d.removed]).toEqual([["ok"], {}]);
  });
});

describe("what an agent or a setup may do on an auto account", () => {
  const A = "propr-made0001";
  const agentKey = async (x: World, scopes: string[], account?: string) => (await new KeyStore(x.kv).create("k", scopes, account)).record.id;

  test("a key that can trade takes a fingerprint to be made or let do more, never to be held back", async () => {
    const x = boot(), p = await phoneOf(x), c = x.browser(COMPUTER);
    await c.signIn();
    const signed = async (path: string, body: object) => {
      const asked = await p.call("POST", path, body);
      expect(asked.status).toBe(428);
      return p.call("POST", path, { ...body, fingerprint: p.print.get(asked.body.options) });
    };
    const make = { name: "bot", scopes: [" trade:execute"], confirm_execute: true, account: "paper" };
    expect((await c.call("POST", "/api/agent-keys", make)).body.code).toBe("allow_first");
    expect((await x.browser("curl/8").call("POST", "/api/agent-keys", make, { authorization: basic })).status).toBe(403);
    expect(await new KeyStore(x.kv).all()).toEqual([]);
    const made = await signed("/api/agent-keys", make);
    expect(made.status).toBe(201);
    const k = `/api/agent-keys/${made.body.record.id}`;
    for (const [path, body] of [[`${k}/limits`, { limits: { maxRiskPct: 1, coins: ["BTC", "ETH"] } }], [`${k}/limits`, { limits: { maxRiskPct: 0.5, coins: ["BTC"] } }], [`${k}/pause`, {}], ["/api/agent-keys/all/pause", {}]] as const)
      expect((await c.call("POST", path, body)).status).toBe(200);
    for (const limits of [{}, { maxRiskPct: 1, coins: ["BTC"] }, { maxRiskPct: 0.5 }, { maxRiskPct: 0.5, coins: ["BTC", "SOL"] }]) expect((await c.call("POST", `${k}/limits`, { limits })).status).toBe(403);
    // A last day and a loss budget are the same: less is free, more or none is not.
    const held = { maxRiskPct: 0.5, coins: ["BTC"] };
    expect((await c.call("POST", `${k}/limits`, { limits: { ...held, until: "2099-06-30", lossUsd: 400 } })).status).toBe(200);
    expect((await c.call("POST", `${k}/limits`, { limits: { ...held, until: "2099-06-29", lossUsd: 300 } })).status).toBe(200);
    for (const more of [{ until: "2099-06-30", lossUsd: 300 }, { until: "2099-06-29", lossUsd: 301 }, { lossUsd: 300 }, { until: "2099-06-29" }]) expect((await c.call("POST", `${k}/limits`, { limits: { ...held, ...more } })).status).toBe(403);
    expect((await c.call("POST", `${k}/resume`, {})).status).toBe(403);
    expect((await signed(`${k}/resume`, {})).status).toBe(200);
    expect((await c.call("POST", "/api/agent-keys/all/resume", {})).status).toBe(403);
    expect((await signed("/api/agent-keys/all/resume", {})).status).toBe(200);
    // One that writes setups can arm them, and a second one can write the read an auto account waits for.
    const writer = { name: "w", scopes: ["journal:write"] };
    expect((await c.call("POST", "/api/agent-keys", writer)).body.code).toBe("allow_first");
    expect((await signed("/api/agent-keys", writer)).status).toBe(201);
    const loose = await agentKey(x, ["trade:execute"]);
    expect((await c.call("POST", `/api/agent-keys/${loose}/account`, { account: "paper" })).status).toBe(403);
    expect((await signed(`/api/agent-keys/${loose}/account`, { account: "paper" })).status).toBe(200);
    expect((await c.call("POST", `${k}/revoke`, {})).status).toBe(200);
    // One that can't trade is as it was.
    const reader = await c.call("POST", "/api/agent-keys", { name: "r", scopes: ["journal:read"] });
    for (const act of ["pause", "resume"]) expect((await c.call("POST", `/api/agent-keys/${reader.body.record.id}/${act}`, {})).status).toBe(200);
  });

  test("before the first fingerprint a computer makes one and arms as it did", async () => {
    const x = boot(), c = x.browser(COMPUTER);
    await c.signIn();
    await setMode(x.kv, Date.now(), A, "auto");
    expect((await c.call("POST", "/api/agent-keys", { name: "bot", scopes: ["trade:execute"], confirm_execute: true, account: "paper" })).status).toBe(201);
    expect((await c.call("POST", "/api/inbox", setup)).status).toBe(201);
  });

  const setup = { coin: "BTC", side: "long", entries: [100_000], stop: 98_000, targets: [106_000], accounts: [A], rationale: "x", max_risk_pct: 1 };
  const go = { verdict: "go", bias: "long", thesis: "t" };

  test("a setup takes one to do more on an auto account, never to do less", async () => {
    const x = boot(), p = await phoneOf(x), c = x.browser(COMPUTER);
    await c.signIn();
    await setMode(x.kv, Date.now(), A, "auto");
    const no = async (method: string, path: string, body: object = {}) => expect((await c.call(method, `/api/inbox${path}`, body)).body.code).toBe("allow_first");
    const yes = async (method: string, path: string, body: object = {}) => {
      const r = await c.call(method, `/api/inbox${path}`, body);
      expect([path, r.status < 300, r.body.error]).toEqual([path, true, undefined]);
      return r.body;
    };
    await no("POST", "", setup);
    await no("POST", "", { ...setup, accounts: [] });
    expect((await readInbox(x.kv)).items).toEqual([]);
    const other = await yes("POST", "", { ...setup, coin: "ETH", accounts: ["propr-other"] });
    for (const accounts of [[], [A]]) await no("PATCH", `/${other.id}`, { accounts });
    const { id } = await yes("POST", "", { ...setup, arm: false });
    await no("POST", `/${id}/arm`);
    await no("POST", `/${id}/read`, go);
    // The phone's own press, for this setup as it is.
    const asked = await p.call("POST", `/api/inbox/${id}/arm`, {});
    expect(asked.status).toBe(428);
    expect((await p.call("POST", `/api/inbox/${id}/arm`, { fingerprint: p.print.get(asked.body.options) })).body.state).toBe("armed");
    for (const more of [{ stop: 97_000 }, { max_risk_pct: 2 }, { max_risk_pct: null }, { expires_in_hours: 700 }, { targets: [110_000] }]) {
      await no("PATCH", `/${id}`, more);
    }
    await no("POST", `/${id}/read`, go);
    await yes("PATCH", `/${id}`, { max_risk_pct: 0.5, expires_in_hours: 1, rationale: "y", invalidation_level: 98_500 });
    await yes("POST", `/${id}/read`, { ...go, verdict: "hold" });
    await yes("POST", `/${id}/hold`, {});
    await no("POST", `/${id}/release`);
    await yes("POST", `/${id}/cancel`, {});
  });

  test("a fingerprint given for a setup doesn't arm it once its numbers changed", async () => {
    const x = boot(), p = await phoneOf(x);
    await setMode(x.kv, Date.now(), A, "auto");
    const { id } = (await p.call("POST", "/api/inbox", { ...setup, arm: false })).body;
    const asked = await p.call("POST", `/api/inbox/${id}/arm`, {});
    await p.call("PATCH", `/api/inbox/${id}`, { stop: 90_000 });
    expect((await p.call("POST", `/api/inbox/${id}/arm`, { fingerprint: p.print.get(asked.body.options) })).status).toBe(403);
    expect((await readInbox(x.kv)).items[0]!.state).toBe("logged");
  });
});

describe("Sign out", () => {
  test("ends a copied cookie; the same device signs in again at once and keeps its fingerprint", async () => {
    const x = boot(), p = await phoneOf(x), c = x.browser(COMPUTER), other = x.browser(COMPUTER);
    await other.signIn();
    const cid = await c.signIn();
    for (const b of [p, c]) {
      for (let i = 0; i < 3; i++) {
        const copy = b.jar.get("desk_session")!;
        expect((await b.call("POST", "/api/logout")).status).toBe(204);
        expect((await x.browser(COMPUTER).call("GET", "/api/devices", undefined, { cookie: `desk_session=${copy}` })).status).toBe(401);
        expect(await b.signIn()).toBe(b === p ? p.id : cid);
        expect((await x.browser(COMPUTER).call("GET", "/api/devices", undefined, { cookie: `desk_session=${copy}` })).status).toBe(401);
      }
    }
    expect((await readDevices(x.kv)).list[p.id]!.print).toBeTruthy();
    expect((await other.call("GET", "/api/devices")).status).toBe(200);
  });
});
