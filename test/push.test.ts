// Phone alerts (src/push): what rings, what it says, that a failure is tried again and nothing rings twice, and who may
// turn them on. No push service is asked anything here.
import { describe, expect, test } from "bun:test";
import { createECDH, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deviceName } from "../src/devices/store.ts";
import { PROPOSAL_MAX_MS, PROPOSALS_KEY, ProposalStore } from "../src/exec/approvals.ts";
import { createApp } from "../src/journal/app.ts";
import { Journal, MemoryKv } from "../src/journal/store.ts";
import { pusher, pushLoop } from "../src/push/loop.ts";
import { ensurePushKeys, knownService, PHONES_KEY, pushKeys, readPhones, updatePhones, type Phone } from "../src/push/phones.ts";
import type { Note, Send, Sent } from "../src/push/send.ts";
import { alertOf, RINGS } from "../src/push/text.ts";
import { secretsFile } from "../src/server/secrets.ts";
import { Supervisor } from "../src/server/supervisor.ts";
import { appendItems, deskItem, DESK_KINDS, listSignals, PUSH_SENT_KEY, type DeskKind } from "../src/watch/queue.ts";

const MIN = 60_000, HOUR = 60 * MIN;
const T0 = Date.parse("2026-12-20T12:00:00Z");
const ENDPOINT = "https://fcm.googleapis.com/fcm/send/abc";
const KEYS = { PUSH_KEYS: "pub.priv" };
const PW = randomUUID();

/** Made-up private figures; none may reach a phone. */
const SECRET = "Propr 50K Pro (deadbeef) long 0.4321 BTC from 91234.5, risk $612, balance $51,870, stop 90111";
const ids: Array<[DeskKind, string, string, string]> = [
  ["manual_order", "desk-manual_order-nostop:propr-deadbeef:pos-9", "BTC", "BTC has no stop."],
  ["manual_order", "desk-manual_order-nearstop:propr-deadbeef:pos-9:90111", "ETH", "ETH is close to its stop."],
  ["manual_order", "desk-manual_order-stopx:pos-9:90111", "BTC", "BTC crossed its stop."],
  ["manual_order", "desk-manual_order-tgtx:pos-9:99111", "BTC", "BTC reached its target."],
  ["manual_order", "desk-manual_order-expired:T7K2", "SOL", "An order on SOL expired."],
  ["manual_order", "engine-ticket-T7K2", "SOL", "An order on SOL is yours to place."],
  ["manual_order", "desk-manual_order-T7K2", "SOL", "SOL needs a look."],
  ["limit_breach", "desk-limit_breach-daily:propr-deadbeef:2026-12-20", "", "An account is close to its daily loss limit."],
  ["limit_breach", "desk-limit_breach-floor:propr-deadbeef:2026-12-20", "", "An account is close to its loss floor."],
  ["limit_breach", "desk-limit_breach-target:propr-deadbeef", "", "An account reached its target."],
  ["order_failed", "engine-stop-refused-propr-deadbeef-BTC-1", "BTC", "A stop on BTC was refused."],
  ["order_failed", "engine-unsure-propr-deadbeef-BTC-1", "BTC", "An order on BTC may not have gone through."],
  ["order_failed", "engine-unsure-filled-propr-deadbeef-1", "BTC", "An unconfirmed order on BTC filled."],
  ["order_failed", "engine-failed-propr-deadbeef-BTC-1", "BTC", "An order on BTC failed."],
  ["order_failed", "hl-abc", "BTC", "An order on BTC needs a look."],
  ["guard_upkeep", "review-1", "BTC", "The stop on BTC was tightened."],
  ["server_loop", "server-watch-down-1", "", "Part of the server stopped working."],
  ["server_loop", "server-watch-up-1", "", "The server works again."],
];
const item = (kind: DeskKind, id: string, coin = "BTC", at = T0) => deskItem({ kind, id, coin, severity: "high", text: SECRET, at: new Date(at).toISOString(), detail: { title: SECRET, body: SECRET } });
const queue = (kv: MemoryKv, x: ReturnType<typeof item>) => appendItems(kv, [x], x.ts);
const phone = (id: string, since = T0 - HOUR): Phone => ({ id, name: "Chrome on Android", since: new Date(since).toISOString(), key: "pub", sub: { endpoint: `${ENDPOINT}-${id}`, keys: { p256dh: "p", auth: "a" } } });

