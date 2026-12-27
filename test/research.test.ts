// Research desk (docs/research-spec.md): theses and the plan's thesis line, the weekly numbers, note and review
// generation against a stubbed Claude call, and the research endpoints' 503 / 409 / 429 rules. No network.
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import Anthropic from "@anthropic-ai/sdk";
import type { BetaMessage, BetaMessageStreamParams } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { createApp, type AppDeps } from "../src/journal/app.ts";
import { Journal, MemoryKv, normalize } from "../src/journal/store.ts";
import { computeRows, type Trade } from "../src/journal/engine.ts";
import { LIMITS_DEFAULT } from "../src/journal/limits.ts";
import { emptyCooldown } from "../src/journal/cooldown.ts";
import { normalizeTheses, thesisFit, type Thesis } from "../src/journal/thesis.ts";
import type { Plan } from "../src/journal/plan.ts";
import type { HlCtx } from "../src/types.ts";
import { MAX_CONTINUATIONS, ResearchError, runToEnd, type MessagesStream } from "../src/research/claude.ts";
import { extractSources, writeNote, NOTE_SYSTEM } from "../src/research/note.ts";
import { lossClusters, mondayOf, reviewNumbers, reviewWeek, weekTrades } from "../src/research/numbers.ts";
import { REVIEW_SYSTEM } from "../src/research/review.ts";
import { generate } from "../src/research/run.ts";
import { NOTES_KEPT, RESEARCH_KEYS, ResearchStore } from "../src/research/store.ts";
import type { DeskContext } from "../src/research/context.ts";

const NOW = Date.UTC(2026, 10, 18, 12, 0); // Wednesday 2026-11-18
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const iso = (ms: number) => new Date(ms).toISOString();

beforeEach(() => setSystemTime(new Date(NOW)));
afterEach(() => setSystemTime());

function trade(over: Partial<Trade>): Trade {
  return {
    id: Math.random().toString(36).slice(2, 10),
    account: "propr",
    pair: "ETH",
    side: "long",
    order: null,
    entry: 1850,
    stop: 1810,
    target: 1940,
    risk_pct: 0.5,
    leverage: null,
    status: "open",
    exit: null,
    result_pct: null,
    opened: iso(NOW - 2 * HOUR),
    closed: null,
    source: "manual",
    propr_key: null,
    line: "",
    note: "",
    gate: null,
    ...over,
  };
}

// ---------- a stubbed Claude ----------

type Stub = { calls: BetaMessageStreamParams[]; call: MessagesStream };
function msg(content: unknown[], stop_reason = "end_turn", extra: Partial<BetaMessage> = {}): BetaMessage {
  return {
    id: "msg_x",
    type: "message",
    role: "assistant",
    model: "claude-opus-5-5",
    content,
    stop_reason,
    stop_sequence: null,
    stop_details: null,
    usage: { input_tokens: 1000, output_tokens: 200, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, server_tool_use: null },
    ...extra,
  } as unknown as BetaMessage;
}
function stub(...replies: Array<BetaMessage | Error>): Stub {
  const calls: BetaMessageStreamParams[] = [];
  return {
    calls,
    call: async (p) => {
      calls.push(structuredClone(p));
      const r = replies.shift();
      if (!r) throw new Error("no more stub replies");
      if (r instanceof Error) throw r;
      return r;
    },
  };
}
const search = (id: string, results: Array<{ url: string; title: string }> | { type: string; error_code: string }) => [
  { type: "server_tool_use", id, name: "web_search", input: { query: "q" } },
  { type: "web_search_tool_result", tool_use_id: id, content: Array.isArray(results) ? results.map((r) => ({ type: "web_search_result", encrypted_content: "x", page_age: null, ...r })) : results },
];
const text = (t: string) => ({ type: "text", text: t, citations: null });

const NOTE_JSON = {
  summary: "A quiet week so far.",
  coins: [
    { coin: "ETH", read: "ETH holds its range.", thesis_fit: "agrees", catalysts: ["Upgrade vote on 2026-11-20"], risks: [], source_urls: ["https://news.example/eth/", "https://made-up.example/x"] },
    { coin: "BTC", read: "No news found. Funding is flat.", thesis_fit: "agrees", catalysts: [], risks: [], source_urls: [] },
    { coin: "SOL", read: "SOL drifts.", thesis_fit: "no_thesis", catalysts: [], risks: ["Unlock"], source_urls: ["https://sol.example/a"] },
  ],
  watch: ["ETH 1800"],
};

const CTX: DeskContext = {
  now: iso(NOW),
  universe: ["BTC", "ETH", "SOL"],
  regime: null,
  regime_note: "offline",
  market: [],
  market_note: null,
  scan: null,
  open_trades: [],
  theses: [{ coin: "ETH", bias: "long", text: "Range low holds", invalidation: 1700, review_by: null, updated: iso(NOW), stale: false }],
};

// ---------- theses ----------

