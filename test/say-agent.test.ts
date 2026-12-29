// The desk's agent, end to end with a scripted Claude: what each account lets it do, whatever it asks for. Hyperliquid and
// Propr are faked; paper is the real paper account's code.
import { describe, expect, test } from "bun:test";
import { AgentJournal } from "../src/core/journal.ts";
import { readAudit } from "../src/core/auth.ts";
import type { TradeCtx } from "../src/core/propr.ts";
import { algoPass } from "../src/algo/pass.ts";
import { MODES_KEY, proprDeskId } from "../src/engine/modes.ts";
import { createApp } from "../src/journal/app.ts";
import { Journal, MemoryKv } from "../src/journal/store.ts";
import { ACTS, DESK_SYSTEM, deskDefs, deskTools } from "../src/say/agent.ts";
import { TOOLS } from "../src/agent/tools.ts";

type Row = Record<string, any>;
const PX: Row = { BTC: 90_000, ETH: 3_000 };
const ACCOUNT = "urn:prp-account:T";
const DESK = proprDeskId(ACCOUNT);
const KEY = "k".repeat(40);
const json = (x: unknown, status = 200) => new Response(JSON.stringify(x), { status, headers: { "content-type": "application/json" } });
const ETH = { positionId: "P1", base: "ETH", positionSide: "long", quantity: "1", entryPrice: "3000", markPrice: "3000", status: "open" };
const STOP = { orderId: "S1", type: "stop_market", side: "sell", reduceOnly: true, status: "open", base: "ETH", positionSide: "long", triggerPrice: "2950", quantity: "1" };