async function setup(phones = [phone("one")]) {
  const kv = new MemoryKv();
  await updatePhones(kv, () => Object.fromEntries(phones.map((p) => [p.id, p])));
  const st = { t: T0, answer: { ok: true } as Sent, sent: [] as Array<{ to: string; note: Note; ttl: number }> };
  const send: Send = async (p, note, ttl) => (st.sent.push({ to: p.id, note, ttl }), st.answer);
  /** A server start: a loop with no memory of the last one. */
  const start = () => pusher({ kv, env: KEYS, send, now: () => st.t });
  const propose = async (coin = "BTC", side: "long" | "short" = "long") => {
    const q = await new ProposalStore(kv).add({ source: "engine", accountId: "propr-deadbeef", intent: { coin, side } as never, sized: {} as never, label: SECRET, ttlMs: PROPOSAL_MAX_MS }, st.t);
    await queue(kv, item("order_proposed", `engine-proposed-${q.id}`, coin, st.t));
    return q.id;
  };
  return { kv, st, start, propose };
}

describe("what rings, and what it says", () => {
  test("only the six kinds, for as long as each is worth it", () => {
    expect(RINGS).toEqual({ order_proposed: "4h", manual_order: "15m", limit_breach: "1h", order_failed: "1h", guard_upkeep: "1h", server_loop: "1h" });
    for (const k of DESK_KINDS) {
      const x = item(k, "x");
      expect([k, alertOf(x, T0, []) != null]).toEqual([k, k in RINGS && k !== "order_proposed"]);
      if (k === "manual_order") expect([alertOf(x, T0 + 15 * MIN - 1, []) != null, alertOf(x, T0 + 15 * MIN, [])]).toEqual([true, null]);
      else if (k in RINGS) expect(alertOf(x, T0 + HOUR, [])).toBeNull();
    }
  });

  test("the words are its own: no figure, account or queue text", async () => {
    for (const [kind, id, coin, title] of ids) expect([id, alertOf(item(kind, id, coin), T0, [])?.title]).toEqual([id, title]);
    // A coin that isn't one says nothing.
    expect(alertOf(item("order_failed", "hl-x", SECRET), T0, [])!.title).toBe("An order needs a look.");
    const { kv, st, start, propose } = await setup();
    for (const [kind, id, coin] of ids) await queue(kv, item(kind, id, coin));
    await propose("ETH", "short");
    await start()();
    expect(st.sent.length).toBe(ids.length + 1);
    for (const { note } of st.sent) {
      expect(Object.keys(note).filter((k) => !["title", "tag", "until"].includes(k))).toEqual([]);
      expect(note.title).not.toMatch(/\d|\$|%|propr|deadbeef|50K|balance/i);
      expect(note.title.length).toBeLessThan(60);
    }
  });

  test("an order says its coin and side, counts down to its expiry, and is quiet once answered", async () => {
    const { kv, st, start, propose } = await setup();
    const id = await propose();
    st.t += 20 * MIN;
    await start()();
    expect(st.sent).toEqual([{ to: "one", note: { title: "BTC long needs your OK.", tag: `engine-proposed-${id}`, until: T0 + 4 * HOUR }, ttl: 13_200 }]);
    for (const status of ["rejected", "sending", "placed", "superseded"]) {
      const x = await setup();
      await x.propose();
      const { value, version } = await x.kv.getVersioned(PROPOSALS_KEY);
      await x.kv.setIfVersion(PROPOSALS_KEY, version, (value as object[]).map((p) => ({ ...p, status })));
      await x.start()();
      expect([status, x.st.sent.length]).toEqual([status, 0]);
    }
    expect((await listSignals(kv, { unreviewed: 1 })).items[0]).toMatchObject({ id: `engine-proposed-${id}`, rang: new Date(st.t).toISOString() });
  });
});