describe("theses", () => {
  const theses: Thesis[] = [
    { coin: "ETH", bias: "long", text: "", invalidation: 1700, review_by: "2026-12-01", updated: iso(NOW) },
    { coin: "SOL", bias: "neutral", text: "", invalidation: null, review_by: null, updated: iso(NOW) },
    { coin: "BTC", bias: "short", text: "", invalidation: null, review_by: "2026-11-17", updated: iso(NOW) },
  ];
  test("fit: with, against, neutral, none, stale", () => {
    expect(thesisFit(theses, "ETH", "long", NOW).fit).toBe("with");
    expect(thesisFit(theses, "ETH", "short", NOW)).toMatchObject({ fit: "against" });
    expect(thesisFit(theses, "ETH", "short", NOW).note).toContain("1700");
    expect(thesisFit(theses, "SOL", "long", NOW).fit).toBe("neutral");
    expect(thesisFit(theses, "HYPE", "long", NOW).fit).toBe("none");
    expect(thesisFit(theses, "BTC", "short", NOW).fit).toBe("stale");
    // Review-by today is not yet stale.
    expect(thesisFit([{ ...theses[2]!, review_by: "2026-11-18" }], "BTC", "short", NOW).fit).toBe("with");
  });
  test("old journals get an empty list; bad rows are dropped", () => {
    expect(normalize({ trades: [] } as never).theses).toEqual([]);
    expect(normalizeTheses([{ coin: "eth", bias: "long", text: 3, invalidation: -1, review_by: "soon" }, { coin: "", bias: "long" }, { coin: "BTC", bias: "up" }])).toEqual([
      { coin: "ETH", bias: "long", text: "", invalidation: null, review_by: null, updated: new Date(0).toISOString() },
    ]);
  });

  const make = (env: Record<string, string | undefined> = {}, extra: Partial<AppDeps> = {}) => {
    const kv = new MemoryKv();
    const journal = new Journal(kv);
    const regime = async (_e: unknown, now: number) => ({ at: now, m: null, error: "offline" });
    return { kv, journal, app: createApp({ env, journal, readRegimeFn: regime, waitMs: 2000, ...extra }) };
  };
  const req = (path: string, method = "GET", body?: unknown) => new Request("https://j.example" + path, { method, body: body === undefined ? undefined : JSON.stringify(body) });

  test("PUT and DELETE /api/theses/:coin, and theses in /api/state", async () => {
    const { app } = make();
    let r = await app(req("/api/theses/eth", "PUT", { bias: "long", text: "Range low holds", invalidation: "1.700", review_by: "2026-12-01" }));
    expect(r.status).toBe(200);
    let s = (await r.json()).state;
    expect(s.theses).toEqual([{ coin: "ETH", bias: "long", text: "Range low holds", invalidation: 1700, review_by: "2026-12-01", updated: iso(NOW) }]);
    // Replaces, one per coin.
    s = (await (await app(req("/api/theses/ETH", "PUT", { bias: "neutral", text: "Waiting" }))).json()).state;
    expect(s.theses).toHaveLength(1);
    expect(s.theses[0]).toMatchObject({ bias: "neutral", invalidation: null, review_by: null });
    expect((await app(req("/api/theses/ETH", "PUT", { bias: "up" }))).status).toBe(400);
    expect((await app(req("/api/theses/ETH", "PUT", { bias: "long", review_by: "next week" }))).status).toBe(400);
    s = (await (await app(req("/api/theses/ETH", "DELETE"))).json()).state;
    expect(s.theses).toEqual([]);
    expect((await app(req("/api/theses/ETH", "DELETE"))).status).toBe(404);
    expect((await (await app(req("/api/state"))).json()).theses).toEqual([]);
  });

  test("the plan check carries the thesis line as advice: never a block, never changes ok", async () => {
    const { app } = make();
    const plan = { account: "propr", pair: "ETH", side: "short", ladder: [{ price: 1850, size: 1 }], stop: 1890, target: 1760 };
    const check = async (body: unknown) => (await (await app(req("/api/plans/check", "POST", body))).json()).checks;
    const before = await check(plan);
    expect(before.thesis).toEqual({ fit: "none", note: "No thesis written for ETH." });
    await app(req("/api/theses/ETH", "PUT", { bias: "long", text: "Range low holds" }));
    const after = await check(plan);
    expect(after.thesis.fit).toBe("against");
    expect(after.ok).toBe(before.ok);
    expect(after.blocks).toEqual(before.blocks);
    expect(after.blocks.join(" ")).not.toContain("thesis");
    expect((await check({ ...plan, side: "long", stop: 1810, target: 1940 })).thesis.fit).toBe("with");
    await app(req("/api/theses/ETH", "PUT", { bias: "long", review_by: "2026-11-01" }));
    expect((await check(plan)).thesis.fit).toBe("stale");
  });
});

// ---------- numbers ----------

