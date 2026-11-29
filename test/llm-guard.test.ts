// The daily LLM guard (src/llm-guard.ts): call cap and USD cap, both failing closed before the provider call.
import { describe, expect, test } from "bun:test";
import { LlmCapError, estimateUsd, guarded, recordLlmUsage, reserveLlmCall, type LlmGuard } from "../src/llm-guard.ts";
import { MemoryKv, type Kv } from "../src/journal/store.ts";
import { runToJson } from "../src/research/claude.ts";

const DAY = Date.UTC(2026, 10, 29, 12);
const mk = (env: Record<string, string> = {}, kv: Kv = new MemoryKv(() => now), t = () => now): LlmGuard => ({ kv, env, now: t });
let now = DAY;
const msg = (input: number, output: number) => ({ model: "claude-opus-5-5", usage: { input_tokens: input, output_tokens: output } }) as never;

describe("call cap", () => {
  test("allows LLM_DAILY_CALLS calls, refuses the next one before it runs", async () => {
    now = DAY;
    const g = mk({ LLM_DAILY_CALLS: "2" });
    let ran = 0;
    const run = () => guarded(g, async () => (ran++, msg(1, 1)));
    await run();
    await run();
    await expect(run()).rejects.toThrow("daily LLM cap reached");
    expect(ran).toBe(2);
    await expect(run()).rejects.toBeInstanceOf(LlmCapError);
  });

  test("default is 40 calls a day; the count resets on the next UTC day", async () => {
    now = DAY;
    const g = mk();
    for (let i = 0; i < 40; i++) await reserveLlmCall(g);
    await expect(reserveLlmCall(g)).rejects.toThrow("daily LLM cap reached");
    now = DAY + 24 * 3600_000;
    await reserveLlmCall(g);
  });

  test("a bad env value falls back to the default; 0 blocks every call", async () => {
    now = DAY;
    await reserveLlmCall(mk({ LLM_DAILY_CALLS: "lots" }));
    await expect(reserveLlmCall(mk({ LLM_DAILY_CALLS: "0" }))).rejects.toBeInstanceOf(LlmCapError);
  });
});

describe("USD cap", () => {
  test("spend after a call counts; once over LLM_DAILY_USD the next call is refused", async () => {
    now = DAY;
    const g = mk({ LLM_DAILY_USD: "1" });
    // 100k in + 20k out at $4 / $20 per million = $0.40 + $0.40 = $0.80
    await guarded(g, async () => msg(100_000, 20_000));
    await guarded(g, async () => msg(100_000, 20_000)); // 0.80 < 1.00 when reserved: allowed, now 1.60
    let ran = false;
    await expect(guarded(g, async () => ((ran = true), msg(1, 1)))).rejects.toThrow(/daily LLM cap reached.*USD/);
    expect(ran).toBe(false);
  });

  test("estimateUsd prices tokens, cache and web searches; unknown models use the dearer default", () => {
    expect(estimateUsd("claude-opus-5-5", { input_tokens: 1_000_000, output_tokens: 1_000_000 })).toBeCloseTo(24);
    expect(estimateUsd("claude-opus-5-5", { input_tokens: 0, output_tokens: 0, server_tool_use: { web_search_requests: 3 } })).toBeCloseTo(0.03);
    expect(estimateUsd("claude-opus-5-5", { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 1_000_000 })).toBeCloseTo(0.4);
    expect(estimateUsd("mystery-model", { input_tokens: 1_000_000, output_tokens: 0 })).toBeGreaterThanOrEqual(estimateUsd("claude-sonnet-5-5", { input_tokens: 1_000_000, output_tokens: 0 }));
  });

  test("a counter write that fails after the call does not lose the answer", async () => {
    now = DAY;
    const kv = new MemoryKv(() => now);
    const g = mk({}, kv);
    kv.incrBy = async () => {
      throw new Error("down");
    };
    await recordLlmUsage(g, "claude-opus-5-5", { input_tokens: 1, output_tokens: 1 });
  });
});

describe("fails closed", () => {
  test("an unreachable KV refuses the call and never runs the provider", async () => {
    const kv = new MemoryKv();
    kv.incrBy = async () => {
      throw new Error("Storage error: 500");
    };
    kv.get = async () => {
      throw new Error("Storage error: 500");
    };
    let ran = false;
    await expect(guarded(mk({}, kv), async () => ((ran = true), msg(1, 1)))).rejects.toThrow(/daily LLM cap reached.*unreachable/);
    expect(ran).toBe(false);
  });
});

describe("runToJson", () => {
  const params = { model: "m", max_tokens: 1, messages: [{ role: "user", content: "x" }] } as never;
  const text = (t: string) => ({ content: [{ type: "text", text: t }], stop_reason: "end_turn", usage: {} }) as never;
  test("unparseable output is retried once, then fails with bad_output", async () => {
    let calls = 0;
    await expect(runToJson(async () => (calls++, text("nope")), params)).rejects.toMatchObject({ code: "bad_output" });
    expect(calls).toBe(2);
  });
  test("a good second answer is returned; a good first answer costs one call", async () => {
    const answers = [text("nope"), text('{"a":1}')];
    expect((await runToJson(async () => answers.shift()!, params)).raw).toEqual({ a: 1 });
    let calls = 0;
    await runToJson(async () => (calls++, text('{"a":1}')), params);
    expect(calls).toBe(1);
  });
});

describe("sdkStream", () => {
  test("over the cap it throws LlmCapError before any request is made", async () => {
    const { sdkStream } = await import("../src/research/claude.ts");
    const call = sdkStream("k", mk({ LLM_DAILY_CALLS: "0" }));
    await expect(call({ model: "m", max_tokens: 1, messages: [] } as never)).rejects.toBeInstanceOf(LlmCapError);
  });
});
