import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { DEFAULT_SCAN_TIMES, filesToPrune, nextRun, parseArgs, parseTimes } from "../src/schedule.ts";

const at = (iso: string) => Date.parse(iso);

describe("parseTimes", () => {
  test("default slots: every 2 hours overnight, every 4 by day", () => {
    expect(parseTimes(DEFAULT_SCAN_TIMES)).toEqual([1, 3, 5, 7, 9, 13, 17, 21].map((h) => h * 60 + 5));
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
    expect(nextRun(at("2026-11-16T10:00:00Z"), slots)).toBe(at("2026-11-16T13:05:00Z"));
  });
  test("exactly on a slot moves to the next one", () => {
    expect(nextRun(at("2026-11-16T13:05:00Z"), slots)).toBe(at("2026-11-16T17:05:00Z"));
  });
  test("overnight slots come every 2 hours", () => {
    expect(nextRun(at("2026-11-16T03:05:00Z"), slots)).toBe(at("2026-11-16T05:05:00Z"));
    expect(nextRun(at("2026-11-16T08:00:00Z"), slots)).toBe(at("2026-11-16T09:05:00Z"));
  });
  test("after the last slot rolls to tomorrow", () => {
    expect(nextRun(at("2026-11-16T22:00:00Z"), slots)).toBe(at("2026-11-17T01:05:00Z"));
  });
  test("across a month end", () => {
    expect(nextRun(at("2026-11-30T23:59:00Z"), slots)).toBe(at("2026-12-01T01:05:00Z"));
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

  test("Vercel holds the eight slots", () => {
    expect(vercel.schedules?.scan).toMatchObject({ schedule: "5 1,3,5,7,9,13,17,21 * * *", path: "/api/cron/scan" });
  });
  test("the server scheduler's default slots match Vercel's", () => {
    const [min = "", hours = ""] = vercel.schedules!.scan!.schedule.split(" ");
    const cron = hours.split(",").map((h) => Number(h) * 60 + Number(min));
    expect(parseTimes(DEFAULT_SCAN_TIMES)).toEqual(cron);
  });
  test("the Actions workflow has no schedule of its own, and still runs by hand", () => {
    const code = workflow.split("\n").filter((l) => !l.trim().startsWith("#")).join("\n");
    expect(code).not.toMatch(/^\s*schedule:/m);
    expect(code).not.toMatch(/cron:/);
    expect(code).toMatch(/^\s*workflow_dispatch:/m);
  });
});