describe("review numbers", () => {
  const W = "2026-11-16"; // Monday
  const at = (d: number, h = 10) => iso(Date.parse(W + "T00:00:00Z") + d * DAY + h * HOUR);
  const T = (o: Partial<Trade>) => trade({ status: "closed", ...o });
  const trades: Trade[] = [
    // Mon: ETH long, +2.25R (exit at target).
    T({ id: "a", pair: "ETH", opened: at(0, 9), closed: at(0, 15), exit: 1940, gate: { verdict: "go", reasons: [], override: false, by: "app", checked_at: at(0), regime: "Market range: with the regime, Propr leverage up to 5x." } }),
    // Tue: BTC short, stopped: −1R, against the BTC thesis (long).
    T({ id: "b", pair: "BTC", side: "short", entry: 90000, stop: 91000, target: 88000, opened: at(1, 9), closed: at(1, 12), exit: 91000, gate: { verdict: "go", reasons: [], override: false, by: "app", checked_at: at(1), regime: "Market range: against the regime, risk ×0.75, Propr leverage up to 3x." } }),
    // Tue: BTC short again 2 h after the loss, −1R, logged as an override.
    T({ id: "c", pair: "BTC", side: "short", entry: 90500, stop: 91500, target: 88500, opened: at(1, 14), closed: at(1, 16), exit: 91500, gate: { verdict: "block", reasons: ["x"], override: true, by: "app", checked_at: at(1), regime: null } }),
    // Last week: not counted.
    T({ id: "old", pair: "ETH", opened: at(-3), closed: at(-2), exit: 1940 }),
    // Still open: not a closed trade.
    trade({ id: "open", pair: "SOL", opened: at(2) }),
  ];
  const j = normalize({ trades });
  const rows = computeRows(j, LIMITS_DEFAULT);
  const plans = [
    { id: "p1", created: at(0, 8), status: "placed" },
    { id: "p2", created: at(1, 13), status: "refused" },
    { id: "p3", created: at(2), status: "draft" },
    { id: "p0", created: at(-1), status: "placed" },
  ] as unknown as Plan[];
  const theses: Thesis[] = [{ coin: "BTC", bias: "long", text: "", invalidation: null, review_by: null, updated: at(0) }];

  test("week boundaries", () => {
    expect(mondayOf(NOW)).toBe(W);
    expect(mondayOf(Date.parse(W + "T00:00:00Z"))).toBe(W);
    // Monday morning reviews the week just ended; mid-week, the week so far.
    expect(reviewWeek(Date.parse("2026-11-23T07:43:00Z"))).toBe(W);
    expect(reviewWeek(NOW)).toBe(W);
  });

  test("trades, wins, R, buckets, against thesis, plans, stop-outs, overrides", () => {
    const n = reviewNumbers(rows, plans, { ...emptyCooldown(), stops: [{ tradeId: "zzz", pair: "SOL", account: "propr", closed: at(2), until: at(2, 14) }] }, theses, W);
    expect(n).toEqual({
      week_start: W,
      trades: 3,
      wins: 1,
      win_rate: 0.33,
      total_r: 0.25,
      avg_r: 0.08,
      by_coin: [
        { key: "BTC", trades: 2, total_r: -2 },
        { key: "ETH", trades: 1, total_r: 2.25 },
      ],
      by_weekday: [
        { key: "Mon", trades: 1, total_r: 2.25 },
        { key: "Tue", trades: 2, total_r: -2 },
      ],
      by_research: [{ key: "none", trades: 3, total_r: 0.25 }],
      against_thesis: { trades: 2, total_r: -2 },
      plans: { saved: 3, placed: 1, refused: 1 },
      stop_outs: 3,
      overrides: 1,
    });
  });

  test("by_research groups closed trades by their plan's research stance", () => {
    const res = (stance: string) => ({ research: { stance }, research_status: "done" });
    const ps = [
      { id: "ps", created: at(0), status: "placed", ...res("supports") },
      { id: "pc", created: at(0), status: "placed", ...res("challenges") },
      // Research still running: counts as none.
      { id: "pr", created: at(0), status: "placed", research: null, research_status: "running" },
    ] as unknown as Plan[];
    const rs = computeRows(
      normalize({
        trades: [
          T({ id: "s1", plan_id: "ps", opened: at(0, 9), closed: at(0, 15), exit: 1940 }),
          T({ id: "c1", plan_id: "pc", opened: at(1, 9), closed: at(1, 12), exit: 1810 }),
          T({ id: "c2", plan_id: "pc", opened: at(1, 13), closed: at(1, 15), exit: 1810 }),
          T({ id: "r1", plan_id: "pr", opened: at(2, 9), closed: at(2, 12), exit: 1810 }),
          T({ id: "n1", opened: at(2, 13), closed: at(2, 15), exit: 1940 }),
        ],
      }),
      LIMITS_DEFAULT,
    );
    expect(reviewNumbers(rs, ps, emptyCooldown(), [], W).by_research).toEqual([
      { key: "supports", trades: 1, total_r: 2.25 },
      { key: "challenges", trades: 2, total_r: -2 },
      { key: "none", trades: 2, total_r: 1.25 },
    ]);
  });

  test("an empty week has nulls, not zeros, where nothing can be said", () => {
    const n = reviewNumbers([], [], emptyCooldown(), [], W);
    expect(n).toMatchObject({ trades: 0, wins: 0, win_rate: null, total_r: null, avg_r: null, by_coin: [], by_weekday: [], by_research: [] });
  });

  test("loss clusters", () => {
    expect(lossClusters(weekTrades(rows, W))).toEqual({ longest_streak: 2, within_24h_of_a_loss: 1 });
  });
});

// ---------- the Claude call ----------

describe("claude call", () => {
  test("pause_turn appends the assistant content and continues; usage is summed", async () => {
    const first = msg([...search("s1", [{ url: "https://a.example/1", title: "A" }])], "pause_turn", { usage: { input_tokens: 100, output_tokens: 10, server_tool_use: { web_search_requests: 1, web_fetch_requests: 0 } } as never });
    const second = msg([text("{}")], "end_turn", { usage: { input_tokens: 200, output_tokens: 20, cache_read_input_tokens: 50, server_tool_use: { web_search_requests: 2, web_fetch_requests: 0 } } as never });
    const s = stub(first, second);
    const r = await runToEnd(s.call, { model: "m", max_tokens: 10, messages: [{ role: "user", content: "hi" }] });
    expect(s.calls).toHaveLength(2);
    expect(s.calls[1]!.messages).toHaveLength(2);
    expect(s.calls[1]!.messages[1]).toMatchObject({ role: "assistant", content: first.content });
    expect(r.usage).toEqual({ input_tokens: 350, output_tokens: 30, web_searches: 3 });
    expect(r.blocks).toHaveLength(3);
  });
  test("stops after the continuation cap", async () => {
    const s = stub(...Array.from({ length: MAX_CONTINUATIONS + 1 }, () => msg([], "pause_turn")));
    await expect(runToEnd(s.call, { model: "m", max_tokens: 10, messages: [{ role: "user", content: "hi" }] })).rejects.toThrow("continuations");
    expect(s.calls).toHaveLength(MAX_CONTINUATIONS + 1);
  });
  test("refusal and max_tokens are errors; refusal names the category", async () => {
    const refusal = stub(msg([], "refusal", { stop_details: { type: "refusal", category: "cyber", explanation: null } as never }));
    const e = await runToEnd(refusal.call, { model: "m", max_tokens: 10, messages: [{ role: "user", content: "x" }] }).catch((x) => x);
    expect(e).toBeInstanceOf(ResearchError);
    expect(e.code).toBe("refusal");
    expect(e.message).toContain("cyber");
    await expect(runToEnd(stub(msg([text("{")], "max_tokens")).call, { model: "m", max_tokens: 10, messages: [{ role: "user", content: "x" }] })).rejects.toMatchObject({ code: "max_tokens" });
  });
  test("SDK errors are caught by type", async () => {
    const rl = new Anthropic.RateLimitError(429, { type: "error", error: { type: "rate_limit_error", message: "slow" } }, "slow", new Headers());
    await expect(runToEnd(stub(rl).call, { model: "m", max_tokens: 10, messages: [{ role: "user", content: "x" }] })).rejects.toMatchObject({ code: "api", message: expect.stringContaining("rate limited") });
  });
});

