// The levels Path odds measures when the reader gives none (docs/eval.md §6): prices the market has traded at or paid,
// each with its name. Last week's and the 12-week high and low and the repeated ones come from the desk's own level
// reader (src/levels.ts), on Hyperliquid's candles around the live price. Without candles the 12-week ones come from
// the stored closes. Nothing here is a percentage from the price.
import { settle, type Fetch } from "../http.ts";
import { liquidityLevels, type LiqLevel } from "../levels.ts";
import { hlCandles } from "../sources/hyperliquid.ts";
import { atr } from "../stats.ts";
import type { Bar } from "../types.ts";
import { STH_DAYS, trailingMean, type EvalPanel } from "./core/panel.ts";

const DAY = 86_400_000;
const WEEKS12 = 84;
/** A day's high or a round number is reached almost surely within a month, so those are left to the Trade page. */
const SOURCES: readonly LiqLevel["source"][] = ["pwh", "pwl", "range12w", "equal"];

export interface NamedLevel {
  level: number;
  name: string;
}

/** One coin's market now: its last trade and the candles its levels are read from. */
export interface LiveMarket {
  price: number;
  at: number;
  c4h: Bar[];
  c1d: Bar[];
}

/**
 * Last price and candles per coin, from Hyperliquid. A coin that fails is asked once more, then left out
 * and named in `errors`.
 */
export async function readLive(coins: readonly string[], f: Fetch = fetch, now = Date.now(), retryMs = 1500): Promise<{ live: Record<string, LiveMarket>; errors: string[] }> {
  const live: Record<string, LiveMarket> = {};
  const errors: string[] = [];
  await Promise.all(
    coins.map(async (coin) => {
      const ask = () => settle(Promise.all([hlCandles(coin, "4h", 30 * 24, f, now), hlCandles(coin, "1d", (WEEKS12 + 6) * 24, f, now)]));
      let r = await ask();
      if (!r.ok) {
        await new Promise((done) => setTimeout(done, retryMs));
        r = await ask();
      }
      const last = r.ok ? r.value[0].at(-1) : undefined;
      // The newest 4h candle is the open one, so its close is the last trade. An old one is no live price.
      if (r.ok && last && last.c > 0 && now - last.t < DAY / 3) live[coin] = { price: last.c, at: now, c4h: r.value[0], c1d: r.value[1] };
      else errors.push(`${coin}: ${r.ok ? "no recent candle" : r.error}`);
    }),
  );
  return { live, errors };
}

const nameOf = (l: LiqLevel): string => {
  if (l.source === "pwh") return "Last week’s high";
  if (l.source === "pwl") return "Last week’s low";
  if (l.source === "equal") return l.side === "high" ? "Repeated high" : "Repeated low";
  const days = Number.parseInt(l.key, 10);
  // The day still open is left out of the 84, so a full window counts 83.
  return `${days >= WEEKS12 - 1 ? "12-week" : `${days}-day`} ${l.side}`;
};

/** What recent buyers paid: the last measured figure while it is fresh, else the panel's own estimate. */
export function costOf(p: EvalPanel): { value: number; at: string | null; source: "measured" | "estimate" | "average" } | null {
  const last = p.t.length - 1;
  if (p.sthThrough != null && p.t[last]! - p.sthThrough <= 14 * DAY) {
    const i = p.t.lastIndexOf(p.sthThrough);
    if (i >= 0 && Number.isFinite(p.sthRp[i]!)) return { value: p.sthRp[i]!, at: new Date(p.sthThrough).toISOString().slice(0, 10), source: "measured" };
  }
  const v = p.sthRp[last];
  return v !== undefined && Number.isFinite(v) ? { value: v, at: null, source: p.sthSource === "proxy" ? "average" : "estimate" } : null;
}

export function levelsFor(p: EvalPanel, live?: LiveMarket): NamedLevel[] {
  const out: NamedLevel[] = [];
  const last = p.price.length - 1;
  const atr1d = live ? atr(live.c1d.filter((b) => b.t + DAY <= live.at), 14) : null;
  if (live && atr1d) for (const l of liquidityLevels({ mark: live.price, c4h: live.c4h, c1d: live.c1d, atr1d, now: live.at, only: SOURCES })) out.push({ level: l.px, name: nameOf(l) });
  else {
    const closes = p.price.slice(-WEEKS12).filter(Number.isFinite);
    if (closes.length) out.push({ level: Math.max(...closes), name: "Highest close in 12 weeks" }, { level: Math.min(...closes), name: "Lowest close in 12 weeks" });
  }
  const spot = live?.price ?? p.price[last]!;
  const near = atr1d ? 0.1 * atr1d : 0.003 * spot;
  const add = (level: number | undefined, name: string) => {
    if (level === undefined || !Number.isFinite(level)) return;
    const same = out.find((l) => Math.abs(l.level - level) <= near);
    if (same) same.name += `, ${name[0]!.toLowerCase()}${name.slice(1)}`;
    else out.push({ level, name });
  };
  add(trailingMean(p.price, 200)[last], "200-day average");
  const cost = costOf(p);
  add(cost?.value, cost?.source === "average" ? `${STH_DAYS}-day average` : "Recent buyers’ cost");
  return out.sort((a, b) => b.level - a.level);
}
