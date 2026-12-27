import { describe, expect, test } from "bun:test";
import { aggregate, auctionRead, dailyTrend, dailyValues, profile } from "../src/auction.ts";
import { DEFAULT_CONFIG as BASE } from "../src/config.ts";

/** The pullback on, so it can be tested; the default turns it off (see the last test). */
const DEFAULT_CONFIG = { ...BASE, charts: { ...BASE.charts, "1d": { ...BASE.charts["1d"]!, setups: SETUPS_ON["1d"] } } };
import { SETUPS_ON } from "../src/charts/settings.ts";
import { buildIdeas } from "../src/setups.ts";
import { detectSignals } from "../src/signals.ts";
import type { Bar, Features } from "../src/types.ts";

const H = 3_600_000;
const DAY = 24 * H;
/** Midnight UTC, so the hourly bars line up with days and 4h buckets. */
const NOW = Date.UTC(2026, 11, 20, 0);

/** `n` hourly bars ending at NOW, closes from `px(i)`, each bar ±`wick` around its open and close. */
function hourly(n: number, px: (i: number) => number, wick = 0.003, v = 1000): Bar[] {
  const out: Bar[] = [];
  let o = px(0);
  for (let i = 0; i < n; i++) {
    const c = px(i);
    out.push({ t: NOW - (n - i) * H, o, h: Math.max(o, c) * (1 + wick), l: Math.min(o, c) * (1 - wick), c, v });
    o = c;
  }
  return out;
}

function feats(bars: Bar[], mark = bars.at(-1)!.c): Features {
  return {
    mark,
    ret4hPct: null,
    ret24hPct: null,
    ret4hZ: null,
    ret24hZ: null,
    rangeZ: null,
    range72h: null,
    hi24h: Math.max(...bars.slice(-24).map((b) => b.h)),
    lo24h: Math.min(...bars.slice(-24).map((b) => b.l)),
    atr1h: 0.3,
    fundingApr: 10,
    fundingZ: 0,
    fundingSpreadApr: null, fundingSpreadZ: null,
    oiChg4h: null,
    oiChg24h: null,
    oiChg4hZ: null, oiChg24hZ: null,
    oiSource: null,
    regime: null,
    dayVolumeUsd: 5e7,
    oiUsd: 5e7,
    auction: auctionRead(bars, mark, NOW),
  };
}

/** 45 days rising, then two days chopping around 138, inside the last full day's value. */
function pulledBack(): Features {
  const days = 45;
  const n = days * 24;
  // Rises 1 a day for 43 days, then the last two days dip and chop around 138.
  const px = (i: number) => {
    const d = Math.floor(i / 24);
    if (d < days - 2) return 100 + i / 24 + Math.sin(i / 2) * 0.4;
    return 138 + Math.sin(i / 2) * 0.6;
  };
  const bars = hourly(n, px);
  return feats(bars, 138);
}

describe("profile and buckets", () => {
  test("value area holds the busiest prices and the POC sits where volume piles up", () => {
    const bars: Bar[] = [
      ...Array.from({ length: 20 }, (_, i) => ({ t: i * H, o: 100, h: 100.5, l: 99.5, c: 100, v: 1000 })),
      { t: 20 * H, o: 100, h: 110, l: 100, c: 110, v: 100 },
    ];
    const v = profile(bars)!;
    expect(v.poc).toBeGreaterThan(99.5);
    expect(v.poc).toBeLessThan(100.5);
    expect(v.val).toBeLessThanOrEqual(100);
    expect(v.vah).toBeLessThan(102);
  });

  test("4h buckets keep only complete, UTC-aligned groups", () => {
    const bars = hourly(10, () => 100);
    const h4 = aggregate(bars, 4);
    expect(h4.length).toBe(2);
    expect(h4.every((b) => b.t % (4 * H) === 0)).toBe(true);
    expect(h4[0]!.v).toBe(4000);
  });

  test("daily values need a full day", () => {
    const bars = hourly(3 * 24 + 5, (i) => 100 + Math.sin(i / 3));
    expect(dailyValues(bars).length).toBe(3);
  });
});

describe("daily trend", () => {
  test("daily trend needs the close past a 20-day midpoint that moved the same way", () => {
    const up = Array.from({ length: 30 }, (_, i) => ({ t: i * DAY, o: 100 + i, h: 101.5 + i, l: 99.5 + i, c: 101 + i, v: 1 }));
    expect(dailyTrend(up)?.side).toBe("long");
    const down = up.map((b) => ({ ...b, o: 300 - b.o, h: 300 - b.l, l: 300 - b.h, c: 300 - b.c }));
    expect(dailyTrend(down)?.side).toBe("short");
  });
});

describe("trend pullback", () => {
  test("a daily uptrend pulled back into yesterday's value gives a long trend_pullback toward the 20-day high", () => {
    const f = pulledBack();
    expect(f.auction?.pullback?.trend.side).toBe("long");
    const idea = buildIdeas("TEST", f, detectSignals(f, DEFAULT_CONFIG, null), DEFAULT_CONFIG).find((i) => i.setup === "trend_pullback")!;
    expect(idea).toMatchObject({ side: "long", tf: "1D trend, 4h entry" });
    expect(idea.stop).toBeLessThan(f.auction!.pullback!.value.val);
    expect(idea.target).toBeCloseTo(f.auction!.pullback!.trend.extreme, 6);
  });

  test("its signal does not lift the score of the coin's other setups", () => {
    const f = pulledBack();
    const ideas = buildIdeas("TEST", f, [...detectSignals(f, DEFAULT_CONFIG, null), { kind: "price_deviation", source: "price", z: 2.1, text: "stretch" }], DEFAULT_CONFIG);
    expect(ideas.find((i) => i.setup === "trend_pullback")!.signals.every((s) => s.kind === "trend_pullback")).toBe(true);
    for (const i of ideas.filter((x) => x.setup !== "trend_pullback")) expect(i.signals.some((s) => s.kind === "trend_pullback")).toBe(false);
  });

  test("the default config leaves it off", () => {
    const f = pulledBack();
    expect(buildIdeas("TEST", f, detectSignals(f, BASE, null), BASE).some((i) => i.setup === "trend_pullback")).toBe(false);
  });
});
