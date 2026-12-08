// The desk's extra wakes (src/desk/wakes.ts, ported from propr-desk's regime, soft debounce, tune and session react) and
// how the loop gates them (gateTriggers in loop.ts). Pure.
import { describe, expect, test } from "bun:test";
import { gateTriggers, type Trigger } from "../src/desk/loop.ts";
import type { Level } from "../src/desk/levels.ts";
import { createSoftGate, deskWakes, dueSessionReacts, levelApproaches, planTune, regimeOf, tuneStore, wakeTuning, type WakeTuning } from "../src/desk/wakes.ts";
import type { WindowsNow } from "../src/intel/windows.ts";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const MIN = 60_000;
const NYSE_OPEN = Date.UTC(2026, 11, 8, 14, 30); // a Tuesday, EST
const quietW: WindowsNow = { now: "", state: "quiet", active: [], next: [], blackout: null, open: [], weekend: false, lines: [] };
const outlierW = (coin: string): WindowsNow => ({ ...quietW, state: "outlier", active: [{ kind: "outlier", coin, key: `o-${coin}`, text: "outlier" } as never] });
const sessionW: WindowsNow = { ...quietW, state: "session", active: [{ kind: "session", key: "nyse-open", text: "NYSE open" } as never] };
const TUNE: WakeTuning = { moveAtr: 1.5, approachAtr: 0.5, nearAtr: 0.3, softPersist: 1, softCooldownMin: 30, maxIdleMin: 240, sessionPostMin: 30 };
const soft = (key: string, coin?: string): Trigger => ({ tier: "soft", kind: "move", key, reason: key, coin });

describe("regime", () => {
  test("quiet with no window and nothing held, active when held", () => {
    expect(regimeOf("BTC", quietW, new Set())).toBe("quiet");
    expect(regimeOf("BTC", quietW, new Set(["BTC"]))).toBe("active");
  });
  test("an outlier window only wakes its own coin; a session window wakes every coin", () => {
    expect(regimeOf("ETH", outlierW("BTC"), new Set())).toBe("quiet");
    expect(regimeOf("BTC", outlierW("BTC"), new Set())).toBe("active");
    expect(regimeOf("ETH", sessionW, new Set())).toBe("active");
  });
});

describe("thesis level approaches", () => {
  const levels: Level[] = [{ coin: "BTC", px: 92_000, source: "thesis", label: "range high" }];
  test("fires once within approachAtr x ATR, re-arms at 3x that distance", () => {
    const armed = new Set<string>();
    const at = (mid: number) => levelApproaches({ levels, mids: { BTC: mid }, atr: { BTC: 400 }, approachAtr: 0.5, armed });
    expect(at(91_000)).toEqual([]);
    expect(at(91_850).map((x) => x.key)).toEqual(["level:BTC:92000"]);
    expect(at(91_900)).toEqual([]); // still armed
    expect(at(91_500)).toEqual([]); // 1.25 ATR: inside 3x, stays armed
    at(91_000); // 2.5 ATR: past 3 x 0.5, re-armed
    expect(at(91_850)).toHaveLength(1);
  });
  test("no ATR, no wake", () => {
    expect(levelApproaches({ levels, mids: { BTC: 92_000 }, atr: {}, approachAtr: 0.5, armed: new Set() })).toEqual([]);
  });
});

describe("session react", () => {
  test("NYSE open reacts at T+30m, once, and not before or an hour later", () => {
    expect(dueSessionReacts(NYSE_OPEN + 10 * MIN, 30, {}).some((x) => x.key.startsWith("session:nyse-open"))).toBe(false);
    const due = dueSessionReacts(NYSE_OPEN + 31 * MIN, 30, {}).filter((x) => x.key.startsWith("session:nyse-open"));
    expect(due).toHaveLength(1);
    expect(due[0]!.reason).toContain("1.78x");
    expect(dueSessionReacts(NYSE_OPEN + 31 * MIN, 30, { [due[0]!.key]: 1 }).some((x) => x.key === due[0]!.key)).toBe(false);
    expect(dueSessionReacts(NYSE_OPEN + 95 * MIN, 30, {}).some((x) => x.key.startsWith("session:nyse-open"))).toBe(false);
  });
});

