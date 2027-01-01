import { describe, expect, test } from "bun:test";
import { calendarContext, forCoin, monthlyExpiry, nextExpiry, parseFarside } from "../src/flow-calendar.ts";
import { flowEventRead } from "../src/flow-events.ts";
import { HOLD_HOURS, LEDGER_KEY, newEntries, readLedger, scoreEntry, updateLedger, type LedgerEntry } from "../src/flow-ledger.ts";
import { MemoryKv } from "../src/journal/store.ts";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { detectSignals } from "../src/signals.ts";
import type { Bar, Features, OiPoint, Report } from "../src/types.ts";

const H = 3_600_000;
const NOW = Date.UTC(2026, 11, 20, 0);

describe("flow calendar", () => {
  test("monthly expiry is the last Friday at 08:00 UTC; Mar, Jun, Sep, Dec are quarterly", () => {
    expect(new Date(monthlyExpiry(2026, 11)).toISOString()).toBe("2026-12-25T08:00:00.000Z");
    expect(new Date(monthlyExpiry(2027, 2)).toISOString()).toBe("2027-03-26T08:00:00.000Z");
    expect(nextExpiry(NOW)).toEqual({ t: Date.UTC(2026, 11, 25, 8), quarterly: true });
    expect(nextExpiry(Date.UTC(2026, 11, 26)).quarterly).toBe(false);
  });

  test("events within 72h either side are listed, nearest first; others are not", () => {
    // FOMC Dec 9 2026 at 14:00 ET = 19:00 UTC; CPI Dec 10 08:30 ET = 13:30 UTC.
    const ctx = calendarContext(Date.UTC(2026, 11, 9, 12));
    expect(ctx.near.map((e) => e.kind)).toEqual(["fomc", "cpi"]);
    expect(ctx.near[0]!.hours).toBeCloseTo(7, 5);
    expect(ctx.line).toContain("FOMC in 7h");
    expect(ctx.line).toContain("next quarterly options expiry in 16d");
    expect(calendarContext(Date.UTC(2026, 11, 23, 12)).near.map((e) => e.kind)).toEqual(["expiry_quarterly"]);
  });

  test("Farside rows parse, with (x) negative and the total row skipped; the ETF line goes to its own coin", () => {
    const html = "<table><tr><th>Date</th><th>IBIT</th><th>Total</th></tr><tr><td><span>17 Dec 2026</span></td><td>1</td><td>(1,203.5)</td></tr><tr><td>18 Dec 2026</td><td>2</td><td>412.0</td></tr><tr><td>Total</td><td>3</td><td>9</td></tr></table>";
    expect(parseFarside(html)).toEqual([{ day: Date.UTC(2026, 11, 17), usdM: -1203.5 }, { day: Date.UTC(2026, 11, 18), usdM: 412 }]);
    const ctx = calendarContext(NOW, [{ asset: "BTC", day: "2026-12-18", usdM: 412 }, { asset: "ETH", day: "2026-12-18", usdM: -30 }]);
    expect(forCoin(ctx, "BTC").line).toContain("BTC ETF flow +$412M on 2026-12-18");
    expect(forCoin(ctx, "BTC").line).not.toContain("ETH ETF");
    expect(forCoin(ctx, "SOL").line).not.toContain("ETF");
  });
});

/** 45 days of hourly bars ending at NOW, the last closed hour a 4+ sigma up hour on 9x volume. */
function climaxBars(): Bar[] {
  const n = 45 * 24;
  const out: Bar[] = [];
  let o = 100;
  for (let i = 0; i < n; i++) {
    let c = 100 * (1 + 0.004 * Math.sin(i * 1.7) + 0.002 * Math.cos(i * 0.31));
    let v = 1000;
    if (i === n - 1) { c = o * 1.06; v = 9000; }
    out.push({ t: NOW - (n - i) * H, o, h: Math.max(o, c) * 1.001, l: Math.min(o, c) * 0.999, c, v });
    o = c;
  }
  return out;
}
const flatOi = (): OiPoint[] => Array.from({ length: 169 }, (_, k) => ({ t: NOW - (168 - k) * H, oi: 1000 }));