// ---------- the note ----------

describe("desk note", () => {
  const reply = () =>
    msg([
      text("Looking for news."),
      ...search("s1", [
        { url: "https://news.example/eth", title: "ETH news" },
        { url: "https://sol.example/a", title: "SOL unlock" },
      ]),
      ...search("s2", { type: "web_search_tool_result_error", error_code: "too_many_requests" }),
      ...search("s3", [
        { url: "https://NEWS.example/eth/#top", title: "ETH news (dup)" },
        { url: "https://other.example/b", title: "Uncited" },
      ]),
      text(JSON.stringify(NOTE_JSON)),
    ]);

  test("sources come from search results only, deduped, and the note cites them by index", () => {
    const blocks = reply().content;
    expect(extractSources(blocks).map((s) => s.url)).toEqual(["https://news.example/eth", "https://sol.example/a", "https://other.example/b"]);
  });

  test("one streamed call: web search + JSON schema, cached system prompt, effort medium, fallbacks, no thinking", async () => {
    const s = stub(reply());
    const note = await writeNote(CTX, { call: s.call, model: "claude-opus-5-5", now: NOW });
    expect(s.calls).toHaveLength(1);
    const p = s.calls[0]!;
    expect(p.model).toBe("claude-opus-5-5");
    expect(p.max_tokens).toBe(64000);
    expect(p.betas).toEqual(["server-side-fallback-2026-07-01"]);
    expect(p.fallbacks).toBe("default");
    expect(p.tools).toEqual([{ type: "web_search_20260209", name: "web_search", max_uses: 8 }]);
    expect(p.output_config?.effort).toBe("medium");
    expect(p.output_config?.format?.type).toBe("json_schema");
    expect("thinking" in p).toBe(false);
    expect("temperature" in p).toBe(false);
    expect(p.tool_choice).toBeUndefined();
    expect((p.system as Array<{ cache_control?: unknown; text: string }>)[0]!.cache_control).toEqual({ type: "ephemeral" });
    expect((p.system as Array<{ text: string }>)[0]!.text).not.toContain(CTX.now);
    expect(JSON.parse(p.messages[0]!.content as string)).toEqual(CTX);

    expect(note.sources).toEqual([
      { title: "ETH news", url: "https://news.example/eth" },
      { title: "SOL unlock", url: "https://sol.example/a" },
    ]);
    expect(note.coins.map((c) => [c.coin, c.thesis_fit, c.sources])).toEqual([
      ["BTC", "no_thesis", []], // no BTC thesis: the code says so, whatever the model wrote
      ["ETH", "agrees", [0]], // the invented URL is dropped
      ["SOL", "no_thesis", [1]],
    ]);
    expect(note).toMatchObject({ created: iso(NOW), model: "claude-opus-5-5", summary: "A quiet week so far.", watch: ["ETH 1800"], usage: { input_tokens: 1000, output_tokens: 200, web_searches: 3 } });
  });

  test("falls back to research-as-text then a convert call when the API rejects the combination", async () => {
    const bad = new Anthropic.BadRequestError(400, { type: "error", error: { type: "invalid_request_error", message: "no" } }, "no", new Headers());
    const research = msg([...search("s1", [{ url: "https://news.example/eth", title: "ETH news" }]), text("ETH: holds. https://news.example/eth")]);
    const convert = msg([text(JSON.stringify(NOTE_JSON))]);
    const s = stub(bad, research, convert);
    const note = await writeNote(CTX, { call: s.call, model: "m", now: NOW });
    expect(s.calls).toHaveLength(3);
    expect(s.calls[1]!.output_config?.format).toBeUndefined();
    expect(s.calls[1]!.tools).toHaveLength(1);
    expect(s.calls[2]!.tools).toBeUndefined();
    expect(s.calls[2]!.output_config?.format?.type).toBe("json_schema");
    expect(note.sources).toEqual([{ title: "ETH news", url: "https://news.example/eth" }]);
    expect(note.usage.input_tokens).toBe(2000);
  });

  test("a refusal is an error and nothing is saved", async () => {
    const journal = new Journal(new MemoryKv());
    const s = stub(msg([], "refusal", { stop_details: { type: "refusal", category: null, explanation: null } as never }));
    await expect(generate("note", { env: { AI_BACKEND: "api", ANTHROPIC_API_KEY: "k" }, journal, messagesStream: s.call, hlContextsFn: async () => [], readRegimeFn: async (_e, now) => ({ at: now, m: null, error: "off" }) }, NOW)).rejects.toThrow(ResearchError);
    expect(await new ResearchStore(journal.kv).latestNote()).toBeNull();
    // The lock is released.
    expect(await new ResearchStore(journal.kv).running("note", NOW)).toBe(false);
  });

  test("generate gathers the desk, writes to KV, keeps the last 14", async () => {
    const kv = new MemoryKv();
    const journal = new Journal(kv);
    await journal.update((d) => {
      d.theses = [{ coin: "ETH", bias: "long", text: "Range", invalidation: 1700, review_by: "2026-11-01", updated: iso(NOW) }];
      d.trades.push(trade({ pair: "HYPE" }));
    });
    const hl: HlCtx[] = [{ coin: "ETH", mark: 1900, oracle: 1900, funding: 0.0000125, oi: 1000, dayNtlVlm: 5e6, prevDayPx: 1800, maxLeverage: 25 }];
    const calls: BetaMessageStreamParams[] = [];
    const call: MessagesStream = async (p) => {
      calls.push(p);
      return msg([...search("s1", [{ url: "https://news.example/eth", title: "ETH" }]), text(JSON.stringify(NOTE_JSON))]);
    };
    const deps = { env: { AI_BACKEND: "api", ANTHROPIC_API_KEY: "k" }, journal, messagesStream: call, hlContextsFn: async () => hl, readRegimeFn: async (_e: unknown, now: number) => ({ at: now, m: null, error: "off" }) };
    for (let i = 0; i < NOTES_KEPT + 2; i++) await generate("note", deps, NOW + i);
    const ctx = JSON.parse(calls[0]!.messages[0]!.content as string) as DeskContext;
    expect(ctx.universe).toContain("HYPE");
    expect(ctx.theses[0]).toMatchObject({ coin: "ETH", stale: true });
    expect(ctx.market).toEqual([{ coin: "ETH", mark: 1900, move_24h_pct: 5.56, funding_apr_pct: 10.95, oi_usd: 1_900_000, volume_24h_usd: 5_000_000 }]);
    expect(ctx.market_note).toContain("BTC");
    expect(ctx.open_trades).toHaveLength(1);
    const store = new ResearchStore(kv);
    const notes = await store.notes();
    expect(notes).toHaveLength(NOTES_KEPT);
    expect((await store.latestNote())!.id).toBe(notes[0]!.id);
    expect(await kv.get(RESEARCH_KEYS.lock("note"))).toBeNull();
  });
});

