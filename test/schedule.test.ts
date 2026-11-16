import { describe, expect, test } from "bun:test";
import { DEFAULT_SCAN_TIMES, filesToPrune, nextRun, parseArgs, parseTimes } from "../src/schedule.ts";

const at = (iso: string) => Date.parse(iso);

describe("parseTimes", () => {
  test("default slots match the old Actions cron", () => {
    expect(parseTimes(DEFAULT_SCAN_TIMES)).toEqual([9 * 60 + 13, 13 * 60 + 13, 17 * 60 + 13, 21 * 60 + 13]);
  });
  test("sorts, dedupes and trims", () => {
    expect(parseTimes(" 21:13, 9:13,09:13 ,")).toEqual([553, 1273]);
  });
  test("rejects bad input", () => {
    expect(() => parseTimes("25:00")).toThrow();
    expect(() => parseTimes("9.13")).toThrow();
    expect(() => parseTimes(" , ")).toThrow();
  });
});

describe("nextRun", () => {
  const slots = parseTimes(DEFAULT_SCAN_TIMES);
  test("later the same day", () => {
    expect(nextRun(at("2026-11-16T10:00:00Z"), slots)).toBe(at("2026-11-16T13:13:00Z"));
  });
  test("exactly on a slot moves to the next one", () => {
    expect(nextRun(at("2026-11-16T13:13:00Z"), slots)).toBe(at("2026-11-16T17:13:00Z"));
  });
  test("after the last slot rolls to tomorrow", () => {
    expect(nextRun(at("2026-11-16T22:00:00Z"), slots)).toBe(at("2026-11-17T09:13:00Z"));
  });
  test("across a month end", () => {
    expect(nextRun(at("2026-11-30T23:59:00Z"), slots)).toBe(at("2026-12-01T09:13:00Z"));
  });
});

describe("parseArgs and filesToPrune", () => {
  test("splits flags", () => {
    expect(parseArgs("  --notify   --execute --publish ")).toEqual(["--notify", "--execute", "--publish"]);
  });
  test("keeps latest.json and the newest reports", () => {
    const names = ["latest.json", "2026-11-14T09-13-00-000Z.json", "2026-11-16T09-13-00-000Z.json", "2026-11-15T09-13-00-000Z.json", "notes.txt"];
    expect(filesToPrune(names, 2)).toEqual(["2026-11-14T09-13-00-000Z.json"]);
    expect(filesToPrune(names, 10)).toEqual([]);
  });
});
