// An order in words, end to end: the sentence, the call it comes to, and what reaches a venue. Hyperliquid is faked, and
// the agent's part runs on the paper account.
import { beforeEach, describe, expect, test } from "bun:test";
import { KeyStore } from "../src/core/auth.ts";
import { AgentJournal } from "../src/core/journal.ts";
import type { TradeCtx } from "../src/core/propr.ts";
import { algoPass } from "../src/algo/pass.ts";
import { MODES_KEY, proprDeskId } from "../src/engine/modes.ts";
import { createApp } from "../src/journal/app.ts";
import { Journal, MemoryKv } from "../src/journal/store.ts";
import { PAPER_ID } from "../src/paper/index.ts";
import { paperKv } from "../src/paper/kv.ts";
import { lookAtStanding, standing } from "../src/say/waiting.ts";
import type { Tape } from "../src/thesis/checks.ts";

type Row = Record<string, any>;
const PX: Row = { BTC: 90_000, ETH: 3_000 };
const ACCOUNT = "urn:prp-account:T";
const DESK = proprDeskId(ACCOUNT);
const json = (x: unknown, status = 200) => new Response(JSON.stringify(x), { status, headers: { "content-type": "application/json" } });
const ETH = { positionId: "P1", base: "ETH", positionSide: "long", quantity: "1", entryPrice: "3000", markPrice: "3000", status: "open" };
const STOP = { orderId: "S1", type: "stop_market", side: "sell", reduceOnly: true, status: "open", base: "ETH", positionSide: "long", triggerPrice: "2950", quantity: "1" };

/** Hyperliquid, Propr with one ETH long, and Claude when `claude` is given. */
function net(claude?: (body: Row) => Row) {
  const writes: Row[] = [];
  const asked: Row[] = [];
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    const body = init?.body ? (JSON.parse(String(init.body)) as Row) : {};
    if (url.host === "api.anthropic.com") {
      asked.push(body);
      return json({ id: "m", type: "message", role: "assistant", model: "x", usage: { input_tokens: 1, output_tokens: 1 }, ...claude!(body) });
    }
    if (url.host.includes("hyperliquid")) {
      if (body.type === "candleSnapshot") {
        const px = PX[body.req.coin] ?? 1;
        const step = body.req.interval === "1m" ? 60_000 : 3_600_000;
        const t0 = Math.floor(Date.now() / step) * step - 60 * step;
        return json(Array.from({ length: 61 }, (_, i) => ({ t: t0 + i * step, o: `${px}`, h: `${px * 1.0001}`, l: `${px * 0.9999}`, c: `${px}`, v: "1" })).filter((x) => x.t >= body.req.startTime - step));
      }
      if (body.type === "allMids") return json(Object.fromEntries(Object.entries(PX).map(([k, v]) => [k, `${v}`])));
      if (body.type === "l2Book") return json({ levels: [-1, 1].map((s) => [1, 2, 3].map((i) => ({ px: `${PX[body.coin] * (1 + s * i * 0.0001)}`, sz: "100", n: 1 }))) });
      return json([{ universe: Object.keys(PX).map((name) => ({ name, maxLeverage: 40, szDecimals: name === "BTC" ? 5 : 4 })) }, Object.values(PX).map((p) => ({ markPx: `${p}`, oraclePx: `${p}`, midPx: `${p}`, funding: "0", openInterest: "1", dayNtlVlm: "1", prevDayPx: `${p}` }))]);
    }
    const path = decodeURIComponent(url.pathname).replace(/^\/v1/, "");
    if ((init?.method ?? "GET") !== "GET") writes.push({ path, body });
    const page = (rows: Row[]) => json({ data: rows.slice(Number(url.searchParams.get("offset") ?? 0)), total: rows.length });
    if (path === "/leverage-limits/effective") return json({ defaultMax: 5, overrides: {} });
    if (path.startsWith("/health")) return json({ status: "OK", core: "OK" });
    if (path === "/challenge-attempts") return page([{ accountId: ACCOUNT, status: "active", initialBalance: 25_000 }]);
    if (/^\/accounts\/[^/]+$/.test(path)) return json({ balance: "25000", marginBalance: "25000", totalUnrealizedPnl: "0" });
    if (path.endsWith("/positions")) return page([ETH]);
    if (path.endsWith("/trades")) return page([]);
    if (path.endsWith("/orders")) return page([STOP]);
    if (path.includes("/margin-config/")) return json({ configId: "c", leverage: "1", marginMode: "cross" });
    return json({ message: `unexpected ${path}` }, 404);
  }) as typeof fetch;
  return { f, writes, asked };
}