function report(): Report {
  const bars = climaxBars();
  const mark = bars.at(-1)!.c;
  const f: Features = {
    mark, ret4hPct: null, ret24hPct: null, ret4hZ: null, ret24hZ: null, rangeZ: null, range72h: null,
    hi24h: Math.max(...bars.slice(-24).map((b) => b.h)), lo24h: Math.min(...bars.slice(-24).map((b) => b.l)),
    atr1h: 0.3, fundingApr: 10, fundingZ: 0, fundingSpreadApr: null, fundingSpreadZ: null, oiChg4h: null, oiChg24h: null, oiChg4hZ: null, oiChg24hZ: null,
    oiSource: null, regime: null, dayVolumeUsd: 5e7, oiUsd: 5e7, flowEvents: flowEventRead(bars, flatOi(), NOW),
  };
  return { generatedAt: new Date(NOW).toISOString(), venues: {}, universe: ["SOL"], ideas: [], watch: [], signals: { SOL: detectSignals(f, DEFAULT_CONFIG, null) }, features: { SOL: f } };
}

describe("flow-event ledger", () => {
  test("a climax read in the features is logged once per hold, even when it made neither ideas nor watch", async () => {
    const kv = new MemoryKv();
    const ctx = calendarContext(NOW);
    const line = await updateLedger({ kv, report: report(), now: NOW, ctx, bars: async () => [] });
    expect(line).toContain("1 logged (SOL climax_follow)");
    const l = await readLedger(kv);
    expect(l).toHaveLength(1);
    expect(l[0]).toMatchObject({ coin: "SOL", setup: "climax_follow", side: "long", shown: "no", tf: "1h trigger, 72h hold" });
    expect(l[0]!.calendar).toBe(ctx.line);
    expect(newEntries(report(), l, NOW + 10 * H, ctx)).toEqual([]);
    expect(newEntries(report(), l, NOW + (HOLD_HOURS + 1) * H, ctx)).toHaveLength(1);
  });

  const entry = (over: Partial<LedgerEntry> = {}): LedgerEntry => ({ id: "x", coin: "SOL", setup: "climax_follow", tf: "", side: "long", at: new Date(NOW).toISOString(), entry: 100, stop: 95, target: 104.6, signal: "", calendar: "", narratives: null, shown: "no", ...over });
  const path = (fn: (k: number) => [number, number, number]) => Array.from({ length: 72 }, (_, k) => { const [h, l, c] = fn(k); return { t: NOW + k * H, o: 100, h, l, c, v: 1 }; });

  test("scoring: the target, the stop (first in a bar that touches both), or the close at 72h; nothing before the hold ends", () => {
    const end = NOW + HOLD_HOURS * H;
    expect(scoreEntry(entry(), path(() => [101, 99, 100]), end - H)).toBeNull();
    expect(scoreEntry(entry(), path((k) => (k === 10 ? [105, 99, 104] : [101, 99, 100])), end)).toMatchObject({ exit: "target", ret: expect.closeTo(0.046, 6) });
    expect(scoreEntry(entry(), path((k) => (k === 5 ? [106, 94, 100] : [101, 99, 100])), end)).toMatchObject({ exit: "stop", ret: expect.closeTo(-0.05, 6) });
    const held = scoreEntry(entry(), path((k) => (k === 71 ? [102, 99, 102] : [101, 99, 100])), end)!;
    expect(held.exit).toBe("hold");
    expect(held.ret).toBeCloseTo(0.02, 6);
    expect(held.mfe).toBeCloseTo(0.02, 6);
  });

  test("an open entry is scored once its hold is over, and kept scored", async () => {
    const kv = new MemoryKv();
    await kv.set(LEDGER_KEY, [entry()]);
    const later = NOW + (HOLD_HOURS + 3) * H;
    const empty: Report = { generatedAt: "", venues: {}, universe: [], ideas: [], watch: [], signals: {}, features: {} };
    const line = await updateLedger({ kv, report: empty, now: later, ctx: calendarContext(later), bars: async () => path(() => [101, 99, 100.5]) });
    expect(line).toBe("0 logged, 1 scored");
    expect((await readLedger(kv))[0]!.outcome).toMatchObject({ exit: "hold" });
    expect(await updateLedger({ kv, report: empty, now: later + H, ctx: calendarContext(later), bars: async () => [] })).toBeNull();
  });
});

test("a ledger that cannot be read is left as it is", async () => {
  const kv = new MemoryKv();
  const old = [{ id: "old" }];
  await kv.set(LEDGER_KEY, old);
  const get = kv.get.bind(kv);
  kv.get = async () => {
    throw new Error("store down");
  };
  await expect(updateLedger({ kv, report: report(), now: NOW, ctx: calendarContext(NOW), bars: async () => [] })).rejects.toThrow("store down");
  expect(await get(LEDGER_KEY)).toEqual(old);
});