// ---------- the review ----------

describe("weekly review", () => {
  test("no tools, effort high, numbers from code, findings from Claude", async () => {
    const kv = new MemoryKv();
    const journal = new Journal(kv);
    await journal.update((d) => void d.trades.push(trade({ status: "closed", opened: iso(NOW - 26 * HOUR), closed: iso(NOW - 25 * HOUR), exit: 1940, note: "patient entry" })));
    const s = stub(msg([text(JSON.stringify({ findings: [{ title: "Planned entries paid", detail: "One trade, at target.", evidence: ["ETH long +2.25R"] }], keep_doing: ["Write the plan first"], change: [] }))]));
    const review = await generate("review", { env: { AI_BACKEND: "api", ANTHROPIC_API_KEY: "k", RESEARCH_MODEL: "claude-test" }, journal, messagesStream: s.call }, NOW);
    const p = s.calls[0]!;
    expect(p.tools).toBeUndefined();
    expect(p.model).toBe("claude-test");
    expect(p.output_config?.effort).toBe("high");
    expect(p.output_config?.format?.type).toBe("json_schema");
    expect((p.system as Array<{ text: string }>)[0]!.text).toBe(REVIEW_SYSTEM);
    const input = JSON.parse(p.messages[0]!.content as string);
    expect(input.numbers).toMatchObject({ week_start: "2026-11-16", trades: 1, wins: 1, total_r: 2.25 });
    expect(input.trades[0]).toMatchObject({ coin: "ETH", r: 2.25, note: "patient entry" });
    expect(review).toMatchObject({ model: "claude-test", numbers: input.numbers, findings: [{ title: "Planned entries paid", evidence: ["ETH long +2.25R"] }], keep_doing: ["Write the plan first"], change: [], usage: { input_tokens: 1000, output_tokens: 200 } });
    expect((await new ResearchStore(kv).reviews())).toHaveLength(1);
  });
  test("prompts stay calm and grounded", () => {
    expect(NOTE_SYSTEM).toContain("No news found.");
    expect(NOTE_SYSTEM).toContain("No financial advice");
    expect(REVIEW_SYSTEM).toContain("Reason only from the numbers and trades given");
    expect(REVIEW_SYSTEM).toContain("trades the research challenged did worse");
  });
});

// ---------- endpoints ----------

