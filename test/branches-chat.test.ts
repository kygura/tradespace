// Simulate chat (src/branches/chat.ts): input checks, the per-branch adapter, the tool loop and the endpoint.
import { describe, expect, test } from "bun:test";
import type { BetaMessage, BetaMessageStreamParams } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { compactOutcome, MAX_TOOL_ROUNDS, parseSimInput, parseTurns, runSimBranch, simChat, SIM_TOOL, toMessages, type SimDeps } from "../src/branches/chat.ts";
import { branchCoins } from "../src/branches/candles.ts";
import type { BranchConfig } from "../src/branches/config.ts";
import type { DailyClose } from "../src/branches/sim.ts";
import { createApp } from "../src/journal/app.ts";
import { Journal, MemoryKv } from "../src/journal/store.ts";

const DAY = 86_400_000;
const t0 = Date.parse("2025-01-01");
const series = (start: number, n: number, f: (i: number) => number = (i) => 100 + i): DailyClose[] =>
  Array.from({ length: n }, (_, i) => ({ ts: start + i * DAY, c: f(i), l: f(i), h: f(i) }));
const data: Record<string, DailyClose[]> = {
  BTC: series(t0, 120, (i) => 100 + Math.abs(i - 40)), // bottoms on day 40
  ETH: series(t0, 120),
  HYPE: series(t0 + 30 * DAY, 90), // listed 30 days in
};
const deps: SimDeps = {
  loadCandles: async (c) => {
    const candles: Record<string, DailyClose[]> = {};
    for (const coin of branchCoins(c)) if (data[coin]) candles[coin] = data[coin]!;
    return { candles, notes: [] };
  },
  now: () => t0 + 119 * DAY,
};
const cfg = (o: Partial<BranchConfig> = {}): BranchConfig => ({
  startDate: "2025-01-01",
  initialCapitalUsd: 1000,
  allocations: [{ coin: "USDC", weightPct: 100 }],
  rebalance: "none",
  ...o,
});
const USDC = [{ coin: "USDC", weightPct: 100 }];

function msg(content: unknown[], stop_reason = "end_turn"): BetaMessage {
  return {
    id: "m",
    type: "message",
    role: "assistant",
    model: "claude-test",
    content,
    stop_reason,
    stop_sequence: null,
    stop_details: null,
    usage: { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, server_tool_use: null },
  } as unknown as BetaMessage;
}
const toolUse = (id: string, input: unknown) => msg([{ type: "tool_use", id, name: "simulate_paths", input }], "tool_use");
const text = (t: string) => msg([{ type: "text", text: t }]);
function stub(...replies: BetaMessage[]) {
  const calls: BetaMessageStreamParams[] = [];
  return {
    calls,
    call: async (p: BetaMessageStreamParams) => {
      calls.push(structuredClone(p));
      const r = replies.shift();
      if (!r) throw new Error("no more replies");
      return r;
    },
  };
}
const intent = (...configs: BranchConfig[]) => ({ title: "t", assumptions: ["a"], branches: configs.map((config, i) => ({ name: `b${i}`, config })) });

describe("parseSimInput", () => {
  test("accepts a valid intent and uppercases coins", () => {
    const r = parseSimInput(intent(cfg({ allocations: [{ coin: "btc", weightPct: 100 }] })));
    expect("error" in r).toBe(false);
    expect(!("error" in r) && r.branches[0]!.config.allocations[0]!.coin).toBe("BTC");
  });
  test("names the first problem", () => {
    const ok = intent(cfg());
    for (const [bad, msg] of [
      [{ ...ok, extra: 1 }, "unknown field extra"],
      [intent(cfg(), cfg(), cfg(), cfg(), cfg()), "branches: 1 to 4"],
      [intent(cfg({ allocations: [{ coin: "BTC", weightPct: 100, leverage: 80 }] })), "branches[0].config.allocations[0].leverage"],
      [{ ...ok, assumptions: "x" }, "assumptions"],
    ] as const) {
      const r = parseSimInput(bad);
      expect("error" in r && r.error).toContain(msg);
    }
  });
});