const iso = () => new Date().toISOString();
/** A measured map: the biggest long cluster is the far one, and a small one sits just past it. */
const cells = (f: number, usd: number, px: number) => ({ priceLo: px * f, priceHi: px * f * 1.001, notionalUsd: usd, distancePct: 0 });
const mapOf = (coin: string, at = iso()) => ({ coins: [], liq: [{ coin, at, coverage: 0.6, positions: 900, trackedUsd: 1e9, long: cells(0.99, 2e7, PX[coin]), biggestLong: cells(0.97, 9e7, PX[coin]), short: cells(1.02, 1e7, PX[coin]), biggestShort: cells(1.04, 5e7, PX[coin]) }] });

async function agent(n = net(), env: Record<string, string> = {}, scopes: any = ["trade:read", "trade:execute"], limits?: Row) {
  const kv = new MemoryKv();
  const key = (await new KeyStore(kv).create("t", scopes, limits as never)).key;
  const app = createApp({ env: { APP_PASSWORD: "pw", ...env }, journal: new Journal(kv), readRegimeFn: async (_e, at) => ({ at, m: null, error: null }), agent: { editor: null, fetch: n.f } });
  const call = async (method: string, path: string, body?: unknown) => {
    const r = await app(new Request(`https://x.example/api/v1/propr/${path}`, { method, headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) }));
    return { status: r.status, body: (await r.json()) as Row };
  };
  const logs: string[] = [];
  const ctx = (now?: number) => ({ env: { APP_PASSWORD: "pw", ...env }, kv, journal: new AgentJournal(kv, null), caller: { keyId: "system", name: "algos" }, fetch: n.f, ...(now ? { now: () => now } : {}) }) as unknown as TradeCtx;
  const pass = (now?: number) => algoPass(ctx(now), (m) => logs.push(m));
  await pass();
  const say = (text: string, more: Row = {}) => call("POST", "read-order", { text, account: "paper", ...more });
  const hold = async (stop = 2) => {
    const r = await say(`buy 0.02 btc at market, stop ${stop}%, target 3R`);
    const sent = await call("POST", "order", { ...r.body.call.args, dry_run: false, request_id: "open" });
    expect([sent.status, sent.body.status]).toEqual([200, "placed"]);
  };
  const positions = async () => (await call("GET", "positions?account=paper")).body.positions as Row[];
  return { kv, n, call, say, hold, positions, pass, logs, paper: paperKv(kv, PAPER_ID) };
}
beforeEach(() => Object.assign(PX, { BTC: 90_000, ETH: 3_000 }));

