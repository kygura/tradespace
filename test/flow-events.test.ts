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

const upHour = (k: number, v = 9000) => bars((i, b, n) => (i === n - k ? { ...b, c: b.o * 1.06, h: b.o * 1.065, v } : b));
const climaxBars = () => upHour(1);

function feats(bs: Bar[], points: OiPoint[] | null): Features {
  const mark = bs.at(-1)!.c;
  return {
    mark, ret4hPct: null, ret24hPct: null, ret4hZ: null, ret24hZ: null, rangeZ: null, range72h: null,
    hi24h: Math.max(...bs.slice(-24).map((b) => b.h)), lo24h: Math.min(...bs.slice(-24).map((b) => b.l)),
    atr1h: 0.3, fundingApr: 10, fundingZ: 0, fundingSpreadApr: null, oiChg4h: null, oiChg24h: null, oiChg4hZ: null,
    oiSource: null, regime: null, dayVolumeUsd: 5e7, oiUsd: 5e7, flowEvents: flowEventRead(bs, points, NOW),
  };
}

describe("flowEventRead", () => {
  test("a 4+ sigma up hour on 6x volume with OI holding is a climax", () => {
    const r = flowEventRead(climaxBars(), oi(), NOW);
    expect(r.climax?.kind).toBe("climax");
    expect(r.climax!.z).toBeGreaterThanOrEqual(4);
    expect(r.climax!.volumeX).toBeGreaterThanOrEqual(6);
  });

  test("no climax when OI fell 2% or more in that hour (a cascade, not a climax)", () => {
    expect(flowEventRead(climaxBars(), oi((h) => (h === 0 ? 970 : 1000)), NOW).climax).toBeNull();
  });

  test("no climax without volume, without OI, or on a down hour", () => {
    expect(flowEventRead(upHour(1, 2000), oi(), NOW).climax).toBeNull();
    expect(flowEventRead(climaxBars(), null, NOW).climax).toBeNull();
    const down = bars((i, b, n) => (i === n - 1 ? { ...b, c: b.o * 0.94, l: b.o * 0.935, v: 9000 } : b));
    expect(flowEventRead(down, oi(), NOW).climax).toBeNull();
  });

  test("a climax up to 4 closed hours back is still read; older is not", () => {
    expect(flowEventRead(upHour(4), oi(), NOW).climax).not.toBeNull();
    expect(flowEventRead(upHour(6), oi(), NOW).climax).toBeNull();
  });

  test("OI down 12% over 24h on a falling price is a flush; on a rising price, or at 10%, it is not", () => {
    const falling = bars((i, b, n) => (i >= n - 24 ? { ...b, c: b.c * (1 - 0.002 * (i - (n - 24))), l: b.l * 0.99 } : b));
    const wipe = oi((h) => (h <= 2 ? 870 : 1000));
    expect(flowEventRead(falling, wipe, NOW).flush?.oiChg24h).toBeCloseTo(-0.13, 5);
    const rising = bars((i, b, n) => (i >= n - 24 ? { ...b, c: b.c * (1 + 0.002 * (i - (n - 24))), h: b.h * 1.01 } : b));
    expect(flowEventRead(rising, wipe, NOW).flush).toBeNull();
    expect(flowEventRead(falling, oi((h) => (h <= 2 ? 900 : 1000)), NOW).flush).toBeNull();
  });
});

describe("flow-event ideas", () => {
  test("a climax gives one long climax_buy, tagged by timeframe, stop under the 24h low, target +4.6%", () => {
    const f = feats(climaxBars(), oi());
    const ideas = flowEventIdeas("BTC", f, detectSignals(f, DEFAULT_CONFIG, null));
    expect(ideas.map((i) => [i.setup, i.side, i.tf])).toEqual([["climax_buy", "long", "1h trigger, 72h hold"]]);
    const i = ideas[0]!;
    expect(i.stop).toBeLessThan(f.lo24h!);
    expect(i.target).toBeCloseTo(f.mark * 1.046, 4);
    expect(i.signals.every((s) => s.kind === "flow_event")).toBe(true);
  });

  test("the default config proposes both; the event's signal does not lift the stretch setups", () => {
    const f = feats(climaxBars(), oi());
    const sig = detectSignals(f, DEFAULT_CONFIG, null);
    const ideas = buildIdeas("BTC", f, sig, DEFAULT_CONFIG);
    expect(DEFAULT_CONFIG.flowEventSetups).toEqual(["climax_buy", "flush_buy"]);
    expect(ideas.filter((i) => i.setup === "climax_buy")).toHaveLength(1);
    for (const i of ideas.filter((i) => i.setup !== "climax_buy")) expect(i.signals.some((s) => s.kind === "flow_event")).toBe(false);
    expect(flowEventIdeas("BTC", f, sig, [])).toEqual([]);
  });

  test("no short is ever proposed", () => {
    const down = bars((i, b, n) => (i === n - 1 ? { ...b, c: b.o * 0.94, l: b.o * 0.935, v: 9000 } : b));
    const f = feats(down, oi((h) => (h <= 2 ? 850 : 1000)));
    for (const i of flowEventIdeas("BTC", f, detectSignals(f, DEFAULT_CONFIG, null))) expect(i.side).toBe("long");
  });
});
