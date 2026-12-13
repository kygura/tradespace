// The number check ported from hypertrade (src/numbers-check.ts) and its use on a setup read (src/desk/inbox.ts): a
// number the server holds passes within rounding, an invented one is recorded as unbacked, the line is kept.
import { describe, expect, test } from "bun:test";
import { checkLines, extractNumbers, isAdvice, lineVerdict, numbersBacked, payloadNumbers, unbackedNumbers } from "../src/numbers-check.ts";
import { newSetup, readPayload, readSetupWrite } from "../src/desk/inbox.ts";
import { flowAt } from "./fixtures/flow.ts";

const NOW = Date.UTC(2026, 11, 7, 3);

describe("extract and match", () => {
  test("scales, separators and percent are read; dates, times, windows and identifiers are not numbers", () => {
    expect(extractNumbers("OI $1.2B, stop 97.2k, funding 0.01%, 98,500").map((t) => t.value)).toEqual([1.2e9, 97_200, 0.01, 98_500]);
    expect(extractNumbers("on Dec 7 at 14:00 UTC, 2026-12-07, the 4h close, 24h, EIP-1967, 2FA")).toEqual([]);
  });
  test("rounding: one unit of the last printed decimal or 0.5 % relative", () => {
    const p = payloadNumbers({ stop: 97_234.5, crowding: 0.7234, oi: 1_234_567_890 });
    expect(numbersBacked("stop at 97.2k", p)).toBe(true);
    expect(numbersBacked("stop near 97,234", p)).toBe(true);
    expect(numbersBacked("OI $1.23B", p)).toBe(true);
    expect(numbersBacked("stop at 96.5k", p)).toBe(false);
  });
  test("a percent matches a fraction × 100 (crowding 0.72 backs 72%), never a bare number", () => {
    const p = payloadNumbers({ crowding: 0.7234, funding: 0.0001 });
    expect(numbersBacked("crowding 72%", p)).toBe(true);
    expect(numbersBacked("funding 0.01%", p)).toBe(true);
    expect(numbersBacked("crowding 72", p)).toBe(false);
  });
  test("numbers inside payload strings count; ids, timestamps and urls do not", () => {
    const p = payloadNumbers({ id: "S12345", at: "2026-12-07T03:00:00Z", url: "https://x.com/77", evidence: ["funding flipped: +80% APR, -4% now"] });
    expect(numbersBacked("funding was 80% APR", p)).toBe(true);
    expect(numbersBacked("12345", p)).toBe(false);
    expect(numbersBacked("77", p)).toBe(false);
  });
  test("the advice check is ported as hypertrade has it", () => {
    expect(isAdvice("Buy BTC here")).toBe(true);
    expect(isAdvice("buy pressure faded after the flush")).toBe(false);
    expect(lineVerdict("funding 9%", payloadNumbers({ f: 9 }))).toBeNull();
    expect(lineVerdict("funding 11%", payloadNumbers({ f: 9 }))).toBe("numbers");
  });
  test("checkLines returns only the lines with an unbacked number, with the numbers as printed", () => {
    expect(checkLines([{ line: "a", text: "stop 98,500" }, { line: "b", text: "OI up 14% to $2.1B" }, { line: "c", text: null }], { stop: 98_500 })).toEqual([{ line: "b", numbers: ["14%", "2.1B"] }]);
    expect(unbackedNumbers("no numbers here", [])).toEqual([]);
  });
});

describe("on a setup read", () => {
  const PLAN = { coin: "btc", side: "long", entries: [99_500], stop: 98_500, targets: [102_500], rationale: "range low reclaim", accounts: [] as string[] };
  const mk = () => newSetup(PLAN, { now: NOW, by: "you", taken: new Set() });
  const READ = { id: "X", verdict: "go", bias: "long", confidence: 0.8, size_mult: 1, sources: [] as string[] };

  test("lines citing the setup's levels, what code derives from them and the map pass; invented numbers are recorded, not dropped", () => {
    const s = readSetupWrite(
      mk(),
      {
        ...READ,
        thesis: "reclaim of 99.5k with the stop under 98,500 and TP1 at 102.5k pays 3R",
        invalidation: "a 4h close under 98.5k",
        evidence: ["stop is 1.01% under the entry", "map crowding 70%, funding 60% APR on the longs", "OI up 14% to $2.1B in a day"],
        consensus: { side: "long", evidence: "funding 60% APR" },
      },
      { now: NOW, by: "routine", forced: flowAt("BTC", NOW, { crowd: "long" }) },
    );
    expect(s.read!.evidence).toHaveLength(3);
    expect(s.read!.unbacked).toEqual([{ line: "evidence 3", numbers: ["14%", "2.1B"] }]);
    expect(s.events.at(-1)!.what).toContain("1 line(s) with an unbacked number");
  });
  test("without the map, a figure only the map holds shows as unbacked", () => {
    const s = readSetupWrite(mk(), { ...READ, thesis: "longs crowded at 70%", evidence: [] }, { now: NOW, by: "routine", forced: null });
    expect(s.read!.unbacked).toEqual([{ line: "thesis", numbers: ["70%"] }]);
  });
  test("an all-backed read stores an empty list", () => {
    const s = readSetupWrite(mk(), { ...READ, thesis: "entry 99,500, stop 98,500", evidence: [] }, { now: NOW, by: "routine" });
    expect(s.read!.unbacked).toEqual([]);
  });
  test("the payload holds the setup's levels and the derived distances", () => {
    const p = payloadNumbers(readPayload(mk(), null, { confidence: 0.8, sizeMult: 1, pTarget: 0.55 }));
    for (const n of [99_500, 98_500, 102_500, 3, 0.55]) expect(p.some((x) => Math.abs(x - n) < 1e-6)).toBe(true);
  });
});