describe("propr_read_order", () => {
  test("reads, works out, sends nothing; the call it gives does what it said", async () => {
    const a = await agent();
    const r = await a.say("buy 0.02 btc at market, stop 2%, target 3R");
    expect(r.body).toMatchObject({ status: "ready", account: "propr-paper", call: { tool: "propr_place_order", args: { symbol: "BTC", side: "long", type: "market", max_quantity: 0.02, stop: 88_200, targets: [95_400] } } });
    expect(await a.positions()).toHaveLength(0);
    await a.hold();
    const [p] = await a.positions();
    expect(p).toMatchObject({ symbol: "BTC", side: "long", stop: 88_200 });
    expect(p!.qty).toBeLessThanOrEqual(0.02);
    expect(a.n.writes).toEqual([]);
  });
  test("asks for what is missing and picks none of it", async () => {
    const a = await agent();
    expect((await a.say("twap into 1 btc over 2 hours")).body).toMatchObject({ status: "needs", needs: ["stop", "target"] });
    expect((await a.say("long btc")).body).toMatchObject({ status: "needs", needs: ["stop", "target", "size"] });
    expect((await a.say("twap into 1 btc over 2 hours", { stop: 88_000, target: 96_000 })).body).toMatchObject({ status: "ready", call: { args: { type: "twap", minutes: 120, stop: 88_000, targets: [96_000] } } });
  });
  test("a size asked for is a most: the account's own limit cuts it, and it says so", async () => {
    const r = await (await agent()).say("twap into 1 btc over 2 hours, stop 2%, target 3R");
    expect(r.body.gets.quantity).toBeLessThan(1);
    expect(r.body.cut).toMatch(/Asked for 1 BTC, and this account gets 0\.\d+\. What holds it/);
  });
  test("a price on the wrong side, a trigger that is already past and a refusal by the checks are not ready", async () => {
    const a = await agent();
    expect((await a.say("buy 0.01 btc at market, stop 91000, target 95000")).body.error).toMatch(/wrong side/);
    expect((await a.say("buy 0.01 btc at market, stop 88000, target 80000")).body.error).toMatch(/wrong side/);
    expect((await a.say("buy 0.01 btc if it drops below 95000, stop 80000, target 99000")).body.error).toMatch(/already below/);
    expect((await a.say("close my btc")).body.error).toMatch(/No BTC position is open/);
    await a.hold();
    const r = await a.say("buy 0.01 btc at market, stop 2%, target 3R");
    expect(r.body.status).toBe("refused");
    expect(r.body.call).toBeUndefined();
  });
  test("words nobody knows: no call", async () => {
    const r = await (await agent()).say("buy 0.01 btc at market, stop 2%, target 3R, but not if it rains");
    expect(r.body.status).toBe("unclear");
    expect(r.body.unread).toContain("rains");
    expect(r.body.call).toBeUndefined();
  });
  test("a stop under the biggest cluster: past its far edge, and never from an old map or none", async () => {
    const a = await agent();
    await a.hold(6);
    const none = await a.say("set my stop under the biggest liquidation cluster");
    expect(none.body.error).toMatch(/no usable map/);
    await a.kv.set("stops:latest", mapOf("BTC", new Date(Date.now() - 3 * 86_400_000).toISOString()));
    expect((await a.say("set my stop under the biggest liquidation cluster")).body.error).toMatch(/no usable map/);
    await a.kv.set("stops:latest", mapOf("BTC"));
    const r = await a.say("set my stop under the biggest liquidation cluster");
    expect(r.body.call.args.stop).toBeLessThan(PX.BTC * 0.97);
    expect(r.body.call.args.stop).toBeGreaterThan(PX.BTC * 0.95);
    expect(r.body.notes[0]).toMatch(/biggest cluster.*measured 0 min ago/);
    const near = await a.say("set my stop under the nearest liquidation cluster");
    expect(near.body.call.args.stop).toBeGreaterThan(PX.BTC * 0.975);
    // The rule of the exits holds: a stop only tightens.
    await a.call("POST", "exits", { ...near.body.call.args, dry_run: false, request_id: "x" });
    expect((await a.say("set my stop under the biggest liquidation cluster")).body.error).toMatch(/only tightens/);
    expect((await a.say("set my stop above the biggest liquidation cluster")).body.error).toMatch(/goes below/);
  });
  test("a view-only key reads the words and can't act on them; a coin the key may not trade is refused when sent", async () => {
    const v = await agent(net(), {}, ["trade:read"]);
    expect((await v.say("buy 0.02 btc at market, stop 2%, target 3R")).body.status).toBe("ready");
    expect((await v.call("POST", "standing", { text: "x", symbol: "BTC", account: "paper" })).status).toBe(403);
  });
});

describe("Claude's help with a sentence the rules can't read", () => {
  const text = "get me long 0.02 bitcoin right now please, bail 2% lower, aim for three times that";
  const says = (o: Row, stop = "end_turn") => () => ({ stop_reason: stop, content: [{ type: "text", text: JSON.stringify({ sentence: "", assumptions: [], problem: "", ...o }) }] });
  test("no key: nothing is asked, and the odd words come back", async () => {
    const n = net();
    expect((await (await agent(n)).say(text)).body.status).toBe("unclear");
    expect(n.asked).toEqual([]);
  });
  test("its sentence is read by the same rules, and shown", async () => {
    const n = net(says({ sentence: "buy 0.02 BTC at market, stop 2%, target 3R" }));
    const r = (await (await agent(n, { ANTHROPIC_API_KEY: "k" })).say(text)).body;
    expect(r).toMatchObject({ status: "ready", reread: "buy 0.02 BTC at market, stop 2%, target 3R", call: { args: { max_quantity: 0.02 } } });
    expect(JSON.stringify(n.asked[0]!.messages)).not.toContain("account");
  });
  test("a number it made up, a cut-off answer or a sentence the rules don't know is never used", async () => {
    for (const c of [says({ sentence: "buy 0.5 BTC at market, stop 2%, target 3R" }), says({ sentence: "buy 0.02 BTC at market, stop 2%, target 3R" }, "max_tokens"), says({ sentence: "buy 0.02 BTC somehow" })]) {
      const r = (await (await agent(net(c), { ANTHROPIC_API_KEY: "k" })).say(text)).body;
      expect(r.status).toBe("unclear");
      expect(r.call).toBeUndefined();
    }
  });
  test("smart money is never put to it: it could only swap one thing for another", async () => {
    const n = net(says({ sentence: "close my BTC" }));
    const a = await agent(n, { ANTHROPIC_API_KEY: "k" });
    expect((await a.say("if smart money turns net short btc, close half my long")).body.status).toBe("unclear");
    expect(n.asked).toEqual([]);
  });
});

