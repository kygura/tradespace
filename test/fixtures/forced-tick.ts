// One coin's tick for the trapped-side map and the setup timing tests (docs/timing-spec.md acceptance): BTC near 104
// after a 24h rally, funding extreme positive, OI built into the high, and (in `crowdedLongTick(true)`) the short
// pocket above swept and closed back inside (sweep state c).
import type { ForcedInput } from "../../src/watch/forced.ts";
import type { Trap } from "../../src/watch/trap.ts";
import type { CoinSnapshot, SweepFlags } from "../../src/watch/types.ts";
import type { Bar } from "../../src/types.ts";

export const H = 3_600_000;
/** A Tuesday, 12:00 UTC. */
export const NOW = Date.UTC(2026, 11, 8, 12);

/** 60 days of 1h bars oscillating 100-104 once a day (lows ~99.9, highs ~104.1), volume 1, the last closed at NOW − 1h. */
export function dailyWave(days = 60, end = NOW): Bar[] {
  const out: Bar[] = [];
  for (let t = end - days * 24 * H; t < end; t += H) {
    const c = 102 + 2 * Math.sin((2 * Math.PI * (t % (24 * H))) / (24 * H));
    out.push({ t, o: c, h: c + 0.1, l: c - 0.1, c, v: 1 });
  }
  return out;
}

/** The last 24 bars rewritten as a steady rally from 99 to `top`. */
export function rallyInto(bars: Bar[], top = 104.5): Bar[] {
  const n = 24;
  const head = bars.slice(0, -n);
  const tail = bars.slice(-n).map((b, i) => {
    const o = 99 + ((top - 99) * i) / n;
    const c = 99 + ((top - 99) * (i + 1)) / n;
    return { ...b, o, h: c + 0.05, l: o - 0.05, c, v: 1 };
  });
  return [...head, ...tail];
}

export const trap = (over: Partial<Trap> = {}): Trap =>
  ({ windowH: 24, direction: "up", priceChangePct: 5, oiChangePct: 10, fundingAprWindow: 80, fundingZ: 3, premiumBpsWindow: null, premiumZ: null, volumeRatio: null, withMoveVolumeShare: null, realizedVolAnn: null, offExtremePct: 0.2, regime: "crowded_long_build", score: 70, label: "elevated trap risk", components: [], ...over }) as Trap;

export function snap(over: Partial<CoinSnapshot> = {}): CoinSnapshot {
  return {
    coin: "BTC",
    t: new Date(NOW).toISOString(),
    mark: 104.4,
    chg: { m15: 0, h1: 0.2, h4: 1, h24: 5 },
    atrPct: { h1: 1, d1: 3 },
    z: { m15: 0.2, h1: 0.5 },
    funding: { hl: 80, binance: 60, bybit: 55, okx: 50, spread: 30 },
    oi: { hlCoins: 110, hlUsd: 11_484, hl: { h1: 0.5, h4: 2, h24: 10 }, cex: null, h1: 0.5, h4: 2, h24: 10 },
    oiZ: { h1: 0.3, h4: 1, h24: 2.5 },
    longShort: { binanceAccounts: 2.2, binanceTop: 1.5, bybitAccounts: null },
    takerBuyPct: { h1: 55, h4: 56 },
    liq: null,
    clusters: { estimated: null },
    zones: [],
    sweeps: [],
    levelSweep: null,
    crowd: { fundingPctile: 0.97, fundingZ: 3.2, oiPctile: 0.95, z24h: 2.5, hours: { funding: 168, oi: 168 } },
    trap: trap(),
    ...over,
  };
}

/** The short pocket above 104 swept to 105.6 and a closed bar back under its near edge. */
export const sweptHigh: SweepFlags = { zoneId: "btc-pocket-105", side: "short", a: true, b: true, c: true, armedAt: NOW - 2 * H, extreme: 105.6, overshootPct: 0.6, oiResetPct: 3 };

/** The acceptance tick: funding extreme positive, OI built at the high, and with `swept` the high sweep closed back. */
export function crowdedLongTick(swept: boolean): ForcedInput {
  const bars1h = rallyInto(dailyWave());
  return {
    snap: snap({ sweeps: swept ? [sweptHigh] : [] }),
    bars1h,
    ring: [{ t: NOW - 24 * H, oi: 100 }, { t: NOW - 12 * H, oi: 105 }, { t: NOW, oi: 110 }],
    liq: { venue: "okx", windowMin: 240, longUsd: 0, shortUsd: 0, count: 0, events: [] },
    // Funding high and steady: no reset, no flip.
    fundingHist: Array.from({ length: 168 }, () => 80 / (24 * 365 * 100)),
    events: [],
    now: NOW,
  };
}
