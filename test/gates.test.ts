// The crowded-side gate (src/gates.ts): code decides from the trapped-side map, never from the model's line.
import { describe, expect, test } from "bun:test";
import { consensusBacked, crowdGate, crowdRead } from "../src/gates.ts";
import { flowAt } from "./fixtures/flow.ts";

const NOW = Date.UTC(2026, 11, 8, 12);
const M = 60_000;

describe("crowdGate with the idea's own line", () => {
  const why = "one line that says why it pays";
  test("passes the stance code reads, with or against, for both sides, breaking or not", () => {
    for (const side of ["long", "short"] as const) for (const crowd of ["long", "short", "none"] as const) for (const breaking of [false, true]) for (const stance of ["with", "against", "none"] as const) {
      if (crowd === "none" && breaking) continue;
      const is = crowd === "none" ? "none" : crowd === side ? "with" : "against";
      const g = crowdGate("BTC", side, flowAt("BTC", NOW, { crowd, breaking }), NOW, 120, { stance, why });
      expect([side, crowd, stance, g.ok, g.fresh]).toEqual([side, crowd, stance, stance === is, true]);
    }
  });
  test("an unknown crowd still refuses", () => {
    const claim = { stance: "none" as const, why };
    expect(crowdGate("BTC", "long", null, NOW, 120, claim).ok).toBe(false);
    expect(crowdGate("BTC", "long", flowAt("BTC", NOW - 121 * M), NOW, 120, claim).ok).toBe(false);
    expect(crowdGate("BTC", "long", { ...flowAt("BTC", NOW), crowdingSrc: [] }, NOW, 120, claim)).toMatchObject({ ok: false, reason: expect.stringContaining("no source") });
  });
});

describe("crowdGate", () => {
  test("no crowded side, or with the crowd: passes", () => {
    expect(crowdGate("BTC", "long", flowAt("BTC", NOW), NOW)).toMatchObject({ ok: true, fresh: true, reason: "no crowded side on BTC (crowding 0.1)" });
    expect(crowdGate("BTC", "long", flowAt("BTC", NOW, { crowd: "long" }), NOW)).toMatchObject({ ok: true, reason: "with the crowded longs on BTC" });
  });
  test("against the crowd: only while the trapped side breaks, with backed proof", () => {
    expect(crowdGate("BTC", "short", flowAt("BTC", NOW, { crowd: "long" }), NOW)).toMatchObject({ ok: false, fresh: true, reason: "against crowded longs on BTC (crowding 0.7), trapped side not breaking yet" });
    expect(crowdGate("BTC", "short", flowAt("BTC", NOW, { crowd: "long", breaking: true }), NOW)).toMatchObject({ ok: true, reason: expect.stringMatching(/^against crowded longs on BTC, breaking: funding flipped/) });
    // Breaking with proof that names no source: not enough.
    const unproven = { ...flowAt("BTC", NOW, { crowd: "long", breaking: true }), proof: [{ line: "felt like a flush", src: [] }] };
    expect(crowdGate("BTC", "short", unproven, NOW).ok).toBe(false);
  });
  test("an unknown crowd fails: no map, a stale one, one with no time, a crowded side with no backed reading", () => {
    expect(crowdGate("BTC", "long", null, NOW)).toMatchObject({ ok: false, fresh: false, reason: "no trapped-side map for BTC: the crowd is unknown" });
    expect(crowdGate("BTC", "long", flowAt("BTC", NOW - 121 * M), NOW)).toMatchObject({ ok: false, fresh: false, reason: expect.stringContaining("121m old (max 120m)") });
    expect(crowdGate("BTC", "long", flowAt("BTC", NOW - 121 * M), NOW, 180).ok).toBe(true);
    expect(crowdGate("BTC", "long", { ...flowAt("BTC", NOW), at: "" }, NOW)).toMatchObject({ ok: false, reason: expect.stringContaining("no reading time") });
    expect(crowdGate("BTC", "long", { ...flowAt("BTC", NOW, { crowd: "long" }), crowdingSrc: [] }, NOW)).toMatchObject({ ok: false, fresh: false, reason: expect.stringContaining("without a backed reading") });
  });
});

describe("the model's consensus against code's", () => {
  test("agrees, disagrees, or nothing to check against", () => {
    const crowd = crowdRead(flowAt("BTC", NOW, { crowd: "short" }), "long");
    expect(consensusBacked({ side: "short" }, crowd)).toBe(true);
    expect(consensusBacked({ side: "long" }, crowd)).toBe(false);
    expect(consensusBacked({ side: "none" }, crowdRead(flowAt("BTC", NOW), "long"))).toBe(true);
    expect(consensusBacked(null, crowd)).toBeNull();
    expect(consensusBacked({ side: "short" }, null)).toBeNull();
  });
});
