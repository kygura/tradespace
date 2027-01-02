// The plan first, the API key only when the plan says no, and never past the day's cap.
import { describe, expect, test } from "bun:test";
import { MemoryKv } from "../src/journal/store.ts";
import { fallbackOf, planRefused, startFallback, type Run } from "../src/watch/fallback.ts";

const ENV = { ROUTINE_FALLBACK_API_KEY: "k", ROUTINE_FALLBACK_DAILY_USD: "3", ROUTINE_FALLBACK_UID: "1000", AGENT_KEY: "a".repeat(32) };
const NOW = Date.parse("2030-01-01T00:00:00Z");
const settle = () => new Promise((r) => setTimeout(r, 5));

describe("the API fallback", () => {
  test("only a refusal of the plan runs it", () => {
    for (const r of ["failed (429 rate_limit_error)", "failed (529 overloaded)"]) expect(planRefused(r)).toBe(true);
    for (const r of ["sent", "timed out (x)", "failed (400 routine_paused)", "failed (401)", "failed (fetch failed)"]) expect(planRefused(r)).toBe(false);
  });

  test("is off without the key, the cap or its own user", () => {
    expect(fallbackOf(ENV)).not.toBeNull();
    for (const k of Object.keys(ENV)) expect(fallbackOf({ ...ENV, [k]: "" })).toBeNull();
    expect(fallbackOf({ ...ENV, ROUTINE_FALLBACK_UID: "0" })).toBeNull();
  });

  test("never passes the day's cap, and keeps all of it when the cost is unknown", async () => {
    const kv = new MemoryKv();
    const caps: number[] = [];
    const costing = (usd: number | null): Run => async (_f, _e, _t, cap) => (caps.push(cap), usd);
    expect(await startFallback(kv, ENV, "x", NOW, costing(1))).toStartWith("sent");
    await settle();
    expect(await startFallback(kv, ENV, "x", NOW, costing(null))).toStartWith("sent");
    await settle();
    expect(await startFallback(kv, ENV, "x", NOW, costing(1))).toContain("used up");
    expect(caps).toEqual([3, 2]);
  });
});