describe("soft gate", () => {
  test("persist: a key fires on its Nth consecutive wake, then cools down", () => {
    const g = createSoftGate(), cfg = { softPersist: 2, softCooldownMin: 30 };
    expect(g.evaluate([{ key: "a", reason: "a" }], 0, cfg).fire).toEqual([]);
    expect(g.evaluate([{ key: "a", reason: "a" }], MIN, cfg).fire.map((x) => x.key)).toEqual(["a"]);
    expect(g.evaluate([{ key: "a", reason: "a" }], 2 * MIN, cfg).fire).toEqual([]);
    expect(g.evaluate([{ key: "a", reason: "a" }], 32 * MIN, cfg).fire.map((x) => x.key)).toEqual(["a"]);
  });
  test("two keys at once fire together without waiting", () => {
    const g = createSoftGate();
    expect(g.evaluate([{ key: "a", reason: "a" }, { key: "b", reason: "b" }], 0, { softPersist: 3, softCooldownMin: 30 }).fire).toHaveLength(2);
  });
  test("gateTriggers: hard passes, soft on a quiet unheld coin is dropped, the rest are debounced", () => {
    const g = createSoftGate();
    const hard: Trigger = { tier: "hard", kind: "bigmove", key: "h", reason: "h", coin: "ETH" };
    const out = gateTriggers([hard, soft("m:ETH", "ETH"), soft("m:BTC", "BTC")], { quiet: new Set(["ETH", "BTC"]), held: new Set(["BTC"]), gate: g, now: 0, tuning: TUNE });
    expect(out.map((x) => x.key)).toEqual(["h", "m:BTC"]);
  });
});

describe("deskWakes", () => {
  test("marks quiet coins and adds level and session wakes", () => {
    const w = deskWakes({ now: NYSE_OPEN + 31 * MIN, windows: quietW, held: new Set(["SOL"]), levels: [{ coin: "BTC", px: 92_000, source: "thesis" }], mids: { BTC: 91_900, SOL: 130 }, atr: { BTC: 400 }, tuning: TUNE, armed: new Set(), seen: {} });
    expect([...w.quiet]).toEqual(["BTC"]);
    expect(w.extra.map((x) => x.kind).sort()).toEqual(["level", "session"]);
    expect(w.extra.find((x) => x.kind === "level")!.coin).toBe("BTC");
  });
});

describe("tune", () => {
  test("env timeframes, clamped", () => {
    const t = wakeTuning({ DESK_SOFT_COOLDOWN: "2h", DESK_SESSION_REACT_AFTER: "5m", DESK_APPROACH_ATR: "9" }, { moveAtr: 1.5, nearAtr: 0.3, maxIdleMin: 240 });
    expect(t.softCooldownMin).toBe(120);
    expect(t.sessionPostMin).toBe(15);
    expect(t.approachAtr).toBe(1.5);
  });
  test("only wake keys, inside bounds, with a reason, while active, twice a day", () => {
    expect(() => planTune({ moveAtr: 2, reason: "x" }, TUNE, { usedToday: 0, anyActive: false })).toThrow(/active regime/);
    expect(() => planTune({ moveAtr: 2 }, TUNE, { usedToday: 0, anyActive: true })).toThrow(/reason/);
    expect(() => planTune({ riskPct: 2, reason: "x" }, TUNE, { usedToday: 0, anyActive: true })).toThrow(/cannot tune riskPct/);
    expect(() => planTune({ moveAtr: 9, reason: "x" }, TUNE, { usedToday: 0, anyActive: true })).toThrow(/between/);
    expect(() => planTune({ moveAtr: 2, reason: "x" }, TUNE, { usedToday: 2, anyActive: true })).toThrow(/already tuned/);
    const p = planTune({ moveAtr: 2, softCooldownMin: "1h", reason: "FOMC week" }, TUNE, { usedToday: 0, anyActive: true });
    expect(p.patch).toEqual({ moveAtr: 2, softCooldownMin: 60 });
    expect(p.line).toContain("softCooldownMin 30m -> 1h");
  });
  test("the store persists the values and counts per UTC day", () => {
    let now = Date.UTC(2026, 11, 8, 10);
    const file = join(mkdtempSync(join(tmpdir(), "tune-")), "t.json");
    const s = tuneStore(file, () => now);
    s.record({ moveAtr: 2 }, "x");
    expect(s.usedToday()).toBe(1);
    expect(tuneStore(file, () => now).apply(TUNE).moveAtr).toBe(2);
    now += 24 * 3_600_000;
    expect(tuneStore(file, () => now).usedToday()).toBe(0);
  });
});