describe("research endpoints", () => {
  const req = (path: string, method = "GET") => new Request("https://j.example" + path, { method });
  const make = (env: Record<string, string | undefined>, call?: MessagesStream) => {
    const kv = new MemoryKv();
    const journal = new Journal(kv);
    const regime = async (_e: unknown, now: number) => ({ at: now, m: null, error: "offline" });
    const app = createApp({ env, journal, readRegimeFn: regime, waitMs: 2000, research: { messagesStream: call, hlContextsFn: async () => [] } });
    return { kv, journal, app };
  };
  const okNote = () => msg([...search("s1", [{ url: "https://news.example/eth", title: "ETH" }]), text(JSON.stringify(NOTE_JSON))]);

  test("off without a key: 503 on writes, enabled:false on reads and in state", async () => {
    const { app } = make({});
    expect(await (await app(req("/api/research"))).json()).toEqual({ enabled: false, note: null, review: null, running: { note: false, review: false }, asks: { note: null, review: null } });
    const r = await app(req("/api/research/review", "POST"));
    expect(r.status).toBe(503);
    expect((await r.json()).enabled).toBe(false);
    expect((await (await app(req("/api/state"))).json()).research).toEqual({ enabled: false, note: null, review: null });
  });

  const okReview = () => msg([text(JSON.stringify({ findings: [], keep_doing: [], change: [] }))]);

  test("the on-demand note is gone: POST /api/research/note is a 404 and writes nothing", async () => {
    let n = 0;
    const { app, kv } = make({ AI_BACKEND: "api", ANTHROPIC_API_KEY: "k" }, async () => (n++, okNote()));
    expect((await app(req("/api/research/note", "POST"))).status).toBe(404);
    expect(n).toBe(0);
    expect(await kv.get(RESEARCH_KEYS.note)).toBeNull();
    // The scheduled path still writes it, and GET and state show it.
    const deps = { env: { AI_BACKEND: "api", ANTHROPIC_API_KEY: "k" }, journal: new Journal(kv), messagesStream: async () => okNote(), hlContextsFn: async () => [], readRegimeFn: async (_e: unknown, now: number) => ({ at: now, m: null, error: "off" }) };
    const note = await generate("note", deps, NOW);
    expect((await (await app(req("/api/research"))).json()).note.id).toBe(note.id);
    expect((await (await app(req("/api/state"))).json()).research.note).toEqual({ id: note.id, created: note.created });
  });

  test("writes a review, then 429 inside 30 minutes; state and GET show it", async () => {
    let n = 0;
    const { app } = make({ AI_BACKEND: "api", ANTHROPIC_API_KEY: "k" }, async () => (n++, okReview()));
    const r = await app(req("/api/research/review", "POST"));
    expect(r.status).toBe(200);
    const { review } = await r.json();
    const g = await (await app(req("/api/research"))).json();
    expect(g).toMatchObject({ enabled: true, note: null, review: { id: review.id }, running: { note: false, review: false } });
    expect((await (await app(req("/api/state"))).json()).research).toEqual({ enabled: true, note: null, review: { id: review.id, created: review.created } });
    const again = await app(req("/api/research/review", "POST"));
    expect(again.status).toBe(429);
    const body = await again.json();
    expect(body.retry_at).toBe(iso(NOW + 30 * 60_000));
    expect(body.error).toContain("12:30 UTC");
    expect(n).toBe(1);
    setSystemTime(new Date(NOW + 31 * 60_000));
    expect((await app(req("/api/research/review", "POST"))).status).toBe(200);
  });

  test("409 while one is running (stale after 6 minutes)", async () => {
    const { app, kv } = make({ AI_BACKEND: "api", ANTHROPIC_API_KEY: "k" }, async () => okReview());
    await kv.set(RESEARCH_KEYS.lock("review"), { startedAt: iso(NOW - 60_000) });
    expect((await app(req("/api/research/review", "POST"))).status).toBe(409);
    expect((await (await app(req("/api/research"))).json()).running).toEqual({ note: false, review: true });
    await kv.set(RESEARCH_KEYS.lock("review"), { startedAt: iso(NOW - 7 * 60_000) });
    expect((await app(req("/api/research/review", "POST"))).status).toBe(200);
  });

  test("a concurrent second request gets 409", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { app } = make({ AI_BACKEND: "api", ANTHROPIC_API_KEY: "k" }, async () => {
      await gate;
      return okReview();
    });
    const first = app(req("/api/research/review", "POST"));
    await new Promise((r) => setTimeout(r, 20));
    expect((await app(req("/api/research/review", "POST"))).status).toBe(409);
    release();
    expect((await first).status).toBe(200);
  });

  test("a refusal is a 502 with the reason", async () => {
    const { app } = make({ AI_BACKEND: "api", ANTHROPIC_API_KEY: "k" }, async () => msg([], "refusal", { stop_details: { type: "refusal", category: "bio", explanation: null } as never }));
    const r = await app(req("/api/research/review", "POST"));
    expect(r.status).toBe(502);
    expect((await r.json()).error).toContain("bio");
  });
});

// ---------- plan research ----------