function net() {
  const writes: Row[] = [];
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    const body = init?.body ? (JSON.parse(String(init.body)) as Row) : {};
    if (url.host.includes("hyperliquid")) {
      if (body.type === "candleSnapshot") {
        const px = PX[body.req.coin] ?? 1;
        const step = body.req.interval === "1m" ? 60_000 : 3_600_000;
        const t0 = Math.floor(Date.now() / step) * step - 60 * step;
        return json(Array.from({ length: 61 }, (_, i) => ({ t: t0 + i * step, o: `${px}`, h: `${px * 1.0001}`, l: `${px * 0.9999}`, c: `${px}`, v: "1" })).filter((x) => x.t >= body.req.startTime - step));
      }
      if (body.type === "allMids") return json(Object.fromEntries(Object.entries(PX).map(([k, v]) => [k, `${v}`])));
      if (body.type === "l2Book") return json({ levels: [-1, 1].map((s) => [1, 2, 3].map((i) => ({ px: `${PX[body.coin] * (1 + s * i * 0.0001)}`, sz: "100", n: 1 }))) });
      return json([{ universe: Object.keys(PX).map((name) => ({ name, maxLeverage: 40, szDecimals: name === "BTC" ? 5 : 4 })) }, Object.values(PX).map((p) => ({ markPx: `${p}`, oraclePx: `${p}`, midPx: `${p}`, funding: "0.00001", openInterest: "1000", dayNtlVlm: "1000000000", prevDayPx: `${p}`, premium: "0" }))]);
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
  return { f, writes };
}

/** What Claude does, one entry a round: tool calls, or its last words. It may look at what came back. */
type Turn = Array<[string, Row]> | string | Error;
async function desk(script: Turn[], o: { mode?: "approve" | "auto" | "dry"; routine?: boolean } = {}) {
  const n = net();
  const kv = new MemoryKv();
  const mode = o.mode ?? "auto";
  await kv.set(MODES_KEY, { v: 1, modes: mode === "dry" ? {} : { [DESK]: mode }, migrated: true });
  const env: Record<string, string> = { APP_PASSWORD: "pw", PROPR_API_KEY: "pk_live_test", TRADING_ENABLED: "true", ...(o.routine ? { CLAUDE_ROUTINE_TOKEN: "t", AGENT_KEY: KEY } : { ANTHROPIC_API_KEY: "k" }) };
  const asked: Row[] = [];
  const messagesStream = async (p: Row) => {
    asked.push(structuredClone(p));
    const t = script[asked.length - 1]!;
    if (t instanceof Error) throw t;
    const content = typeof t === "string" ? [{ type: "text", text: t }] : t.map(([name, input], i) => ({ type: "tool_use", id: `t${asked.length}-${i}`, name, input }));
    return { content, stop_reason: typeof t === "string" ? "end_turn" : "tool_use", usage: { input_tokens: 1, output_tokens: 1 } };
  };
  const app = createApp({ env, journal: new Journal(kv), readRegimeFn: async (_e, at) => ({ at, m: null, error: null }), agent: { editor: null, fetch: n.f }, research: { messagesStream } as never, routineFetch: (async () => json({ claude_code_session_url: "https://claude.ai/code/session_x" })) as never });
  const origin = "https://desk.example";
  const raw = async (path: string, init: RequestInit = {}) => {
    const r = await app(new Request(origin + path, { ...init, headers: { host: "desk.example", origin, "content-type": "application/json", ...(init.headers as Record<string, string>) } }));
    return { status: r.status, body: JSON.parse((await r.text()) || "{}") as Row, cookie: (r.headers.get("set-cookie") ?? "").split(";")[0]! };
  };
  const cookie = (await raw("/api/login", { method: "POST", body: JSON.stringify({ password: "pw" }) })).cookie;
  const call = (path: string, body?: unknown) => raw(path, { method: body === undefined ? "GET" : "POST", headers: { cookie }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  await algoPass({ env, kv, journal: new AgentJournal(kv, null), caller: { keyId: "system", name: "algos" }, fetch: n.f } as unknown as TradeCtx, () => {});
  const ask = (text: string, account = "paper", request_id = "r1") => call("/api/desk-agent", { messages: [{ role: "user", text }], account, request_id });
  /** The results Claude got for its round `i`. */
  const got = (i: number): Row[] => (asked[i]!.messages.at(-1).content as Row[]).map((b) => ({ error: b.is_error === true, body: JSON.parse(b.content) }));
  const routine = (path: string, body?: unknown) => raw(`/api/v1/asks/${path}`, { method: body === undefined ? "GET" : "POST", headers: { authorization: `Bearer ${KEY}` }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const proposals = async () => (await call("/api/propr/proposals")).body.items as Row[];
  return { n, kv, raw, call, ask, asked, got, routine, proposals };
}
const BUY = { symbol: "BTC", side: "long", type: "market", stop: 88_200, targets: [95_400], risk_pct: 0.2, leverage: 1 };

describe("the tools it has", () => {
  test("everything that reads, the listed acts, and nothing else that writes", () => {
    const names = deskTools().map((t) => t.name);
    for (const t of TOOLS) expect([t.name, names.includes(t.name)]).toEqual([t.name, (ACTS as readonly string[]).includes(t.name) || (t.readOnly && !t.name.startsWith("ask_"))]);
    for (const no of ["desk_mode_set", "guard_upkeep_verdict", "propr_paper_reset", "setup_arm", "journal_add_entry"]) expect(names).not.toContain(no);
  });
  test("the arguments that choose the account or send are not shown to it", () => {
    for (const d of deskDefs().filter((x) => (ACTS as readonly string[]).includes(x.name))) for (const k of ["account", "accounts", "dry_run", "request_id"]) expect(JSON.stringify(d.input_schema)).not.toContain(`"${k}"`);
  });
  test("its prompt has no price and no date", () => {
    expect(DESK_SYSTEM).not.toMatch(/\b20\d\d\b|\$\d|\b\d{3,}\b/);
  });
});

describe("on paper", () => {
  test("a strategy of several steps is carried out in order, and logged", async () => {
    const d = await desk([[["propr_place_order", BUY]], [["propr_trailing_stop", { symbol: "BTC", trail_percent: 3 }], ["propr_positions", {}]], "Bought and trailing."]);
    const r = await d.ask("buy some btc and trail it by 3%");
    expect([r.status, r.body.reply]).toEqual([200, "Bought and trailing."]);
    expect(r.body.steps.map((s: Row) => [s.kind, s.tool, s.status])).toEqual([["done", "propr_place_order", "placed"], ["done", "propr_trailing_stop", "started"]]);
    expect(r.body.steps.map((s: Row) => s.words)).toEqual([expect.stringMatching(/^Buy 0\.\d+ BTC at market, stop 88200, target 95400$/), "Trail the BTC position by 3%"]);
    expect(d.got(2)[1]!.body.positions[0]).toMatchObject({ symbol: "BTC", side: "long", stop: 88_200 });
    expect(d.n.writes).toEqual([]);
    expect((await readAudit(d.kv, 20)).some((a: any) => a.key_id === "desk-agent" && a.tool === "propr_place_order" && a.via === "web")).toBe(true);
  });
  test("an account or a dry run it names itself changes nothing: paper stays paper", async () => {
    const d = await desk([[["propr_place_order", { ...BUY, accounts: [DESK], account: DESK, dry_run: true }]], [["propr_positions", { account: DESK }]], "ok"]);
    const r = await d.ask("buy btc");
    expect(r.body.steps).toHaveLength(1);
    expect(d.got(2)[0]).toMatchObject({ error: true, body: { error: expect.stringContaining("tied to propr-paper") } });
    expect(d.n.writes).toEqual([]);
    expect(await d.proposals()).toEqual([]);
  });
  test("a size the account cuts is said", async () => {
    const d = await desk([[["propr_place_order", { ...BUY, max_quantity: 1 }]], "ok"]);
    expect((await d.ask("buy 1 btc")).body.steps[0].cut).toMatch(/^Asked for 1 BTC, and the account's limits allow 0\./);
  });
  test("the same act twice in one request, or the request sent again, is done once", async () => {
    const d = await desk([[["propr_place_order", BUY], ["propr_place_order", BUY]], "a", [["propr_place_order", BUY]], "b"]);
    expect((await d.ask("buy btc")).body.steps).toHaveLength(1);
    expect((await d.ask("buy btc")).body.steps).toHaveLength(0);
  });
  test("a look does nothing; a refusal comes back as the reason", async () => {
    const d = await desk([[["propr_place_order", { ...BUY, check_only: true }], ["propr_place_order", { ...BUY, stop: 95_000 }], ["desk_mode_set", { mode: "auto" }], ["propr_close", { symbol: "BTC", all_of_it: true }]], "no"]);
    expect((await d.ask("what would it cost")).body.steps).toEqual([]);
    expect(d.got(1).map((x) => x.error)).toEqual([false, true, true, true]);
  });
  test("Claude breaking off after a trade still tells what was done", async () => {
    const d = await desk([[["propr_place_order", BUY]], new Error("overloaded")]);
    const r = await d.ask("buy btc");
    expect(r.status).toBe(200);
    expect(r.body.steps).toHaveLength(1);
    expect(r.body.reply).toContain("stopped before the end");
  });
});

describe("on a real account", () => {
  test("nothing is sent or proposed until the owner presses; each step then goes the way their own press does", async () => {
    const d = await desk([[["propr_place_order", BUY], ["propr_place_algo", { symbol: "ETH", type: "twap", minutes: 60, reduce_only: true, percent: 50 }], ["propr_set_exits", { symbol: "ETH", stop: 2_970 }]], "Three steps."]);
    const r = await d.ask("buy btc, halve my eth over an hour and tighten its stop", DESK);
    expect(r.body.steps.map((s: Row) => s.kind)).toEqual(["planned", "planned", "planned"]);
    expect(r.body.steps[0].words).toMatch(/^Buy [\d.]+ BTC at market, stop 88200, target 95400$/);
    expect(r.body.steps[1].words).toBe("Close 50% of the ETH long, TWAP, over 60 min");
    expect(await d.proposals()).toEqual([]);
    for (const [i, s] of r.body.steps.entries()) expect((await d.call(s.request.path, { ...s.request.body, request_id: `p-${i}` })).body.status).toBe("proposed");
    expect(await d.proposals()).toHaveLength(3);
    expect(d.n.writes.filter((w) => /orders/.test(w.path))).toEqual([]);
  });
  test("a ladder, a waiting instruction and a cancel can be planned too", async () => {
    const d = await desk([[["propr_place_ladder", { symbol: "BTC", side: "long", range_low: 87_000, range_high: 88_000, orders: 3, skew: 3, stop: 85_500, targets: [95_000], risk_pct: 0.5, leverage: 1 }], ["propr_standing_add", { symbol: "ETH", text: "if BTC drops below 80000, close half my ETH long" }]], "ok"]);
    const r = await d.ask("ladder in, and protect me", DESK);
    expect(d.got(1).map((x) => x.body.error)).toEqual([undefined, undefined]);
    expect(r.body.steps[0].request.body.rungs.map((x: Row) => [x.price, x.weight])).toEqual([[88_000, 1], [87_500, 2], [87_000, 3]]);
    const s = r.body.steps[1];
    expect(s.request.body).toMatchObject({ text: "ladder in, and protect me", read_as: "if BTC drops below 80000, close half my ETH long" });
    expect((await d.call(s.request.path, { ...s.request.body, request_id: "w" })).body.status).toBe("waiting");
  });
  test("what the screen can't carry, and what the checks refuse, is no step", async () => {
    const d = await desk([[["propr_set_exits", { symbol: "ETH", stop: 2_970, percent: 50 }], ["propr_set_exits", { symbol: "ETH", stop: 2_900 }], ["propr_place_order", { ...BUY, targets: [] }], ["propr_close", { symbol: "SOL" }]], "no"]);
    expect((await d.ask("x", DESK)).body.steps).toEqual([]);
    expect(d.got(1).map((x) => x.body.error)).toEqual([expect.stringContaining("percent"), expect.stringContaining("only gets tighter"), expect.any(String), expect.stringContaining("no SOL position")]);
  });
  test("a plan can be dropped and made again", async () => {
    const d = await desk([[["propr_close", { symbol: "ETH" }]], [["plan_clear", {}], ["propr_set_exits", { symbol: "ETH", stop: 2_970 }]], "ok"]);
    expect((await d.ask("protect my eth", DESK)).body.steps.map((s: Row) => s.words)).toEqual([expect.stringMatching(/^Move the ETH long's stop to 2970/)]);
  });
  test("in dry it says the step is only written down", async () => {
    const d = await desk([[["propr_place_order", BUY]], "ok"], { mode: "dry" });
    expect((await d.ask("buy btc", DESK)).body.steps[0].asks).toBe(false);
  });
});

test("signed out, or without a request id: nothing runs", async () => {
  const d = await desk(["x"]);
  expect((await d.raw("/api/desk-agent", { method: "POST", body: JSON.stringify({ messages: [{ role: "user", text: "x" }], account: "paper", request_id: "r" }) })).status).toBe(401);
  expect((await d.call("/api/desk-agent", { messages: [{ role: "user", text: "x" }], account: "paper" })).status).toBe(400);
  expect(d.asked).toEqual([]);
});

describe("without an API key the routine does it", () => {
  test("with the same tools and the same limits, through its one tool", async () => {
    const d = await desk([], { routine: true });
    const q = await d.ask("tighten my eth stop", DESK);
    expect([q.status, q.body.ask.kind]).toEqual([202, "desk"]);
    const id = q.body.ask.id;
    const brief = (await d.routine(id)).body;
    expect(brief.input.tools.map((t: Row) => t.name)).toEqual(deskDefs().map((t) => t.name));
    const act = await d.routine(`${id}/tool`, { name: "desk", input: { tool: "propr_set_exits", args: { symbol: "ETH", stop: 2_970 } } });
    expect(act.body.status).toContain("not sent");
    expect((await d.routine(`${id}/tool`, { name: "desk", input: { tool: "desk_mode_set", args: { mode: "auto" } } })).body.error).toContain("no tool");
    expect((await d.routine(`${id}/answer`, { answer: { reply: "Planned." } })).body.status).toBe("done");
    expect((await d.call(`/api/asks/${id}`)).body.ask.result).toMatchObject({ reply: "Planned.", steps: [{ kind: "planned" }] });
    expect(d.n.writes).toEqual([]);
  });
});

describe("a plan that runs for weeks (docs/plans.md)", () => {
  const PLAN = {
    title: "Long BTC for a month", coin: "BTC", side: "long", timeframe: "1d", until: new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10), why: "The range broke.",
    ends: [{ text: "Loses the 20-day low", check: { kind: "price_vs_live", asset: "BTC", op: "<", ref: "20d_low", close: "1d" } }],
    steps: [{ title: "Start", do: { act: "open", risk_pct: 0.5, stop: { ref: "week_low" } }, waits: [{ text: "Over last week", check: { kind: "price_vs_live", asset: "BTC", op: ">", ref: "week_high", close: "1d" } }] }],
  };
  test("a plan for a trade that is open shows that trade's live stop on its page", async () => {
    const d = await desk([[["propr_place_order", BUY]], "Bought.", [["plan_write", { ...PLAN, steps: [{ title: "Half", do: { act: "reduce", percent: 50 }, waits: [{ text: "Up", check: { kind: "since_entry", op: ">=", pct: 5 } }] }] }]], "Running."]);
    await d.ask("buy btc");
    const r = await d.ask("take half off when it is 5% up", "paper", "r2");
    const seen = (await d.call(`/api/goals/${r.body.steps[0].plan}`)).body;
    expect([seen.goal.plan.entry > 0, seen.stop]).toEqual([true, 88_200]);
  });
  test("written on paper with the owner's own words, then changed on their word", async () => {
    let id = "";
    const change: [string, Row] = ["plan_revise", { id: "", reason: "asked", ops: [{ op: "update_plan", state: "paused" }] }];
    const d = await desk([[["plan_write", { ...PLAN, said: "words Claude made up" }]], "Running.", [change], "Paused."]);
    const r = await d.ask("be long btc this month, my line is 88,000");
    expect(r.body.steps).toEqual([{ kind: "done", tool: "plan_write", words: expect.stringMatching(/^Started a plan: BTC long, 1 step, until /), status: "running", plan: expect.any(String), card: { title: PLAN.title, coin: "BTC", side: "long", until: PLAN.until, steps: [{ title: "Start", does: expect.stringContaining("no take profit"), waits: [expect.stringContaining("BTC closes")] }], ends: [expect.stringContaining("20-day low")] } }]);
    // This made-up market is flat, so last week's low is nearer than the desk's shortest stop: said now, not weeks later.
    expect(d.got(1)[0]!.body.if_it_ran_now).toMatch(/^"Start" (would|could)/);
    id = change[1].id = r.body.steps[0].plan;
    const seen = (await d.call(`/api/goals/${id}`)).body;
    const g = seen.goal;
    expect(seen.stop).toBeNull();
    // Its log says what the plan was, without the ids Claude works with.
    expect(g.revisions[0].changes).toEqual([expect.stringMatching(/^Start: Buy BTC/), expect.stringMatching(/^Ends if BTC closes/)]);
    expect([g.goal.statement, g.plan.state, g.plan.account]).toEqual(["be long btc this month, my line is 88,000", "running", "propr-paper"]);
    expect(g.plain.does.n2).toContain("no take profit");
    expect((await d.ask("pause that plan", "paper", "r2")).body.steps[0].words).toMatch(/^Changed the plan: /);
    expect((await d.call(`/api/goals/${id}`)).body.goal.plan.state).toBe("paused");
    expect(d.n.writes).toEqual([]);
  });
  test("on a real account it is refused, and nothing is planned", async () => {
    const d = await desk([[["plan_write", PLAN]], "Only on paper."]);
    expect((await d.ask("be long btc this month", DESK)).body.steps).toEqual([]);
    expect(d.got(1)[0]).toMatchObject({ error: true, body: { error: expect.stringContaining("paper account only") } });
    expect((await d.call("/api/goals")).body.goals.filter((g: Row) => g.plan)).toEqual([]);
  });
  test("a coin the watch doesn't follow is refused, as no step would ever come", async () => {
    const d = await desk([[["plan_write", { ...PLAN, coin: "NOPE" }]], "No."]);
    expect((await d.ask("be long nope")).body.steps).toEqual([]);
    expect(d.got(1)[0]!.body.error).toContain("doesn't follow NOPE");
  });
});
