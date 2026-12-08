// What each recorded alert was worth (docs/onchain.md), so a check earns the right to wake the desk on its record and
// not on a story: the forward return at each horizon (1h, 4h, 24h by default) signed by the alert's side, and whether
// a shock headline on the coin (a wire_shock item on the signal queue, src/watch/wire.ts) followed within the last
// horizon. Then per check: alerts, UTC days they fell on (alerts on one day move together, so days are the honest
// sample size), hit rate and mean signed return per horizon, and the share followed by a shock. Pure.
import type { Check } from "./config.ts";
import { CHECKS, ms } from "./config.ts";
import type { Side } from "./aggregate.ts";
import type { Severity } from "../watch/types.ts";

export type Graded = { ret: number; lateMin: number };

export type Alert = {
  id: string;
  /** When the position was confirmed (after the persistence recheck): the alert's time. */
  t: number;
  detectedAt: number;
  coin: string;
  address: string;
  side: Side;
  /** The coin's price at `t`, from the trade stream. */
  px: number;
  severity: Severity;
  checks: Check[];
  facts: Record<string, number | string | boolean | null>;
  cluster?: string[];
  /** Horizon ("1h") → its grade; absent until it is due. */
  outcomes: Record<string, Graded>;
  /** A shock headline on the coin within the last horizon: true or false once known, absent before. */
  shock?: boolean;
};

export type Shock = { coin: string; t: number };

/** "xyz:NVDA" and "NVDA" are one coin for matching headlines. */
export const baseCoin = (c: string) => (c.includes(":") ? c.slice(c.indexOf(":") + 1) : c).toUpperCase();

/** Grades what came due. `price` is the coin's price now (null when unknown: tried again next pass). `shocks` is null
 * when the queue was not read this pass (the shock flag waits). */
export function resolve(alerts: Alert[], now: number, price: (coin: string) => number | null, horizons: readonly string[], shocks: readonly Shock[] | null): { alerts: Alert[]; changed: number } {
  let changed = 0;
  const last = Math.max(...horizons.map(ms));
  const out = alerts.map((a) => {
    let next = a;
    for (const h of horizons) {
      if (next.outcomes[h] || now < a.t + ms(h)) continue;
      const px = price(a.coin);
      if (!(px && px > 0) || !(a.px > 0)) continue;
      const ret = (px / a.px - 1) * (a.side === "long" ? 1 : -1);
      next = { ...next, outcomes: { ...next.outcomes, [h]: { ret: +ret.toFixed(5), lateMin: Math.round((now - a.t - ms(h)) / 60_000) } } };
    }
    if (next.shock === undefined && shocks && now >= a.t + last) {
      const b = baseCoin(a.coin);
      next = { ...next, shock: shocks.some((s) => (s.coin === "" || baseCoin(s.coin) === b) && s.t >= a.t && s.t <= a.t + last) };
    }
    if (next !== a) changed++;
    return next;
  });
  return { alerts: out, changed };
}

/** A grade that landed more than this share of its horizon late (the watch was down) is left out of the stats. */
export const LATE_SHARE = 0.25;

export type HorizonStats = { n: number; hit: number | null; mean: number | null };
export type CheckStats = { alerts: number; days: number; horizons: Record<string, HorizonStats>; shock: { n: number; rate: number | null } };
export type Stats = { at: string; total: number; thin: boolean; byCheck: Record<string, CheckStats>; bySeverity: Record<string, CheckStats> };

function statsOf(list: readonly Alert[], horizons: readonly string[]): CheckStats {
  const days = new Set(list.map((a) => new Date(a.t).toISOString().slice(0, 10))).size;
  const hs: Record<string, HorizonStats> = {};
  for (const h of horizons) {
    const rets = list.map((a) => a.outcomes[h]).filter((g): g is Graded => !!g && g.lateMin <= (LATE_SHARE * ms(h)) / 60_000).map((g) => g.ret);
    hs[h] = { n: rets.length, hit: rets.length ? +(rets.filter((r) => r > 0).length / rets.length).toFixed(3) : null, mean: rets.length ? +(rets.reduce((s, r) => s + r, 0) / rets.length).toFixed(5) : null };
  }
  const known = list.filter((a) => a.shock !== undefined);
  return { alerts: list.length, days, horizons: hs, shock: { n: known.length, rate: known.length ? +(known.filter((a) => a.shock).length / known.length).toFixed(3) : null } };
}

/** Per check and per severity. `thin` while the record covers fewer than 5 UTC days: no check has earned anything. */
export function stats(alerts: readonly Alert[], horizons: readonly string[], now: number): Stats {
  const byCheck: Record<string, CheckStats> = {};
  for (const c of CHECKS) byCheck[c] = statsOf(alerts.filter((a) => a.checks.includes(c)), horizons);
  const bySeverity: Record<string, CheckStats> = {};
  for (const s of ["low", "medium", "high"]) bySeverity[s] = statsOf(alerts.filter((a) => a.severity === s), horizons);
  const days = new Set(alerts.map((a) => new Date(a.t).toISOString().slice(0, 10))).size;
  return { at: new Date(now).toISOString(), total: alerts.length, thin: days < 5, byCheck, bySeverity };
}

/** Plain lines for the CLI and the logs. */
export function statsText(s: Stats, horizons: readonly string[]): string {
  const pct = (x: number | null) => (x == null ? "n/a" : `${(x * 100).toFixed(0)}%`);
  const bp = (x: number | null) => (x == null ? "n/a" : `${(x * 10_000).toFixed(0)}bp`);
  const line = (name: string, c: CheckStats) => `${name.padEnd(18)} ${String(c.alerts).padStart(4)} alerts, ${String(c.days).padStart(3)} days · ${horizons.map((h) => `${h}: ${pct(c.horizons[h]!.hit)} hit, ${bp(c.horizons[h]!.mean)} (n ${c.horizons[h]!.n})`).join(" · ")} · shock ${pct(c.shock.rate)} (n ${c.shock.n})`;
  return [`on-chain alerts as of ${s.at}: ${s.total}${s.thin ? " (under 5 days: too thin to judge any check)" : ""}`, ...Object.entries(s.byCheck).map(([k, c]) => line(k, c)), ...Object.entries(s.bySeverity).map(([k, c]) => line(`severity ${k}`, c))].join("\n");
}