describe("plan research", () => {
  const PLAN_JSON = {
    summary: "ETH sits at the range low the plan buys.",
    since_thesis: "The upgrade vote was scheduled since the thesis was written.",
    against: ["A daily close under 1800", "Funding turning sharply positive", "Vote delayed", "Range high rejects", "A fifth one"],
    positioning: "Funding is mildly positive; open interest is flat.",
    stance: "supports",
    source_urls: ["https://news.example/eth/", "https://made-up.example/x", "https://NEWS.example/eth"],
  };
  const okPlan = (json: unknown = PLAN_JSON) =>
    msg([
      ...search("s1", [
        { url: "https://news.example/eth", title: "ETH news" },
        { url: "https://other.example/b", title: "Uncited" },
      ]),
      text(JSON.stringify(json)),
    ]);
  const hl: HlCtx[] = [{ coin: "ETH", mark: 1900, oracle: 1900, funding: 0.0000125, oi: 1000, dayNtlVlm: 5e6, prevDayPx: 1800, maxLeverage: 25 }];
  const req = (path: string, method = "GET", body?: unknown) => new Request("https://j.example" + path, { method, body: body === undefined ? undefined : JSON.stringify(body) });
  const make = (env: Record<string, string | undefined>, call?: MessagesStream) => {
    const kv = new MemoryKv();
    const journal = new Journal(kv);
    const regime = async (_e: unknown, now: number) => ({ at: now, m: null, error: "offline" });
    const app = createApp({ env, journal, readRegimeFn: regime, waitMs: 2000, research: { messagesStream: call, hlContextsFn: async () => hl } });
    return { kv, journal, app };
  };
  const PLAN = { account: "propr", pair: "ETH", side: "long", ladder: [{ price: 1850, size: 1 }], stop: 1810, target: 1940, note: "Range low, funding calm" };
  const savePlan = async (app: (r: Request) => Promise<Response>, body: unknown = PLAN) => (await (await app(req("/api/plans", "POST", body))).json()).plan as Plan;
  const research = (app: (r: Request) => Promise<Response>, id: string) => app(req(`/api/plans/${id}/research`, "POST"));
  const bad = () => new Anthropic.InternalServerError(500, { type: "error", error: { type: "api_error", message: "down" } }, "down", new Headers());

  test("old plans read as never researched; a new plan starts at none", async () => {
    const d = normalize({ plans: [{ id: "x", created: iso(NOW), status: "draft" }] } as never);
    expect(d.plans[0]).toMatchObject({ research: null, research_status: "none", research_error: null, research_attempts: 0 });
    const { app } = make({ AI_BACKEND: "api", ANTHROPIC_API_KEY: "k" });
    expect(await savePlan(app)).toMatchObject({ research: null, research_status: "none", research_error: null });
  });

  test("researches the plan once: one coin, web search max 5, effort medium, sources only from the search", async () => {
    const s = stub(okPlan());
    const { app } = make({ AI_BACKEND: "api", ANTHROPIC_API_KEY: "k" }, s.call);
    await app(req("/api/theses/ETH", "PUT", { bias: "long", text: "Range low holds", invalidation: 1700 }));
    const plan = await savePlan(app);
    const r = await research(app, plan.id);
    expect(r.status).toBe(200);
    const body = await r.json();

    expect(s.calls).toHaveLength(1);
    const p = s.calls[0]!;
    expect(p.model).toBe("claude-opus-5-5");
    expect(p.tools).toEqual([{ type: "web_search_20260209", name: "web_search", max_uses: 5 }]);
    expect(p.output_config?.effort).toBe("medium");
    expect(p.output_config?.format?.type).toBe("json_schema");
    expect(p.betas).toEqual(["server-side-fallback-2026-07-01"]);
    expect(p.fallbacks).toBe("default");
    const sys = (p.system as Array<{ text: string }>)[0]!.text;
    expect(sys).toContain("No news found.");
    expect(sys).toContain("No financial advice");
    expect(sys).toContain("his own reasons");
    const ctx = JSON.parse(p.messages[0]!.content as string);
    expect(ctx).toMatchObject({ coin: "ETH", side: "long", plan: { stop: 1810, target: 1940, note: "Range low, funding calm", ladder: [{ price: 1850, size: 1 }] }, thesis: { coin: "ETH", bias: "long", stale: false }, regime: null, regime_note: "offline" });
    expect(ctx.market).toEqual({ coin: "ETH", mark: 1900, move_24h_pct: 5.56, funding_apr_pct: 10.95, oi_usd: 1_900_000, volume_24h_usd: 5_000_000 });

    expect(body.research).toEqual({
      created: iso(NOW),
      model: "claude-opus-5-5",
      summary: PLAN_JSON.summary,
      since_thesis: PLAN_JSON.since_thesis,
      against: PLAN_JSON.against.slice(0, 4),
      positioning: PLAN_JSON.positioning,
      stance: "supports",
      sources: [{ title: "ETH news", url: "https://news.example/eth" }], // the invented and duplicate URLs are dropped
      usage: { input_tokens: 1000, output_tokens: 200, web_searches: 1 },
    });
    const st = body.state.plans.find((x: Plan) => x.id === plan.id);
    expect(st).toMatchObject({ research_status: "done", research_error: null, research_attempts: 1, research: { stance: "supports" } });
    // Advice only: the checks are as saved.
    expect(st.checks).toEqual(plan.checks);
    // Once per plan.
    expect((await research(app, plan.id)).status).toBe(409);
    expect(s.calls).toHaveLength(1);
  });

  test("no thesis: the code says so; an unknown stance reads as mixed", async () => {
    const { app } = make({ AI_BACKEND: "api", ANTHROPIC_API_KEY: "k" }, stub(okPlan({ ...PLAN_JSON, stance: "bullish", source_urls: [] })).call);
    const plan = await savePlan(app);
    const { research: r } = await (await research(app, plan.id)).json();
    expect(r).toMatchObject({ since_thesis: "No thesis for this coin.", stance: "mixed", sources: [] });
  });

  test("404 unknown plan, 503 without a key", async () => {
    const { app } = make({ AI_BACKEND: "api", ANTHROPIC_API_KEY: "k" }, stub().call);
    expect((await research(app, "nope")).status).toBe(404);
    const off = make({});
    const plan = await savePlan(off.app);
    const r = await research(off.app, plan.id);
    expect(r.status).toBe(503);
    expect((await r.json()).enabled).toBe(false);
    expect((await off.journal.read()).plans[0]!.research_status).toBe("none");
  });

  test("409 while running: status is running during the call", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { app } = make({ AI_BACKEND: "api", ANTHROPIC_API_KEY: "k" }, async () => {
      await gate;
      return okPlan();
    });
    const plan = await savePlan(app);
    const first = research(app, plan.id);
    await new Promise((r) => setTimeout(r, 20));
    const s = await (await app(req("/api/state"))).json();
    expect(s.plans[0]).toMatchObject({ research_status: "running", research_started: iso(NOW) });
    expect((await research(app, plan.id)).status).toBe(409);
    release();
    expect((await first).status).toBe(200);
  });

  test("a failed call is a 502 with status failed; one retry is allowed, then 409", async () => {
    const refusal = msg([], "refusal", { stop_details: { type: "refusal", category: "cyber", explanation: null } as never });
    const s = stub(refusal, bad());
    const { app, journal } = make({ AI_BACKEND: "api", ANTHROPIC_API_KEY: "k" }, s.call);
    const plan = await savePlan(app);
    const r1 = await research(app, plan.id);
    expect(r1.status).toBe(502);
    const b1 = await r1.json();
    expect(b1.error).toContain("cyber");
    expect(b1.plan).toMatchObject({ research_status: "failed", research_attempts: 1, research: null });
    expect(b1.plan.research_error).toContain("cyber");
    const r2 = await research(app, plan.id);
    expect(r2.status).toBe(502);
    expect((await journal.read()).plans[0]).toMatchObject({ research_status: "failed", research_attempts: 2 });
    const r3 = await research(app, plan.id);
    expect(r3.status).toBe(409);
    expect(s.calls).toHaveLength(2);
  });

  test("a failure then a successful retry", async () => {
    const { app } = make({ AI_BACKEND: "api", ANTHROPIC_API_KEY: "k" }, stub(bad(), okPlan()).call);
    const plan = await savePlan(app);
    expect((await research(app, plan.id)).status).toBe(502);
    const r = await research(app, plan.id);
    expect(r.status).toBe(200);
    expect((await r.json()).plan).toMatchObject({ research_status: "done", research_error: null, research_attempts: 2 });
  });

  test("a running research older than 6 minutes counts as failed and can be retried", async () => {
    const { app, journal } = make({ AI_BACKEND: "api", ANTHROPIC_API_KEY: "k" }, stub(okPlan()).call);
    const plan = await savePlan(app);
    const setRunning = (ago: number) =>
      journal.update((d) => {
        const x = d.plans[0]!;
        Object.assign(x, { research_status: "running", research_started: iso(NOW - ago), research_attempts: 1 });
      });
    await setRunning(60_000);
    expect((await research(app, plan.id)).status).toBe(409);
    await setRunning(7 * 60_000);
    const s = await (await app(req("/api/state"))).json();
    expect(s.plans[0].research_status).toBe("failed");
    expect(s.plans[0].research_error).toContain("6 minutes");
    const r = await research(app, plan.id);
    expect(r.status).toBe(200);
    expect((await r.json()).plan).toMatchObject({ research_status: "done", research_attempts: 2 });
  });

  test("falls back to research-as-text then a convert call when the API rejects the combination", async () => {
    const rej = new Anthropic.BadRequestError(400, { type: "error", error: { type: "invalid_request_error", message: "no" } }, "no", new Headers());
    const s = stub(rej, msg([...search("s1", [{ url: "https://news.example/eth", title: "ETH news" }]), text("Notes")]), msg([text(JSON.stringify(PLAN_JSON))]));
    const { app } = make({ AI_BACKEND: "api", ANTHROPIC_API_KEY: "k" }, s.call);
    await app(req("/api/theses/ETH", "PUT", { bias: "long", text: "Range" }));
    const plan = await savePlan(app);
    const { research: r } = await (await research(app, plan.id)).json();
    expect(s.calls).toHaveLength(3);
    expect(s.calls[1]!.output_config?.format).toBeUndefined();
    expect(s.calls[1]!.tools).toEqual([{ type: "web_search_20260209", name: "web_search", max_uses: 5 }]);
    expect(s.calls[2]!.tools).toBeUndefined();
    expect(JSON.parse(s.calls[2]!.messages[0]!.content as string)).toMatchObject({ coin: "ETH", has_thesis: true, sources: [{ url: "https://news.example/eth" }] });
    expect(r.sources).toEqual([{ title: "ETH news", url: "https://news.example/eth" }]);
    expect(r.usage.input_tokens).toBe(2000);
  });
});