describe("an instruction that waits", () => {
  const tape = (px: number | null, now = Date.now()): Tape => ({ now, coins: px == null ? {} : { ETH: { snapshot: { mark: px } } } }) as unknown as Tape;
  const set = async () => {
    const a = await agent();
    await a.hold();
    const r = await a.say("if ETH drops below 2800, close half my btc long");
    expect(r.body).toMatchObject({ status: "ready", when: "ETH trades below 2,800", call: { tool: "propr_standing_add" } });
    const add = await a.call("POST", "standing", r.body.call.args);
    expect([add.status, add.body.status]).toEqual([200, "waiting"]);
    return { ...a, add: r.body.call.args as Row };
  };
  const look = (a: Awaited<ReturnType<typeof set>>, px: number | null, now?: number) => lookAtStanding(a.paper, tape(px, now), { paper: true });
  const list = async (a: Awaited<ReturnType<typeof set>>) => (await a.call("GET", "standing?account=paper")).body;

  test("happens once, when it becomes true, and closes half on paper", async () => {
    const a = await set();
    const before = (await a.positions())[0]!.qty;
    expect((await look(a, 2_900)).met).toBe(0);
    expect((await look(a, null)).met).toBe(0);
    expect((await look(a, 2_790)).met).toBe(1);
    await a.pass();
    for (let i = 0; i < 4; i++) await a.pass(Date.now() + i * 5_000);
    const l = await list(a);
    expect(l.waiting).toEqual([]);
    expect(l.ended[0]).toMatchObject({ outcome: "done", text: "if ETH drops below 2800, close half my btc long" });
    expect((await a.positions())[0]!.qty).toBeCloseTo(before / 2, 4);
    expect(await look(a, 2_700)).toEqual({ looked: 0, met: 0 });
    expect(a.n.writes).toEqual([]);
  });
  test("true from the start, past its date, or met too long ago: nothing is done", async () => {
    const already = await set();
    await look(already, 2_700);
    await already.pass();
    expect((await list(already)).ended[0].outcome).toBe("already");
    const old = await set();
    await look(old, 2_700, Date.now() + 8 * 86_400_000);
    expect((await list(old)).ended[0].outcome).toBe("expired");
    const late = await set();
    await look(late, 2_900);
    await look(late, 2_700, Date.now() - 20 * 60_000);
    await late.pass();
    expect((await list(late)).ended[0]).toMatchObject({ outcome: "failed" });
    for (const a of [already, old, late]) expect((await a.positions())[0]!.qty).toBeGreaterThan(0.01);
  });
  test("the same one twice is one; it can be taken off; a new trade or a coin nobody watches can't wait", async () => {
    const a = await set();
    expect((await a.call("POST", "standing", a.add)).body.existing).toBe(true);
    const [s] = await standing(a.paper);
    expect((await a.call("POST", `standing/${s!.id}/remove`, { account: "paper" })).body.status).toBe("removed");
    expect((await list(a)).waiting).toEqual([]);
    expect((await a.say("buy 0.01 eth if btc drops below 80000, stop 2%, target 3R")).body.status).toBe("unclear");
    expect((await a.call("POST", "standing", { ...a.add, days: 90 })).status).toBe(400);
  });
  test("a position that was closed and opened again is not the one it was for", async () => {
    const a = await set();
    await look(a, 2_900);
    await a.call("POST", "close", { symbol: "BTC", account: "paper", dry_run: false, request_id: "c" });
    expect(await a.positions()).toHaveLength(0);
    const r = await a.say("buy 0.01 btc at market, stop 2%, target 3R");
    await a.call("POST", "order", { ...r.body.call.args, dry_run: false, request_id: "again" });
    const qty = (await a.positions())[0]!.qty;
    await look(a, 2_700);
    await a.pass();
    expect((await list(a)).ended[0].why).toMatch(/closed/);
    expect((await a.positions())[0]!.qty).toBe(qty);
  });
});