describe("runSimBranch", () => {
  test("normalizes weights, sorts moves, reports a hindsight fill and the perp caveat", async () => {
    const b = await runSimBranch(
      "p",
      cfg({
        schedule: [
          { date: "2025-03-20", allocations: USDC, note: "out" },
          { date: "2025-01-10", until: "2025-03-01", note: "buy the low", allocations: [{ coin: "BTC", weightPct: 30, leverage: 2 }, { coin: "ETH", weightPct: 30 }] },
        ],
      }),
      deps,
    );
    expect(b.error).toBeUndefined();
    expect(b.config.schedule!.map((s) => s.note)).toEqual(["buy the low", "out"]);
    expect(b.config.schedule![0]!.allocations.map((a) => a.weightPct)).toEqual([50, 50]);
    for (const w of ["sorted", "normalized", "perp legs", "no fees, no funding", '"buy the low" filled 2025-02-10, the lowest BTC close']) expect(b.warnings.some((x) => x.includes(w))).toBe(true);
    expect(b.result!.moves!.map((m) => m.date)).toEqual(["2025-02-10", "2025-03-20"]);
    expect(b.result!.stats.volPct).toBeGreaterThan(0);
    expect(b.result!.monthly.length).toBe(4);
  });

  test("costs silence the fee caveat and reach Claude as totals", async () => {
    const b = await runSimBranch("c", cfg({ costs: { feeBps: 4.5, fundingAprPct: 10 }, allocations: [{ coin: "BTC", weightPct: 100, leverage: 2 }] }), deps);
    expect(b.warnings.some((w) => w.includes("no fees"))).toBe(false);
    const c = compactOutcome(b);
    expect(c.feesUsd).toBeGreaterThan(0);
    expect(c.fundingUsd).toBeGreaterThan(0);
  });

  test("cash flows and rolling starts reach Claude as summaries", async () => {
    const b = await runSimBranch("w", cfg({ allocations: [{ coin: "ETH", weightPct: 100 }], cashflow: { amountUsd: 100, every: "monthly" }, rollingWindowDays: 30 }), deps);
    const c = compactOutcome(b);
    expect(c.netFlowUsd).toBe(300);
    expect(c.twrPct).toBeCloseTo(b.result!.stats.twrPct, 1);
    expect(c.rolling).toMatchObject({ windowDays: 30, starts: expect.any(Number), medianPct: expect.any(Number), beatBtcPct: expect.any(Number) });
    expect(JSON.stringify(c)).not.toContain('"points"');
  });

  test("a bootstrap projection reaches Claude as its summary", async () => {
    const b = await runSimBranch("p", cfg({ allocations: [{ coin: "ETH", weightPct: 100, leverage: 2 }], scenario: { horizonDays: 30, paths: 50, assumptions: [], method: "bootstrap", targetUsd: 2000 } }), deps);
    expect(b.error).toBeUndefined();
    const c = compactOutcome(b);
    expect(c.projection).toMatchObject({ method: "bootstrap", horizonDays: 30, p10: expect.any(Number), median: expect.any(Number), p90: expect.any(Number), lossPct: expect.any(Number), targetPct: expect.any(Number) });
    expect(JSON.stringify(c)).not.toContain('"p25"');
  });

  test("starts and moves wait for a coin's listing; bad branches fail alone", async () => {
    const listed = new Date(t0 + 30 * DAY).toISOString().slice(0, 10);
    const start = await runSimBranch("s", cfg({ allocations: [{ coin: "HYPE", weightPct: 100 }] }), deps);
    expect(start.config.startDate).toBe(listed);
    const move = await runSimBranch("m", cfg({ schedule: [{ date: "2025-01-05", allocations: [{ coin: "HYPE", weightPct: 100 }] }] }), deps);
    expect(move.config.schedule![0]!.date).toBe(listed);
    const errors = await Promise.all([
      runSimBranch("w", cfg({ schedule: [{ date: "2025-01-05", until: "2025-01-20", allocations: [{ coin: "HYPE", weightPct: 100 }] }] }), deps),
      runSimBranch("d", cfg({ allocations: [{ coin: "BTC", weightPct: 50 }, { coin: "BTC", weightPct: 50 }] }), deps),
      runSimBranch("n", cfg({ allocations: [{ coin: "NOPE", weightPct: 100 }] }), deps),
      runSimBranch("e", cfg({ endDate: "2024-12-01" }), deps),
    ]);
    expect(errors.map((b) => b.error)).toEqual([
      expect.stringContaining("no price data before"),
      "duplicate coin BTC",
      "no price data for NOPE",
      expect.stringContaining("not after startDate"),
    ]);
  });
});

