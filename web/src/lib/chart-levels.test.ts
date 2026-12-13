import { describe, expect, test } from "bun:test";
import { assembleLevels } from "../../../src/desk/chart-levels.ts";
import type { ManualSetup } from "../../../src/desk/inbox.ts";
import { contextLines, entryLines, levelTitle, pickSetup, setupChip, setupLines, type ChartLevel } from "./chart-levels";

const NOW = Date.parse("2026-12-13T12:00:00Z");
const at = new Date(NOW - 3_600_000).toISOString();
const s = (src: string) => ({ source: src, venue: "tradespace", at, raw: 1 });
const lv = (over: Partial<ChartLevel>): ChartLevel => ({ kind: "entry", price: 100, side: "long", label: "entry", tag: "inbox", src: s("x"), ...over });
const cl = (lo: number, hi: number, usd: number) => ({ priceLo: lo, priceHi: hi, distancePct: 1, notionalUsd: usd });

describe("levelTitle", () => {
  test("every title names its source; setups read Entry n, Stop, TP n, Fill", () => {
    expect(levelTitle(lv({ label: "entry 2" }))).toBe("Entry 2 · inbox");
    expect(levelTitle(lv({ label: "entry", tag: "setups log" }))).toBe("Entry · setups log");
    expect(levelTitle(lv({ label: "filled entry" }))).toBe("Fill · inbox");
    expect(levelTitle(lv({ kind: "stop", label: "stop" }))).toBe("Stop · inbox");
    expect(levelTitle(lv({ kind: "tp", label: "take-profit 1" }))).toBe("TP 1 · inbox");
    expect(levelTitle(lv({ kind: "tp", label: "take-profit" }))).toBe("TP · inbox");
  });
  test("clusters carry the side forced out, the size, and estimated ones a tilde", () => {
    expect(levelTitle(lv({ kind: "liq", side: "long", label: "nearest long liquidations", tag: "measured", sizeUsd: 4_200_000 }))).toBe("Liq longs $4.2M · measured");
    expect(levelTitle(lv({ kind: "liq", side: "short", label: "short liquidations", tag: "estimated", sizeUsd: 850_000 }))).toBe("Liq shorts ~$850.0K · estimated");
    expect(levelTitle(lv({ kind: "stops", side: "short", label: "biggest short stops", tag: "stop map", sizeUsd: 1_500_000 }))).toBe("Stops shorts $1.5M · stop map");
    expect(levelTitle(lv({ kind: "liq", side: "long", label: "long liquidations", tag: "estimated" }))).toBe("Liq longs · estimated");
  });
});

describe("lines from the levels view", () => {
  const inbox = [{ id: "A1", createdAt: at, updatedAt: at, state: "armed", accounts: [], coin: "BTC", side: "short", orderType: "limit", entries: [101, 103], stop: 106, targets: [92], expiresAt: null, rationale: "r", fill: null }] as unknown as ManualSetup[];
  const view = assembleLevels({
    coin: "BTC",
    now: NOW,
    inbox,
    log: [],
    stops: { coins: [{ coin: "BTC", at, coverage: 0.05, wallets: 10, long: cl(97, 97.25, 1e6), biggestLong: null, short: null, biggestShort: null }], liq: [{ coin: "BTC", at, coverage: 0.3, positions: 50, long: cl(94, 94.25, 4e6), biggestLong: null, short: null, biggestShort: null }] },
    forced: null,
  });

  test("context is the liquidation and stop clusters; a setup's lines are its own", () => {
    expect(contextLines(view).map((l) => [l.kind, l.label])).toEqual([["liq", "Liq longs $4.0M · measured"], ["stops", "Stops longs $1.0M · stop map"]]);
    expect(setupLines(view, "inbox:A1").map((l) => [l.kind, l.price, l.label])).toEqual([["entry", 101, "Entry 1 · inbox"], ["entry", 103, "Entry 2 · inbox"], ["stop", 106, "Stop · inbox"], ["tp", 92, "TP · inbox"]]);
    expect(setupLines(view, null)).toEqual([]);
    expect(contextLines(null)).toEqual([]);
  });

  test("the picker opens on the picked setup while it is listed, else the first; its chip names side, entry and source", () => {
    expect(pickSetup(view, "inbox:A1")).toBe("inbox:A1");
    expect(pickSetup(view, "log:gone")).toBe("inbox:A1");
    expect(pickSetup({ ...view, setups: [] }, "inbox:A1")).toBeNull();
    expect(setupChip(view.setups[0]!, view)).toBe("Short 101 · inbox armed");
  });

  test("a setups-log card draws its entry, stop and each take-profit, labelled setups log", () => {
    expect(entryLines({ entry: 100, stop: 95, targets: [110, 120] }).map((l) => [l.kind, l.price, l.label])).toEqual([
      ["entry", 100, "Entry · setups log"],
      ["stop", 95, "Stop · setups log"],
      ["tp", 110, "TP 1 · setups log"],
      ["tp", 120, "TP 2 · setups log"],
    ]);
    expect(entryLines({ entry: 0, stop: Number.NaN, targets: [] })).toEqual([]);
  });
});
