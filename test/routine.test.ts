import { describe, expect, test } from "bun:test";
import { DEFAULT_ROUTINE, fireRoutine, MAX_TEXT, ROUTINE_BETA, routineConfigFromEnv, routineCovered, routineEvents, routineText } from "../src/routine.ts";
import type { ExecutionReport } from "../src/exec/types.ts";
import type { Idea, Report } from "../src/types.ts";

const idea = (over: Partial<Idea> = {}): Idea => ({
  coin: "BTC",
  side: "long",
  setup: "fade_extension",
  thesis: "",
  entry: 68918,
  stop: 67116,
  target: 73500,
  rr: 2.54,
  invalidation: "",
  signals: [{ kind: "price_deviation", source: "price", z: -5.0, text: "Extreme move" }],
  score: 6.34,
  ...over,
});

const report = (over: Partial<Report> = {}): Report => ({
  generatedAt: "2026-11-17T09:13:00.000Z",
  venues: {},
  universe: ["BTC", "ETH"],
  ideas: [],
  watch: [],
  signals: {},
  features: {},
  ...over,
});

const exec = (over: Partial<ExecutionReport> = {}): ExecutionReport => ({ mode: "live", modeReason: "live", at: "2026-11-17T09:13:01.000Z", decisions: [], ...over });

const ENV = { CLAUDE_ROUTINE_URL: "https://api.anthropic.com/v1/claude_code/routines/trig_TEST/fire", CLAUDE_ROUTINE_TOKEN: "sk-ant-oat01-TEST" };

describe("routine events", () => {
  test("a quiet run has none", () => {
    expect(routineEvents(report())).toEqual([]);
  });

  test("fresh ideas at or above the bar fire, repeats and weak ones do not", () => {
    const r = report({ ideas: [idea({ coin: "ETH", score: 3.9 }), idea({ coin: "SOL", score: 9, repeat: true }), idea({ coin: "BTC", score: 4 }), idea({ coin: "HYPE", score: 7 })] });
    expect(routineEvents(r).map((e) => ("coin" in e ? e.coin : e.kind))).toEqual(["HYPE", "BTC"]);
  });

  test("executor events come before ideas, skipped and would_place do not fire", () => {
    const r = report({
      ideas: [idea({ score: 8 })],
      execution: exec({
        halted: "daily loss floor reached",
        decisions: [
          { coin: "ETH", side: "short", setup: "fade_extension", status: "failed", reasons: ["422"] },
          { coin: "SOL", side: "long", setup: "flush_reversion", status: "skipped", reasons: ["cooldown"] },
          { coin: "BTC", side: "long", setup: "fade_extension", status: "would_place", reasons: [] },
          { coin: "HYPE", side: "long", setup: "flush_reversion", status: "placed", reasons: [] },
        ],
      }),
    });
    expect(routineEvents(r).map((e) => e.kind)).toEqual(["executor_halted", "order_failed", "order_placed", "idea"]);
  });

  test("executor events alone never wake the routine: ntfy owns them, a wake would push twice", () => {
    const r = report({ execution: exec({ halted: "x", decisions: [{ coin: "BTC", side: "long", setup: "fade_extension", status: "proposed", reasons: [] }] }) });
    expect(routineEvents(r)).toEqual([]);
    expect(routineEvents({ ...r, ideas: [idea()] }).map((e) => e.kind)).toEqual(["executor_halted", "order_proposed", "idea"]);
  });

  test("routineCovered: a sent wake covers the ideas it carried, anything else covers none", () => {
    const hi = idea({ score: 6 });
    const lo = idea({ coin: "ETH", score: 1 });
    const r = report({ ideas: [hi, lo] });
    expect([...routineCovered(r, {}, { status: "sent", detail: "" })]).toEqual([hi]);
    for (const status of ["failed", "skipped"] as const) expect(routineCovered(r, {}, { status, detail: "" }).size).toBe(0);
  });

  test("capped per run", () => {
    const r = report({ ideas: Array.from({ length: 9 }, (_, i) => idea({ coin: `C${i}`, score: 5 + i })) });
    expect(routineEvents(r, { ...DEFAULT_ROUTINE, maxEvents: 2 }).map((e) => ("coin" in e ? e.coin : ""))).toEqual(["C8", "C7"]);
  });

  test("config from env, bad values fall back", () => {
    expect(routineConfigFromEnv({ ROUTINE_MIN_SCORE: "6", ROUTINE_MAX_EVENTS: "1" })).toEqual({ minScore: 6, maxEvents: 1 });
    expect(routineConfigFromEnv({ ROUTINE_MIN_SCORE: "x", ROUTINE_MAX_EVENTS: "" })).toEqual(DEFAULT_ROUTINE);
  });
});

describe("routine text", () => {
  test("header names the events, body carries the coins' features only", () => {
    const f = { mark: 1 } as Report["features"][string];
    const r = report({ ideas: [idea()], features: { BTC: f, ETH: f } });
    const t = routineText(r, routineEvents(r));
    expect(t.split("\n")[0]).toBe("tradespace 2026-11-17T09:13:00.000Z: idea BTC long score 6.3");
    const body = JSON.parse(t.slice(t.indexOf("\n\n") + 2));
    expect(Object.keys(body.features)).toEqual(["BTC"]);
    expect(body.events[0].idea.entry).toBe(68918);
  });

  test("stays under the trigger's text limit", () => {
    const big = idea({ thesis: "x".repeat(200_000) });
    const r = report({ ideas: [big] });
    expect(routineText(r, routineEvents(r)).length).toBeLessThanOrEqual(MAX_TEXT);
  });
});

describe("fire", () => {
  test("off without both settings, and silent on a quiet run", async () => {
    let calls = 0;
    const f = (async () => (calls++, new Response("{}"))) as unknown as typeof fetch;
    expect((await fireRoutine(report({ ideas: [idea()] }), {}, f)).status).toBe("skipped");
    expect((await fireRoutine(report(), ENV, f)).detail).toBe("no event this run");
    expect(calls).toBe(0);
  });

  test("one POST with the bearer token, beta header and text", async () => {
    const seen: Array<{ url: string; init: RequestInit }> = [];
    const f = (async (url: string, init: RequestInit) => {
      seen.push({ url, init });
      return new Response(JSON.stringify({ type: "routine_fire", claude_code_session_url: "https://claude.ai/code/session_X" }));
    }) as unknown as typeof fetch;
    const res = await fireRoutine(report({ ideas: [idea(), idea({ coin: "ETH" })] }), ENV, f);
    expect(res).toMatchObject({ status: "sent", sessionUrl: "https://claude.ai/code/session_X" });
    expect(seen.length).toBe(1);
    const h = seen[0]!.init.headers as Record<string, string>;
    expect(seen[0]!.url).toBe(ENV.CLAUDE_ROUTINE_URL);
    expect(h.authorization).toBe("Bearer sk-ant-oat01-TEST");
    expect(h["anthropic-beta"]).toBe(ROUTINE_BETA);
    expect(JSON.parse(seen[0]!.init.body as string).text).toStartWith("tradespace ");
  });

  test("an error answer is reported, not thrown, and not retried", async () => {
    let calls = 0;
    const f = (async () => (calls++, new Response('{"type":"error"}', { status: 429 }))) as unknown as typeof fetch;
    const res = await fireRoutine(report({ ideas: [idea()] }), ENV, f);
    expect(res.status).toBe("failed");
    expect(res.detail).toStartWith("429");
    expect(calls).toBe(1);
  });
});
