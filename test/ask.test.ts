import { describe, expect, test } from "bun:test";
import { createApp } from "../src/journal/app.ts";
import { Journal, MemoryKv } from "../src/journal/store.ts";
import { aiBackend } from "../src/ask/backend.ts";
import { askDue } from "../src/ask/schedule.ts";
import { ASKS_PER_HOUR, ASK_WAIT_MS, NEVER, cleanSources, type AskView } from "../src/ask/service.ts";
import { KeyStore, readAudit } from "../src/core/auth.ts";
import { ResearchStore } from "../src/research/store.ts";

const KEY = "k".repeat(40);
const ON = { CLAUDE_ROUTINE_TOKEN: "t", AGENT_KEY: KEY };
// The real time: /api/state reads a running plan against the real clock.
const T0 = Date.now();
const MIN = 60_000;

type Reply = () => Response | Promise<Response>;
function setup(o: { env?: Record<string, string>; reply?: Reply } = {}) {
  const fired: { url: string; text: string; auth: string }[] = [];
  const clock = { t: T0 };
  const h = { reply: o.reply ?? (() => Response.json({ claude_code_session_url: "https://claude.ai/code/session_x" })) };
  const journal = new Journal(new MemoryKv());
  const env = { ...ON, ...o.env };
  const app = createApp({
    env,
    journal,
    readRegimeFn: async (_e, now) => ({ at: now, m: null, error: "off" }),
    waitMs: 2000,
    routineFetch: (async (url: string, init: RequestInit) => {
      fired.push({ url: String(url), text: JSON.parse(String(init.body)).text, auth: new Headers(init.headers).get("authorization") ?? "" });
      return h.reply();
    }) as never,
    ask: { now: () => clock.t, collectFn: async () => ({ evidence: [], notes: [] }) as never },
    research: { hlContextsFn: async () => ({}) as never },
    goals: { now: T0, fetch: (async () => new Response("", { status: 503 })) as never },
    loadCandlesFn: (async () => new Map()) as never,
  });
  const call = async (path: string, init: RequestInit = {}) => {
    const r = await app(new Request(`https://j.example${path}`, init));
    return { status: r.status, body: (await r.json()) as any };
  };
  const post = (path: string, body: unknown) => call(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const agent = (path: string, body?: unknown, key = KEY) =>
    call(`/api/v1/asks/${path}`, { method: body === undefined ? "GET" : "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, ...(body !== undefined && { body: JSON.stringify(body) }) });
  return { app, journal, fired, clock, h, call, post, agent };
}
const turn = (text: string) => ({ messages: [{ role: "user", text }] });
const REVIEW = { findings: [{ title: "Stops held", detail: "Every loss was the planned one.", evidence: [] }], keep_doing: ["Write the plan first"], change: [] };

describe("who answers", () => {
  test("the routine by default, whatever API key is lying around; the API only when asked for", () => {
    expect(aiBackend(ON)).toBe("routine");
    expect(aiBackend({ ...ON, ANTHROPIC_API_KEY: "a" })).toBe("routine");
    expect(aiBackend({ ...ON, ANTHROPIC_API_KEY: "a", AI_BACKEND: "api" })).toBe("api");
    expect(aiBackend({ ANTHROPIC_API_KEY: "a" })).toBe("off");
    expect(aiBackend({ CLAUDE_ROUTINE_TOKEN: "t" })).toBe("off");
    expect(aiBackend({ AGENT_KEY: KEY })).toBe("off");
  });
  test("off: every page is told so and nothing is fired", async () => {
    const s = setup({ env: { CLAUDE_ROUTINE_TOKEN: "" } });
    for (const p of ["/api/branches/chat", "/api/research/review", "/api/screenshot"]) expect((await s.post(p, turn("x"))).status).toBe(503);
    expect(s.fired).toEqual([]);
  });
});

describe("one question, start to answer", () => {
  test("Simulate: running, read by the routine, answered, shown", async () => {
    const s = setup();
    const r = await s.post("/api/branches/chat", turn("60/40 BTC/USDC since 2024"));
    expect(r.status).toBe(202);
    const ask = r.body.ask as AskView;
    expect(ask).toMatchObject({ kind: "simulate", state: "running", question: "60/40 BTC/USDC since 2024", sessionUrl: "https://claude.ai/code/session_x", result: null });
    expect(s.fired).toHaveLength(1);
    expect(s.fired[0]!.auth).toBe("Bearer t");
    expect(s.fired[0]!.text).toStartWith(`ask ${ask.id} simulate`);
    // What he typed is read over the API, not put in the run's text.
    expect(s.fired[0]!.text).not.toContain("60/40");

    const q = await s.agent(ask.id);
    expect(q.status).toBe(200);
    expect(q.body.tool.name).toBe("simulate_paths");
    expect(JSON.stringify(q.body.input)).toContain("60/40 BTC/USDC");
    // A bad tool call is the routine's to fix, not a failed request.
    expect((await s.agent(`${ask.id}/tool`, { name: "simulate_paths", input: {} })).status).toBe(200);
    expect((await s.agent(`${ask.id}/tool`, { name: "ladder_place", input: {} })).status).toBe(400);

    expect((await s.agent(`${ask.id}/answer`, { answer: { reply: "  " } })).status).toBe(400);
    expect((await s.call(`/api/asks/${ask.id}`)).body.ask.state).toBe("running");
    expect((await s.agent(`${ask.id}/answer`, { answer: { reply: "It rose." }, pr: "https://github.com/kygura/tradespace/pull/9" })).body.status).toBe("done");
    expect((await s.call(`/api/asks/${ask.id}`)).body.ask).toMatchObject({ state: "done", error: null, result: { reply: "It rose.", runs: [] }, pr: "https://github.com/kygura/tradespace/pull/9" });
    // Sent twice, kept once.
    expect((await s.agent(`${ask.id}/answer`, { answer: { reply: "Other." } })).body).toMatchObject({ repeated: true });
    expect((await s.agent(ask.id)).status).toBe(409);
  });

  test("only the routine's key reads a question, and the audit log keeps none of it", async () => {
    const s = setup();
    const { ask } = (await s.post("/api/branches/chat", turn("my secret idea"))).body;
    expect((await s.agent(ask.id, undefined, "x".repeat(40))).status).toBe(401);
    await s.agent(ask.id);
    await s.agent(`${ask.id}/answer`, { answer: { reply: "my secret reply" } });
    const log = JSON.stringify(await readAudit(s.journal.kv, 50));
    expect(log).toContain("ask_answer");
    expect(log).not.toContain("secret");
  });

  test("a goal's talk: the tree is changed through the tool, and both turns land in the chat", async () => {
    const s = setup();
    const made = await s.post("/api/goals", { title: "Pass the evaluation", statement: "By spring.", decompose: true });
    expect(made.status).toBe(201);
    expect(made.body.ask).toMatchObject({ kind: "goal", state: "running" });
    const id = made.body.goal.goal.id as string;
    expect((await s.post(`/api/goals/${id}/chat`, { text: "again" })).status).toBe(409);
    const a = made.body.ask.id as string;
    const rev = await s.agent(`${a}/tool`, { name: "revise_goal", input: { reason: "First steps", ops: [{ op: "add_node", ref: "one", kind: "milestone", horizon: "mid", title: "Trade small for a month", cadence: "weekly" }] } });
    expect(rev.status).toBe(200);
    await s.agent(`${a}/answer`, { answer: { reply: "Broken down." } });
    const g = (await s.call(`/api/goals/${id}`)).body;
    expect(g.chat.map((t: { role: string }) => t.role)).toEqual(["user", "assistant"]);
    expect(g.chat[1]).toMatchObject({ text: "Broken down.", changes: rev.body.changes });
    expect(g.goal.nodes.map((n: { title: string }) => n.title)).toContain("Trade small for a month");
    expect(g.ask.state).toBe("done");
  });

  test("the weekly review is checked, saved and served like before", async () => {
    const s = setup();
    const r = await s.post("/api/research/review", {});
    expect(r.status).toBe(202);
    expect((await s.call("/api/research")).body).toMatchObject({ enabled: true, running: { review: true, note: false } });
    expect((await s.post("/api/research/review", {})).status).toBe(409);
    await s.agent(`${r.body.ask.id}/answer`, { answer: REVIEW });
    const feed = (await s.call("/api/research")).body;
    expect(feed.review).toMatchObject({ model: "the Claude routine", findings: [{ title: "Stops held" }], numbers: { trades: 0 } });
    expect(feed.running.review).toBe(false);
    expect((await new ResearchStore(s.journal.kv).latestReview())?.id).toBe(feed.review.id);
  });

  test("a screenshot: the image is read once by the routine and gone after the answer", async () => {
    const s = setup();
    const fd = new FormData();
    fd.append("image", new File([new Uint8Array([1, 2, 3])], "a.png", { type: "image/png" }));
    const r = await s.call("/api/screenshot", { method: "POST", body: fd });
    expect(r.status).toBe(202);
    const id = r.body.ask.id as string;
    expect((await s.agent(id)).body.image).toEqual({ type: "image/png" });
    expect((await s.agent(`${id}/image`)).body).toEqual({ type: "image/png", data: "AQID" });
    await s.agent(`${id}/answer`, { answer: { firm: "propr", pair: "ETH", side: "long", entry: 1850, stop: 1810, target: 1940, size: null, notes: null } });
    expect((await s.call(`/api/asks/${id}`)).body.ask.result.fields).toMatchObject({ pair: "ETH", side: "long", entry: 1850 });
    expect(await s.journal.kv.get(`ask:image:${id}`)).toBeNull();
  });

  test("plan research: the plan runs, is answered, and a start that was refused costs no attempt", async () => {
    const s = setup();
    const saved = await s.post("/api/plans", { account: "propr", pair: "ETH", side: "long", ladder: [{ price: 1850, size: 1 }], stop: 1810, target: 1940 });
    const id = (saved.body.plan ?? saved.body.state.plans[0]).id as string;
    s.h.reply = () => new Response("paused", { status: 400 });
    const no = await s.post(`/api/plans/${id}/research`, {});
    expect(no.status).toBe(502);
    expect(no.body.state.plans[0]).toMatchObject({ research_status: "failed", research_attempts: 0 });
    s.h.reply = () => Response.json({});
    const r = await s.post(`/api/plans/${id}/research`, {});
    expect(r.status).toBe(202);
    expect(r.body.state.plans[0]).toMatchObject({ research_status: "running", research_attempts: 1 });
    const out = await s.agent(`${r.body.ask.id}/answer`, {
      answer: { summary: "Range low held.", since_thesis: "", against: ["A close below."], positioning: "Flat.", stance: "supports", sources: [], source_urls: ["https://example.com/a"] },
      sources: [{ title: "A", url: "https://example.com/a" }],
    });
    expect(out.status).toBe(200);
    expect((await s.call("/api/state")).body.plans[0]).toMatchObject({ research_status: "done", research: { stance: "supports", model: "the Claude routine" } });
  });

  test("the journal's edit pass: raw at once, edited when the answer comes, left alone if changed meanwhile", async () => {
    const s = setup();
    const { key } = await new KeyStore(s.journal.kv).create("writer", ["journal:read", "journal:write"]);
    const journal = (path: string, method: string, body?: unknown) => s.call(`/api/v1/journal${path}`, { method, headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, ...(body !== undefined && { body: JSON.stringify(body) }) });
    const raw = "shorting supply worked twice";
    const made = (await journal("", "POST", { kind: "lesson", raw })).body;
    expect(made.entry).toMatchObject({ body: raw, edit: { state: "running" } });
    const edited = { answer: { title: "Supply", body: "Shorting supply worked twice." } };
    expect((await s.agent(`${made.entry.edit.ask}/answer`, edited)).body).toEqual({ status: "done" });
    expect((await journal(`/${made.entry.id}`, "GET")).body).toMatchObject({ title: "Supply", body: edited.answer.body, raw, edited_by: "the Claude routine", edit: { state: "done" } });

    // Changed by hand while the routine was at it: his words stand.
    const two = (await journal("", "POST", { kind: "lesson", raw: "waiting for the sweep paid every time in autumn" })).body;
    await journal(`/${two.entry.id}`, "PATCH", { body: "Mine." });
    expect((await s.agent(`${two.entry.edit.ask}/answer`, edited)).status).toBe(409);
    expect((await journal(`/${two.entry.id}`, "GET")).body).toMatchObject({ body: "Mine.", edit: { state: "failed" } });
  });
});

describe("when it goes wrong", () => {
  test("a routine that won't start fails at once, in plain words, and is never tried twice", async () => {
    const s = setup({ reply: () => new Response('{"error":"routine is paused"}', { status: 400 }) });
    const r = await s.post("/api/branches/chat", turn("x"));
    expect(r.status).toBe(502);
    expect(r.body.error).toContain("nothing was started");
    expect(r.body.ask.state).toBe("failed");
    expect(s.fired).toHaveLength(1);
  });
  test("a start that timed out may have gone through: it stays running", async () => {
    const s = setup({ reply: () => Promise.reject(Object.assign(new Error("slow"), { name: "TimeoutError" })) });
    expect((await s.post("/api/branches/chat", turn("x"))).status).toBe(202);
    expect(s.fired).toHaveLength(1);
  });
  test("never answered: failed after its time, the plan too, and an answer after that is refused", async () => {
    const s = setup();
    const { ask } = (await s.post("/api/research/review", {})).body;
    s.clock.t += ASK_WAIT_MS.review + MIN;
    expect((await s.call(`/api/asks/${ask.id}`)).body.ask).toMatchObject({ state: "failed", error: NEVER });
    expect((await s.call("/api/research")).body.asks.review.error).toBe(NEVER);
    expect((await s.agent(`${ask.id}/answer`, { answer: REVIEW })).status).toBe(409);
    expect((await s.post("/api/research/review", {})).status).toBe(202);
  });
  test("the routine can say it couldn't, and five unusable answers end it", async () => {
    const s = setup();
    const a = (await s.post("/api/branches/chat", turn("x"))).body.ask.id;
    await s.agent(`${a}/answer`, { error: "The candles are missing." });
    expect((await s.call(`/api/asks/${a}`)).body.ask.error).toContain("The candles are missing.");
    const b = (await s.post("/api/branches/chat", turn("y"))).body.ask.id;
    const st: number[] = [];
    for (let i = 0; i < 5; i++) st.push((await s.agent(`${b}/answer`, { answer: {} })).status);
    expect(st).toEqual([400, 400, 400, 400, 409]);
    expect((await s.call(`/api/asks/${b}`)).body.ask.state).toBe("failed");
  });
  test("an hour's cap", async () => {
    const s = setup();
    for (let i = 0; i < ASKS_PER_HOUR; i++) expect((await s.post("/api/branches/chat", turn("x"))).status).toBe(202);
    expect((await s.post("/api/branches/chat", turn("x"))).status).toBe(429);
    expect(s.fired).toHaveLength(ASKS_PER_HOUR);
  });
  test("an unknown question", async () => {
    const s = setup();
    expect((await s.call("/api/asks/nope")).status).toBe(404);
    expect((await s.agent("nope")).status).toBe(404);
  });
  test("sources: links only, once each", () => {
    expect(cleanSources([{ title: "", url: "https://a.example/x" }, { url: "https://a.example/x" }, { title: "b", url: "javascript:alert(1)" }, null])).toEqual([{ title: "https://a.example/x", url: "https://a.example/x" }]);
  });
});

describe("the schedule", () => {
  const run = async (kv: MemoryKv, at: string, state: "running" | "failed" = "running", env = {}) => {
    const asked: string[] = [];
    await askDue({ kv, env, now: Date.parse(at), ask: async (k) => (asked.push(k), { state, error: "no" }) as AskView });
    return asked;
  };
  test("note after 09:00, review on Mondays, thesis after 21:00, once a day, again after a refused start", async () => {
    const kv = new MemoryKv();
    expect(await run(kv, "2026-12-28T07:05:00Z")).toEqual([]);
    expect(await run(kv, "2026-12-28T09:05:00Z", "failed")).toEqual(["note", "review"]);
    expect(await run(kv, "2026-12-28T13:05:00Z")).toEqual(["note", "review"]);
    expect(await run(kv, "2026-12-28T17:05:00Z")).toEqual([]);
    expect(await run(kv, "2026-12-28T21:05:00Z")).toEqual(["thesis"]);
    expect(await run(kv, "2026-12-29T09:05:00Z")).toEqual(["note"]);
    expect(await run(kv, "2026-12-30T09:05:00Z", "running", { AI_SCHEDULE: "off" })).toEqual([]);
  });
});
