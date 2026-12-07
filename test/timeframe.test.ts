// Timeframe settings (src/timeframe.ts): "4h", "30 minutes", cron lines and the review cadence they drive.
import { describe, expect, test } from "bun:test";
import { cronSlots, describeCadence, formatTimeframe, lastSlot, longestGap, parseTimeframe, reviewCadence, reviewDue, tfEnv } from "../src/timeframe.ts";
import { readMaxAgeMin, rulesCfg } from "../src/desk/decider.ts";
import { inboxCfg } from "../src/desk/inbox-run.ts";

describe("parseTimeframe", () => {
  test.each([
    ["15m", 15], ["30m", 30], ["1h", 60], ["4h", 240], ["4H", 240], ["1d", 1440], ["1w", 10_080],
    ["15 minute", 15], ["30 minutes", 30], ["30 min", 30], ["1 hour", 60], ["4 hours", 240], ["4 hour", 240], ["2 days", 2880],
    ["1h30m", 90], ["1 hour 30 minutes", 90], ["1 hour and 30 minutes", 90], ["90", 90], ["1.5h", 90],
  ])("%s is %d min", (s, m) => expect(parseTimeframe(s)).toBe(m));
  test.each(["", "4x", "hours", "4h tomorrow", "-1h", "0", "0m", "soon"])("%s is not a timeframe", (s) => expect(parseTimeframe(s)).toBeNull());
  test("formats back the way it reads", () => {
    expect([15, 60, 240, 90, 1440, 10_080, 270].map(formatTimeframe)).toEqual(["15m", "1h", "4h", "1h30m", "1d", "1w", "4h30m"]);
  });
  test("tfEnv: the new name, then the old minutes, then the default; garbage warns and is skipped", () => {
    const warns: string[] = [];
    const w = (m: string) => warns.push(m);
    expect(tfEnv({ SETUP_HOLD: "30m", SETUP_HOLD_MINUTES: "5" }, ["SETUP_HOLD", "SETUP_HOLD_MINUTES"], 15, 1, 1440, w)).toBe(30);
    expect(tfEnv({ SETUP_HOLD_MINUTES: "5" }, ["SETUP_HOLD", "SETUP_HOLD_MINUTES"], 15, 1, 1440, w)).toBe(5);
    expect(tfEnv({ SETUP_HOLD: "whenever" }, ["SETUP_HOLD"], 15, 1, 1440, w)).toBe(15);
    expect(tfEnv({ SETUP_HOLD: "3d" }, ["SETUP_HOLD"], 15, 1, 1440, w)).toBe(1440);
    expect(warns).toHaveLength(1);
  });
});

describe("schedules", () => {
  test("cron lines give UTC slots; day fields must be *", () => {
    expect(cronSlots("5 1,3,5,7,9,13,17,21 * * *")).toEqual([65, 185, 305, 425, 545, 785, 1025, 1265]);
    expect(cronSlots("0 */6 * * *")).toEqual([0, 360, 720, 1080]);
    expect(cronSlots("0,30 9-10 * * *")).toEqual([540, 570, 600, 630]);
    expect(cronSlots("0 9 * * 1")).toBeNull();
    expect(cronSlots("every 4h")).toBeNull();
  });
  test("by default the review follows the scan schedule: 2h to 4h apart", () => {
    const c = reviewCadence({});
    expect(c).toMatchObject({ kind: "slots", slots: [65, 185, 305, 425, 545, 785, 1025, 1265] });
    expect(longestGap(c)).toBe(240);
    expect(describeCadence(c)).toBe("on the scan schedule (2h to 4h apart)");
  });
  test("SCAN_TIMES moves the default with it", () => {
    expect(longestGap(reviewCadence({ SCAN_TIMES: "00:05,12:05" }))).toBe(720);
  });
  test("a timeframe, a cron line, slots or off", () => {
    expect(reviewCadence({ SETUP_REVIEW_EVERY: "4h" })).toEqual({ kind: "every", min: 240 });
    expect(reviewCadence({ SETUP_REVIEW_EVERY: "30 minutes" })).toEqual({ kind: "every", min: 30 });
    expect(reviewCadence({ SETUP_REVIEW_EVERY: "5m" })).toEqual({ kind: "every", min: 15 });
    expect(reviewCadence({ SETUP_REVIEW_EVERY: "0 */4 * * *" })).toMatchObject({ kind: "slots", slots: [0, 240, 480, 720, 960, 1200] });
    expect(reviewCadence({ SETUP_REVIEW_EVERY: "08:00,20:00" })).toMatchObject({ kind: "slots", slots: [480, 1200] });
    expect(reviewCadence({ SETUP_REVIEW_EVERY: "off" })).toEqual({ kind: "off" });
    expect(reviewCadence({ SETUP_REVIEW_MINUTES: "60" })).toEqual({ kind: "every", min: 60 });
    expect(reviewCadence({ SETUP_REVIEW_EVERY: "nonsense" }, () => {})).toMatchObject({ kind: "slots" });
  });
  test("a slot wake is due once per slot", () => {
    const c = reviewCadence({});
    const day = Date.UTC(2026, 11, 7);
    const at = (h: number, m: number) => day + (h * 60 + m) * 60_000;
    expect(lastSlot(at(3, 0), (c as { slots: number[] }).slots)).toBe(at(1, 5));
    expect(lastSlot(at(0, 30), (c as { slots: number[] }).slots)).toBe(at(21, 5) - 86_400_000);
    expect(reviewDue(c, at(3, 0), null)).toBe(true);
    expect(reviewDue(c, at(3, 0), at(1, 10))).toBe(false);
    expect(reviewDue(c, at(3, 6), at(1, 10))).toBe(true);
    expect(reviewDue({ kind: "every", min: 240 }, at(4, 0), at(1, 0))).toBe(false);
    expect(reviewDue({ kind: "every", min: 240 }, at(5, 0), at(1, 0))).toBe(true);
    expect(reviewDue({ kind: "off" }, at(5, 0), null)).toBe(false);
  });
});

describe("the setup settings", () => {
  test("a read lasts until the next review, 30m to spare", () => {
    expect(readMaxAgeMin({})).toBe(270);
    expect(readMaxAgeMin({ SETUP_REVIEW_EVERY: "1h" })).toBe(90);
    expect(readMaxAgeMin({ SETUP_REVIEW_EVERY: "off" })).toBe(180);
    expect(readMaxAgeMin({ SETUP_READ_MAX_AGE: "2h" })).toBe(120);
    expect(readMaxAgeMin({ SETUP_READ_MAX_AGE_MIN: "45" })).toBe(45);
  });
  test("window, hold and context age take timeframes", () => {
    expect(inboxCfg({ SETUP_WINDOW: "12h" }).windowMin).toBe(720);
    expect(inboxCfg({}).windowMin).toBe(360);
    expect(rulesCfg({ SETUP_HOLD: "1h", SETUP_RULES_CONTEXT_MAX_AGE: "1d" })).toMatchObject({ holdMin: 60, contextMaxAgeMin: 1440 });
    expect(rulesCfg({})).toMatchObject({ holdMin: 15, contextMaxAgeMin: 240 });
  });
});