describe("sending", () => {
  test("each phone once, and a restart repeats nothing", async () => {
    const { kv, st, start } = await setup([phone("one"), phone("two")]);
    await queue(kv, item("order_failed", "hl-1"));
    const pass = start();
    await pass();
    await pass();
    await start()();
    expect(st.sent.map((x) => x.to).sort()).toEqual(["one", "two"]);
    // The next one is seen without a restart.
    await queue(kv, item("order_failed", "hl-2"));
    await pass();
    expect(st.sent.length).toBe(4);
  });

  test("a failure is tried again, further apart, until the alert is too old", async () => {
    const { kv, st, start } = await setup();
    await queue(kv, item("manual_order", "desk-manual_order-nostop:a:b"));
    const pass = start();
    st.answer = { ok: false, gone: false, error: "the push service answered 503" };
    await expect(pass()).rejects.toThrow("503");
    expect(await pass()).toMatchObject({ waiting: true });
    expect(st.sent.length).toBe(1);
    st.t += 5_000;
    await expect(pass()).rejects.toThrow();
    st.t += 5_000;
    await pass();
    expect(st.sent.length).toBe(2);
    st.t += 5_000;
    st.answer = { ok: true };
    expect(await pass()).toMatchObject({ waiting: false });
    st.t += MIN;
    await pass();
    expect(st.sent.length).toBe(3);

    const y = await setup();
    await queue(y.kv, item("manual_order", "desk-manual_order-nostop:a:b"));
    y.st.answer = { ok: false, gone: false, error: "x" };
    const late = y.start();
    await late().catch(() => {});
    y.st.t += 15 * MIN;
    expect(await late()).toMatchObject({ waiting: false });
    expect(y.st.sent.length).toBe(1);
  });

  test("an order answered while its alert waits to be tried again is dropped", async () => {
    const { kv, st, start, propose } = await setup();
    const id = await propose();
    st.answer = { ok: false, gone: false, error: "x" };
    const pass = start();
    await pass().catch(() => {});
    await new ProposalStore(kv).mutate((l) => ({ list: l.map((p) => (p.id === id ? { ...p, status: "rejected" as const } : p)) }));
    st.t += MIN;
    st.answer = { ok: true };
    await pass();
    expect(st.sent.length).toBe(1);
  });

  test("a store that can't keep the record doesn't make it ring twice", async () => {
    const { kv, st, start } = await setup();
    await queue(kv, item("order_failed", "hl-1"));
    const set = kv.setIfVersion.bind(kv);
    let down = true;
    kv.setIfVersion = async (k, v, x) => (k === PUSH_SENT_KEY && down ? Promise.reject(new Error("store down")) : set(k, v, x));
    const pass = start();
    await expect(pass()).rejects.toThrow("store down");
    down = false;
    await pass();
    await start()();
    expect(st.sent.length).toBe(1);
  });

  test("nothing from before alerts were on, to a phone that is gone, or under old keys", async () => {
    const { kv, st, start } = await setup([phone("new", T0 + MIN), phone("gone"), { ...phone("old"), key: "another" }]);
    await queue(kv, item("order_failed", "hl-1"));
    st.answer = { ok: false, gone: true, error: "410" };
    await start()();
    expect(st.sent.map((x) => x.to)).toEqual(["gone"]);
    expect(Object.keys(await readPhones(kv)).sort()).toEqual(["new", "old"]);
  });

  test("the message really is encrypted for the phone and signed with the server's key", async () => {
    const env: Record<string, string | undefined> = { APP_PASSWORD: PW, SERVER_SECRETS_FILE: join(mkdtempSync(join(tmpdir(), "push-")), "secrets.enc") };
    const keys = await ensurePushKeys(env);
    expect(pushKeys(env)).toEqual(keys);
    expect(await ensurePushKeys(env)).toEqual(keys);
    expect(readFileSync(secretsFile(env), "utf8")).not.toContain(keys.privateKey);
    const me = createECDH("prime256v1");
    me.generateKeys();
    const auth = randomBytes(16).toString("base64url");
    const { generateRequestDetails } = await import("web-push");
    const r = generateRequestDetails({ endpoint: ENDPOINT, keys: { p256dh: me.getPublicKey("base64url"), auth } }, "hello", { vapidDetails: { subject: "mailto:a@b.invalid", ...keys }, TTL: 60, urgency: "high", topic: "t" });
    expect(r.headers).toMatchObject({ TTL: 60, Urgency: "high", Topic: "t" });
    // @ts-expect-error no types
    const ece = (await import("http_ece")).default as { decrypt: (b: Buffer, o: object) => Buffer };
    expect(ece.decrypt(r.body as Buffer, { version: "aes128gcm", privateKey: me, authSecret: auth }).toString()).toBe("hello");
  });
});

