import { describe, expect, test } from "bun:test";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { flowEventRead } from "../src/flow-events.ts";
import { buildIdeas, flowEventIdeas } from "../src/setups.ts";
import { detectSignals } from "../src/signals.ts";
import type { Bar, Features, OiPoint } from "../src/types.ts";

const H = 3_600_000;
const NOW = Date.UTC(2026, 11, 20, 0);

/** 45 days of hourly bars ending at NOW with a small deterministic wobble; `last` reshapes chosen bars. */
function bars(last?: (i: number, b: Bar, n: number) => Bar): Bar[] {
  const n = 45 * 24;
  const out: Bar[] = [];
  let o = 100;
  for (let i = 0; i < n; i++) {
    const c = 100 * (1 + 0.004 * Math.sin(i * 1.7) + 0.002 * Math.cos(i * 0.31));
    let b: Bar = { t: NOW - (n - i) * H, o, h: Math.max(o, c) * 1.001, l: Math.min(o, c) * 0.999, c, v: 1000 };
    if (last) b = last(i, b, n);
    out.push(b);
    o = b.c;
  }
  return out;
}

/** Hourly OI points ending at NOW: flat at 1000, or `tail(hoursBeforeNow)` where it gives a value. */
function oi(tail?: (h: number) => number | null): OiPoint[] {
  const out: OiPoint[] = [];
  for (let h = 7 * 24; h >= 0; h--) out.push({ t: NOW - h * H, oi: tail?.(h) ?? 1000 });
  return out;
}

const hour = (dir: 1 | -1, k = 1, v = 9000) => bars((i, b, n) => (i === n - k ? { ...b, c: b.o * (1 + dir * 0.06), h: b.o * (dir > 0 ? 1.065 : 1.001), l: b.o * (dir > 0 ? 0.999 : 0.935), v } : b));

function feats(bs: Bar[], points: OiPoint[] | null): Features {
  const mark = bs.at(-1)!.c;
  return {
    mark, ret4hPct: null, ret24hPct: null, ret4hZ: null, ret24hZ: null, rangeZ: null, range72h: null,
    hi24h: Math.max(...bs.slice(-24).map((b) => b.h)), lo24h: Math.min(...bs.slice(-24).map((b) => b.l)),
    atr1h: 0.3, fundingApr: 10, fundingZ: 0, fundingSpreadApr: null, fundingSpreadZ: null, oiChg4h: null, oiChg24h: null, oiChg4hZ: null, oiChg24hZ: null,
    oiSource: null, regime: null, dayVolumeUsd: 5e7, oiUsd: 5e7, flowEvents: flowEventRead(bs, points, NOW),
  };
}

describe("flowEventRead", () => {
  test("the largest hour of 30 days on top volume with OI staying is a climax, up or down alike", () => {
    const up = flowEventRead(hour(1), oi(), NOW).climax!;
    const down = flowEventRead(hour(-1), oi(), NOW).climax!;
    expect([up.side, down.side]).toEqual(["long", "short"]);
    expect(Math.abs(up.z + down.z)).toBeLessThan(1);
    expect(up.volumeX).toBe(9);
  });

  test("not one when OI left unusually fast in that hour, on ordinary volume, or without OI", () => {
    for (const dir of [1, -1] as const) {
      expect(flowEventRead(hour(dir), oi((h) => (h === 0 ? 970 : 1000)), NOW).climax).toBeNull();
      expect(flowEventRead(hour(dir, 1, 900), oi(), NOW).climax).toBeNull();
      expect(flowEventRead(hour(dir), null, NOW).climax).toBeNull();
    }
  });

  test("the cut is the coin's own: the same 6% hour is nothing for a coin that had a larger one", () => {
    const wild = bars((i, b, n) => (i === n - 200 ? { ...b, c: b.o * 0.9, l: b.o * 0.89 } : i === n - 1 ? { ...b, c: b.o * 1.06, h: b.o * 1.065, v: 9000 } : b));
    expect(flowEventRead(wild, oi(), NOW).climax).toBeNull();
  });

  test("a climax up to 4 closed hours back is still read; older is not", () => {
    expect(flowEventRead(hour(1, 4), oi(), NOW).climax).not.toBeNull();
    expect(flowEventRead(hour(1, 6), oi(), NOW).climax).toBeNull();
  });
});

describe("flow-event ideas", () => {
  test("one idea with the move, mirrored: stop beyond the far 24h extreme, target the coin's own 72h run", () => {
    for (const dir of [1, -1] as const) {
      const f = feats(hour(dir), oi());
      const ideas = flowEventIdeas("BTC", f, detectSignals(f, DEFAULT_CONFIG, null));
      expect(ideas.map((i) => [i.setup, i.side, i.tf])).toEqual([["climax_follow", dir > 0 ? "long" : "short", "1h trigger, 72h hold"]]);
      const i = ideas[0]!;
      if (dir > 0) expect(i.stop).toBeLessThan(f.lo24h!);
      else expect(i.stop).toBeGreaterThan(f.hi24h!);
      expect(i.target).toBeCloseTo(f.mark * (1 + dir * f.flowEvents!.climax!.run72h), 3);
      expect(i.signals.every((s) => s.kind === "flow_event")).toBe(true);
    }
  });

  test("the event's signal does not lift the stretch setups", () => {
    const f = feats(hour(1), oi());
    const ideas = buildIdeas("BTC", f, detectSignals(f, DEFAULT_CONFIG, null), DEFAULT_CONFIG);
    expect(ideas.filter((i) => i.setup === "climax_follow")).toHaveLength(1);
    for (const i of ideas.filter((i) => i.setup !== "climax_follow")) expect(i.signals.some((s) => s.kind === "flow_event")).toBe(false);
  });
});