describe("simChat", () => {
  test("tool round, then the answer; the page gets the run, Claude gets compact numbers", async () => {
    const s = stub(toolUse("c1", intent(cfg({ schedule: [{ date: "2025-02-10", allocations: [{ coin: "BTC", weightPct: 100 }] }] }))), text("Here is what it shows."));
    const out = await simChat([{ role: "user", text: "buy BTC in Feb" }], { ...deps, call: s.call, model: "claude-test" });
    expect(out.reply).toBe("Here is what it shows.");
    expect(out.runs).toHaveLength(1);
    expect(out.runs[0]!.branches[0]!.result!.equity.length).toBeGreaterThan(1);
    expect(s.calls[0]!.tools![0]).toEqual(SIM_TOOL as never);
    expect(String(s.calls[0]!.messages[0]!.content)).toContain("[current time ");
    const result = (s.calls[1]!.messages.at(-1)!.content as { type: string; content: string; is_error: boolean }[])[0]!;
    expect(result.is_error).toBe(false);
    const b = JSON.parse(result.content).branches[0];
    expect(Object.keys(b)).toEqual(expect.arrayContaining(["finalValue", "maxDrawdownPct", "volPct", "sharpe", "longestDrawdownDays", "moves", "monthly"]));
    expect(result.content).not.toContain("equity");
  });

  test("a bad tool input goes back as an error and runs nothing", async () => {
    const s = stub(toolUse("c1", { title: "t" }), text("Sorry."));
    const out = await simChat([{ role: "user", text: "x" }], { ...deps, call: s.call, model: "m" });
    expect(out.runs).toEqual([]);
    const result = (s.calls[1]!.messages.at(-1)!.content as { is_error: boolean }[])[0]!;
    expect(result.is_error).toBe(true);
  });

  test("stops after the round limit", async () => {
    const replies = Array.from({ length: MAX_TOOL_ROUNDS + 1 }, (_, i) => toolUse(`c${i}`, intent(cfg())));
    const out = await simChat([{ role: "user", text: "x" }], { ...deps, call: stub(...replies).call, model: "m" });
    expect(out.runs).toHaveLength(MAX_TOOL_ROUNDS);
    expect(out.reply).toContain("Stopped");
  });

  test("assistant turns carry their paths back as a trailer", () => {
    const m = toMessages(
      [
        { role: "user", text: "a" },
        { role: "assistant", text: "b", paths: [{ name: "p", config: cfg() }] },
        { role: "user", text: "same but 3x" },
      ],
      t0,
    );
    expect(String(m[1]!.content)).toContain('[paths] [{"name":"p"');
    expect(String(m[0]!.content)).not.toContain("current time");
  });
});

describe("POST /api/branches/chat", () => {
  const post = (body: unknown) => new Request("https://j.example/api/branches/chat", { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } });
  const make = (env: Record<string, string>, call?: (p: BetaMessageStreamParams) => Promise<BetaMessage>) =>
    createApp({ env, journal: new Journal(new MemoryKv()), loadCandlesFn: deps.loadCandles, research: { messagesStream: call } });

  test("503 without a key, 400 on a bad thread, the reply and runs otherwise", async () => {
    expect((await make({})(post({ messages: [{ role: "user", text: "x" }] }))).status).toBe(503);
    const app = make({ AI_BACKEND: "api", ANTHROPIC_API_KEY: "k" }, stub(toolUse("c1", intent(cfg())), text("done")).call);
    for (const bad of [{}, { messages: [{ role: "assistant", text: "x" }] }, { messages: [{ role: "user", text: "a" }, { role: "user", text: "b" }] }]) {
      expect((await app(post(bad))).status).toBe(400);
    }
    const r = await app(post({ messages: [{ role: "user", text: "simulate" }] }));
    expect(r.status).toBe(200);
    const body = await r.json();
    expect(body.reply).toBe("done");
    expect(body.runs[0].branches[0].result.stats.finalValue).toBe(1000);
  });

  test("parseTurns keeps valid paths and drops broken ones", () => {
    const t = parseTurns([
      { role: "user", text: "a" },
      { role: "assistant", text: "b", paths: [{ name: "ok", config: cfg() }, { name: "bad", config: { startDate: "x" } }] },
      { role: "user", text: "c" },
    ]);
    expect(!("error" in t) && t[1]!.paths!.map((p) => p.name)).toEqual(["ok"]);
  });
});