describe("the owner's screen", () => {
  async function desk(mode: "dry" | "approve" | "auto") {
    const n = net();
    const kv = new MemoryKv();
    await kv.set(MODES_KEY, { v: 1, modes: mode === "dry" ? {} : { [DESK]: mode }, migrated: true });
    await kv.set("algo:beat", Date.now());
    const env = { APP_PASSWORD: "pw", PROPR_API_KEY: "pk_live_test", TRADING_ENABLED: "true" };
    const app = createApp({ env, journal: new Journal(kv), readRegimeFn: async (_e, at) => ({ at, m: null, error: null }), agent: { editor: null, fetch: n.f } });
    const origin = "https://desk.example";
    const raw = (path: string, init: RequestInit = {}) => app(new Request(origin + path, { ...init, headers: { host: "desk.example", origin, "content-type": "application/json", ...(init.headers as Record<string, string>) } }));
    const cookie = ((await raw("/api/login", { method: "POST", body: JSON.stringify({ password: "pw" }) })).headers.get("set-cookie") ?? "").split(";")[0]!;
    const call = async (path: string, body?: unknown) => {
      const r = await raw(path, { method: body === undefined ? "GET" : "POST", headers: { cookie }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      return { status: r.status, body: (await r.json()) as Row };
    };
    let i = 0;
    const press = async (text: string) => {
      const r = await call("/api/orders/say", { text, account: DESK });
      expect([text, r.status, r.body.status, r.body.problem ?? r.body.error]).toEqual([text, 200, "ready", undefined]);
      return { read: r.body, sent: await call(r.body.request.path, { ...r.body.request.body, request_id: `p${++i}` }) };
    };
    const proposals = async () => (await call("/api/propr/proposals")).body.items as Row[];
    const pass = () => algoPass({ env, kv, journal: new AgentJournal(kv, null), caller: { keyId: "system", name: "algos" }, fetch: n.f } as unknown as TradeCtx, () => {});
    return { n, kv, raw, call, press, proposals, pass };
  }
  test("signed out: nothing", async () => {
    const d = await desk("approve");
    expect((await d.raw("/api/orders/say", { method: "POST", body: JSON.stringify({ text: "close my eth", account: DESK }) })).status).toBe(401);
  });
  test("reading asks for nothing", async () => {
    const d = await desk("auto");
    await d.call("/api/orders/say", { text: "close my eth", account: DESK });
    expect(await d.proposals()).toEqual([]);
    expect(d.n.writes).toEqual([]);
    expect((await d.call("/api/orders/say", { text: "close my eth", account: "paper" })).status).toBeGreaterThanOrEqual(400);
  });
  test("an entry becomes a proposal with the size asked for as its most, on auto as well; nothing is sent", async () => {
    for (const mode of ["approve", "auto"] as const) {
      const d = await desk(mode);
      const { sent, read } = await d.press("buy 0.01 btc at market, stop 2%, target 3R");
      expect([sent.status, sent.body.status]).toEqual([202, "proposed"]);
      const [p] = await d.proposals();
      expect(JSON.stringify(p)).toContain("BTC");
      expect(JSON.stringify(p)).toMatch(/"maxQty":0.01\b/);
      expect(read.notes.join(" ")).toMatch(/slippage/);
      expect(d.n.writes.filter((w) => /orders/.test(w.path))).toEqual([]);
    }
  });
  test("a TWAP out, a part in coins and a stop are asked for on auto and only written down elsewhere", async () => {
    const auto = await desk("auto");
    const twap = await auto.press("twap out of half my eth over 30 minutes");
    expect([twap.sent.body.status, twap.read.asks]).toEqual(["proposed", true]);
    expect(twap.read.request.body).toMatchObject({ share: 50, type: "twap", minutes: 30 });
    expect((await auto.press("sell 0.3 eth from my long")).read.request.body).toMatchObject({ quantity: 0.3 });
    const approve = await desk("approve");
    const stop = await approve.press("move my eth stop to 2970");
    expect([stop.sent.body.status, stop.read.asks]).toEqual(["recorded", false]);
    for (const d of [auto, approve]) expect(d.n.writes).toEqual([]);
  });
  test("an instruction that waits asks when its moment comes, and never sends", async () => {
    const d = await desk("auto");
    const { sent } = await d.press("if BTC drops below 80000, close half my eth long");
    expect(sent.body.status).toBe("waiting");
    expect((await d.call("/api/orders/standing")).body.waiting).toHaveLength(1);
    const at = (px: number): Tape => ({ now: Date.now(), coins: { BTC: { snapshot: { mark: px } } } }) as unknown as Tape;
    await lookAtStanding(d.kv, at(85_000));
    await lookAtStanding(d.kv, at(79_000));
    await d.pass();
    await d.pass();
    expect((await d.proposals()).filter((p) => p.status === "pending")).toHaveLength(1);
    expect(d.n.writes).toEqual([]);
    expect((await d.call("/api/orders/standing")).body.ended[0]).toMatchObject({ outcome: "asked" });
  });
});
