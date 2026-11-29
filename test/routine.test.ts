import { describe, expect, test } from "bun:test";
import { askedEvent, DEFAULT_ROUTINE, fireRoutine, MAX_TEXT, ROUTINE_BETA, routineConfigFromEnv, routineText, scanItems } from "../src/routine.ts";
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

describe("the scan's queue items", () => {
  test("a quiet run has none", () => {
    expect(scanItems(report())).toEqual([]);
  });

  test("fresh ideas at or above the bar are high `idea` items, below it low `idea_below_bar`; repeats are left out", () => {
    const r = report({ ideas: [idea({ coin: "ETH", score: 3.9 }), idea({ coin: "SOL", score: 9, repeat: true }), idea({ coin: "BTC", score: 4 }), idea({ coin: "HYPE", score: 7 })] });
    expect(scanItems(r).map((x) => [x.coin, x.kind, x.severity])).toEqual([
      ["HYPE", "idea", "high"],
      ["BTC", "idea", "high"],
      ["ETH", "idea_below_bar", "low"],
    ]);
    const [hype] = scanItems(r);
    expect(hype!.text).toStartWith("HYPE LONG (fade extension) score 7.0 R:R 2.5 · entry 68918 stop 67116 target 73500");
    expect(hype!.text).not.toContain("\n");
    expect(scanItems(r, { minScore: 8 }).filter((x) => x.kind === "idea")).toEqual([]);
  });

  test("the executor's events: halted, failed and proposed high, placed medium; skipped and would_place none", () => {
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
    expect(scanItems(r).map((x) => [x.kind, x.severity])).toEqual([
      ["executor_halted", "high"],
      ["order_failed", "high"],
      ["order_placed", "medium"],
      ["idea", "high"],
    ]);
    // The idea carries the executor's decision on it, a dry run's "would send" included.
    expect((scanItems(r).at(-1)!.payload as { detail: { decision: { status: string } } }).detail.decision.status).toBe("would_place");
  });

  test("executor events stand on their own: a proposal with no idea is still a high item", () => {
    const r = report({ execution: exec({ decisions: [{ coin: "BTC", side: "long", setup: "agent_ladder", status: "proposed", reasons: ["awaiting approval on the desk until 2026-11-17T13:13:01.000Z"] }] }) });
    expect(scanItems(r).map((x) => [x.kind, x.severity, x.coin])).toEqual([["order_proposed", "high", "BTC"]]);
  });

  test("a halt is one item a UTC day per reason, whatever its numbers", () => {
    const a = scanItems(report({ execution: exec({ halted: "account not readable, nothing sent: 503" }) }));
    const b = scanItems(report({ generatedAt: "2026-11-17T13:13:00.000Z", execution: exec({ at: "2026-11-17T13:13:01.000Z", halted: "account not readable, nothing sent: 502" }) }));
    expect(a[0]!.id).toBe(b[0]!.id);
  });

  test("config from env, bad values fall back", () => {
    expect(routineConfigFromEnv({ ROUTINE_MIN_SCORE: "6" })).toEqual({ minScore: 6 });
    expect(routineConfigFromEnv({ ROUTINE_MIN_SCORE: "x" })).toEqual(DEFAULT_ROUTINE);
  });
});

describe("routine text (the desk's Ask button)", () => {
  test("header names the idea, body carries its coin's features only", () => {
    const f = { mark: 1 } as Report["features"][string];
    const r = report({ ideas: [idea()], features: { BTC: f, ETH: f } });
    const t = routineText(r, [askedEvent(idea())]);
    expect(t.split("\n")[0]).toBe("tradespace 2026-11-17T09:13:00.000Z: asked BTC long score 6.3");
    const body = JSON.parse(t.slice(t.indexOf("\n\n") + 2));
    expect(Object.keys(body.features)).toEqual(["BTC"]);
    expect(body.events[0].idea.entry).toBe(68918);
  });

  test("stays under the trigger's text limit", () => {
    const big = idea({ thesis: "x".repeat(200_000) });
    expect(routineText(report({ ideas: [big] }), [askedEvent(big)]).length).toBeLessThanOrEqual(MAX_TEXT);
  });
});

describe("fire", () => {
  test("off without both settings, and silent on a quiet run", async () => {
    let calls = 0;
    const f = (async () => (calls++, new Response("{}"))) as unknown as typeof fetch;
    expect((await fireRoutine(report({ ideas: [idea()] }), {}, f, [askedEvent(idea())])).status).toBe("skipped");
    expect((await fireRoutine(report(), ENV, f, [])).detail).toBe("no event this run");
    expect(calls).toBe(0);
  });

  test("one POST with the bearer token, beta header and text", async () => {
    const seen: Array<{ url: string; init: RequestInit }> = [];
    const f = (async (url: string, init: RequestInit) => {
      seen.push({ url, init });
      return new Response(JSON.stringify({ type: "routine_fire", claude_code_session_url: "https://claude.ai/code/session_X" }));
    }) as unknown as typeof fetch;
    const res = await fireRoutine(report({ ideas: [idea(), idea({ coin: "ETH" })] }), ENV, f, [askedEvent(idea())]);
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
    const res = await fireRoutine(report({ ideas: [idea()] }), ENV, f, [askedEvent(idea())]);
    expect(res.status).toBe("failed");
    expect(res.detail).toStartWith("429");
    expect(calls).toBe(1);
  });
});