describe("who may turn them on", () => {
  const sub = (endpoint = ENDPOINT) => ({ endpoint, keys: { p256dh: createECDH("prime256v1").generateKeys("base64url"), auth: randomBytes(16).toString("base64url") } });
  function boot() {
    const env: Record<string, string | undefined> = { APP_PASSWORD: PW, SERVER_SECRETS_FILE: join(mkdtempSync(join(tmpdir(), "push-")), "secrets.enc") };
    const kv = new MemoryKv();
    const logs: string[] = [], sent: Note[] = [];
    let started = 0;
    const app = createApp({ env, journal: new Journal(kv), readRegimeFn: async (_e, at) => ({ at, m: null, error: null }), server: { phones: { onPhone: () => started++, send: async (_p, n) => (sent.push(n), { ok: true }), log: (m) => void logs.push(m) } } });
    const browser = (headers: Record<string, string> = {}) => {
      const jar = new Map<string, string>();
      const call = async (method: string, path: string, body?: unknown) => {
        const r = await app(new Request(`https://desk.example${path}`, { method, headers: { "content-type": "application/json", "user-agent": "Mozilla/5.0 (Linux; Android 16) Chrome/140 Mobile", cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; "), ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) }));
        for (const c of r.headers.getSetCookie()) jar.set(c.slice(0, c.indexOf("=")), c.slice(c.indexOf("=") + 1, c.indexOf(";")));
        const text = await r.text();
        return { status: r.status, text, body: (text ? JSON.parse(text) : {}) as Record<string, any> };
      };
      return { jar, call, signIn: () => call("POST", "/api/login", { password: PW }) };
    };
    return { env, kv, logs, sent, browser, started: () => started };
  }

  test("a signed-in page only: not signed out, not a script's password, not an agent key", async () => {
    const x = boot();
    for (const [headers, status] of [[{}, 401], [{ authorization: `Basic ${Buffer.from(`desk:${PW}`).toString("base64")}` }, 403], [{ authorization: "Bearer tsk_x" }, 401]] as const)
      for (const p of ["/api/phone/key", "/api/phone", "/api/phone/test"]) expect([p, (await x.browser(headers).call("POST", p, { subscription: sub() })).status]).toEqual([p, status]);
    expect([await readPhones(x.kv), pushKeys(x.env), x.started()]).toEqual([{}, null, 0]);
  });

  test("turn on, test, remove", async () => {
    const x = boot(), b = x.browser();
    await b.signIn();
    expect((await b.call("GET", "/api/phone")).body).toEqual({ on: false });
    const { key } = (await b.call("POST", "/api/phone/key")).body;
    expect(key).toBe(pushKeys(x.env)!.publicKey);
    const s = sub();
    expect((await b.call("POST", "/api/phone", { subscription: s })).status).toBe(201);
    expect(x.started()).toBe(1);
    expect(Object.values(await readPhones(x.kv))).toMatchObject([{ name: "Chrome on Android", key, sub: s }]);
    expect((await b.call("GET", "/api/phone")).body).toEqual({ on: true });
    expect((await b.call("POST", "/api/phone/test")).body).toEqual({ sent: true });
    expect(x.sent).toEqual([{ title: "Alerts work on this phone.", tag: "test" }]);
    // The same browser after its cookies were cleared is still one phone.
    const again = x.browser();
    await again.signIn();
    await again.call("POST", "/api/phone", { subscription: s });
    expect(Object.keys(await readPhones(x.kv)).length).toBe(1);
    expect((await b.call("GET", "/api/phone")).body).toEqual({ on: false });
    expect((await again.call("POST", "/api/phone/remove")).body).toEqual({ on: false });
    expect(await readPhones(x.kv)).toEqual({});
    expect((await again.call("POST", "/api/phone/test")).status).toBe(409);
    for (const secret of [pushKeys(x.env)!.privateKey, s.endpoint, s.keys.auth]) expect(x.logs.join("\n")).not.toContain(secret);
  });

  test("only the browsers' own push services", async () => {
    for (const ok of [ENDPOINT, "https://updates.push.services.mozilla.com/wpush/v2/x", "https://web.push.apple.com/x", "https://wns2-par02p.notify.windows.com/w/?token=x"]) expect([ok, knownService(ok)]).toEqual([ok, true]);
    const no = ["http://fcm.googleapis.com/x", "https://fcm.googleapis.com.evil.example/x", "https://fcm.googleapis.com:8443/x", "https://a@fcm.googleapis.com/x", "https://127.0.0.1/x", "https://evilpush.apple.com/x", "https://notify.windows.com.evil.example/", "nonsense"];
    const x = boot(), b = x.browser();
    await b.signIn();
    await b.call("POST", "/api/phone/key");
    for (const e of no) expect([e, (await b.call("POST", "/api/phone", { subscription: sub(e) })).status]).toEqual([e, 400]);
    expect((await b.call("POST", "/api/phone", { subscription: { endpoint: ENDPOINT, keys: { p256dh: "x", auth: "y" } } })).status).toBe(400);
    expect(await readPhones(x.kv)).toEqual({});
  });

  test("a phone's name", () => {
    expect(deviceName("Mozilla/5.0 (Linux; Android 16; K) AppleWebKit/537.36 Chrome/140.0 Mobile Safari/537.36")).toBe("Chrome on Android");
    expect(deviceName("")).toBe("Browser");
  });
});

test("the loop joins the running ones, once", async () => {
  const { kv, st } = await setup();
  await queue(kv, item("order_failed", "hl-1"));
  const sup = new Supervisor([], { kv: null, log: () => {} });
  sup.start();
  let went!: () => void;
  const sent = new Promise<void>((r) => (went = r));
  const spec = pushLoop({ kv, env: KEYS, now: () => st.t, send: async () => (went(), { ok: true }) });
  sup.add(spec);
  sup.add(spec);
  await sent;
  expect(sup.names).toEqual(["push"]);
  expect(sup.runs("push")).toBe(true);
  expect(sup.status("push")!.stale).toBe(false);
  await sup.stop();
  expect(await kv.version(PHONES_KEY)).toBe(1);
});
