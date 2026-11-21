import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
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

describe("one schedule for the scan", () => {
  const root = new URL("../", import.meta.url);
  const vercel = JSON.parse(readFileSync(new URL("vercel.json", root), "utf8")) as { schedules?: Record<string, { schedule: string; path: string }> };
  const workflow = readFileSync(new URL(".github/workflows/scan.yml", root), "utf8");

  test("Vercel holds the four slots", () => {
    expect(vercel.schedules?.scan).toMatchObject({ schedule: "13 9,13,17,21 * * *", path: "/api/cron/scan" });
  });
  test("the Actions workflow has no schedule of its own, and still runs by hand", () => {
    const code = workflow.split("\n").filter((l) => !l.trim().startsWith("#")).join("\n");
    expect(code).not.toMatch(/^\s*schedule:/m);
    expect(code).not.toMatch(/cron:/);
    expect(code).toMatch(/^\s*workflow_dispatch:/m);
  });
});

describe("session-end schedule", () => {
  const vercel = JSON.parse(readFileSync(new URL("../vercel.json", import.meta.url), "utf8")) as { schedules: Record<string, { schedule: string }> };
  const [minute, ...rest] = vercel.schedules["session-end"]!.schedule.split(" ");
  const ticks = minute!.split(",").map(Number);

  // The sweep (src/core/propr.ts) acts only between SESSION_END and local midnight, so the day's last tick decides which
  // session ends are ever seen: hourly at :07 missed every SESSION_END after 23:07 and ran up to an hour late.
  test("every hour, at most 5 minutes after any session end, last tick at :55 or later", () => {
    expect(rest).toEqual(["*", "*", "*", "*"]);
    expect(ticks.every((t) => Number.isInteger(t) && t >= 0 && t <= 59)).toBe(true);
    for (let m = 0; m < 60; m++) {
      const wait = Math.min(...ticks.map((t) => (t - m + 60) % 60));
      expect(wait).toBeLessThanOrEqual(5);
    }
    expect(Math.max(...ticks)).toBeGreaterThanOrEqual(55);
    expect(ticks).not.toContain(0);
  });
});