describe("research head (research:head)", () => {
  const note = (id: string, created: string) => ({ id, created }) as never;
  test("a save writes each kind's { id, created } beside the document, keeping the other kind's", async () => {
    const kv = new MemoryKv(() => NOW);
    const s = new ResearchStore(kv);
    await s.saveReview(note("r1", iso(NOW - 3_600_000)));
    await s.saveNote(note("n1", iso(NOW)));
    expect(await kv.get(RESEARCH_KEYS.head)).toEqual({ note: { id: "n1", created: iso(NOW) }, review: { id: "r1", created: iso(NOW - 3_600_000) } });
    await s.saveNote(note("n2", iso(NOW + 60_000)));
    expect(await s.heads()).toEqual({ note: { id: "n2", created: iso(NOW + 60_000) }, review: { id: "r1", created: iso(NOW - 3_600_000) } });
  });

  test("without a head (written before it existed) it reads the documents once and stores the head", async () => {
    const kv = new MemoryKv(() => NOW);
    await kv.set(RESEARCH_KEYS.note, { id: "old", created: iso(NOW), notes: "a long document" });
    const s = new ResearchStore(kv);
    const gets: string[] = [];
    const get = kv.get.bind(kv);
    kv.get = async (k: string) => (gets.push(k), get(k));
    expect(await s.heads()).toEqual({ note: { id: "old", created: iso(NOW) }, review: null });
    expect(gets.sort()).toEqual([RESEARCH_KEYS.head, RESEARCH_KEYS.note, RESEARCH_KEYS.review].sort());
    gets.length = 0;
    expect(await s.heads()).toEqual({ note: { id: "old", created: iso(NOW) }, review: null });
    expect(gets).toEqual([RESEARCH_KEYS.head]);
    // A save then overwrites the healed head for good.
    await s.saveNote(note("new", iso(NOW + 1)));
    expect((await s.heads()).note?.id).toBe("new");
  });
});
