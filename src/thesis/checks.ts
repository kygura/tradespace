// Claim checks against tradespace's own tape: the Fly watch's per-coin snapshot (src/watch/measure.ts), its closed 1h
// bars and its Hyperliquid OI ring. Pure: the tape is built by the caller (tapeFromTick) and passed in, so tests need no
// network. Missing data is `unknown`, never a contradiction.
import { pctChange } from "../watch/measure.ts";
import type { CoinRaw, CoinSnapshot } from "../watch/types.ts";
import type { Bar, OiPoint } from "../types.ts";
import type { CmpOp, LedgerClaim, LedgerClaimStatus, Metric, ThesisCheck, ThesisEvidence } from "./contract.ts";

const H = 3_600_000;

/** One coin as the watch saw it this tick. `bars1h` oldest first; `oiRing` is Hyperliquid OI in coins over ~25h. */
export type CoinTape = { snapshot: CoinSnapshot; bars1h: Bar[]; oiRing: OiPoint[] };
/** Everything a recheck reads. `now` is the tick's time (ms). */
export type Tape = { now: number; coins: Record<string, CoinTape> };

export type CheckResult = { status: "supported" | "contradicted" | "unknown"; evidence?: ThesisEvidence };

/** The tape from one watch tick (src/watch-cli.ts): the snapshots, the raw 1h bars and the OI ring per coin. */
export function tapeFromTick(now: number, coins: Record<string, CoinSnapshot>, raws: Pick<CoinRaw, "coin" | "bars1h">[], rings: Record<string, OiPoint[]>): Tape {
  const out: Tape = { now, coins: {} };
  for (const [coin, snapshot] of Object.entries(coins)) out.coins[coin] = { snapshot, bars1h: raws.find((r) => r.coin === coin)?.bars1h ?? [], oiRing: rings[coin] ?? [] };
  return out;
}

export const cmp = (a: number, op: CmpOp, b: number) => (op === ">" ? a > b : op === ">=" ? a >= b : op === "<" ? a < b : a <= b);
const r = (x: number, dp = 6) => Math.round(x * 10 ** dp) / 10 ** dp;

/** A metric of a snapshot, or null when the venue behind it did not answer. */
export function metricOf(s: CoinSnapshot, m: Metric): number | null {
  switch (m) {
    case "funding_apr": return s.funding.hl;
    case "funding_apr_binance": return s.funding.binance;
    case "funding_apr_bybit": return s.funding.bybit;
    case "funding_apr_okx": return s.funding.okx;
    case "funding_spread": return s.funding.spread;
    case "z_15m": return s.z.m15;
    case "z_1h": return s.z.h1;
    case "atr_1h_pct": return s.atrPct.h1;
    case "atr_1d_pct": return s.atrPct.d1;
    case "chg_1h": return s.chg.h1;
    case "chg_4h": return s.chg.h4;
    case "chg_24h": return s.chg.h24;
    case "oi_1h": return s.oi.h1;
    case "oi_4h": return s.oi.h4;
    case "oi_24h": return s.oi.h24;
    case "ls_accounts": return s.longShort.binanceAccounts;
    case "ls_top": return s.longShort.binanceTop;
    case "taker_buy_1h": return s.takerBuyPct.h1;
    case "taker_buy_4h": return s.takerBuyPct.h4;
    case "liq_long_1h_usd": return s.liq?.long1h ?? null;
    case "liq_short_1h_usd": return s.liq?.short1h ?? null;
  }
}

/** Closed 1h bars whose open falls in [from, to), oldest first. */
const closedIn = (bars: Bar[], from: number, to: number) => bars.filter((b) => b.t >= from && b.t + H <= to);

/** The close of the last 1h bar that closed at or before `t`, when it closed within 2h of `t`. */
export function closeAt(bars: Bar[], t: number): number | null {
  let ref: Bar | null = null;
  for (const b of bars) if (b.t + H <= t) ref = b;
  return ref && t - (ref.t + H) <= 2 * H && ref.c > 0 ? ref.c : null;
}

/** % move from the close `window_h` hours ago to the mark, from the coin's own 1h bars. */
export function moveOver(c: CoinTape, window_h: number, now: number): number | null {
  const ref = closeAt(c.bars1h, now - window_h * H);
  return ref != null && c.snapshot.mark > 0 ? (c.snapshot.mark / ref - 1) * 100 : null;
}

/** % change of Hyperliquid OI over the window from the ring; else the snapshot's own 1h/4h/24h reading for those windows. */
export function oiChangeOver(c: CoinTape, window_h: number): number | null {
  const tol = Math.max(10 * 60_000, Math.min(45 * 60_000, window_h * H * 0.05));
  const fromRing = pctChange(c.oiRing, window_h * H, tol);
  if (fromRing != null) return fromRing;
  return window_h === 1 ? c.snapshot.oi.h1 : window_h === 4 ? c.snapshot.oi.h4 : window_h === 24 ? c.snapshot.oi.h24 : null;
}

/**
 * Evaluates a check against the tape: supported when the condition holds, contradicted when it does not, unknown when
 * the tape lacks the data (a coin the watch does not track, a venue that did not answer, too few bars, an event check).
 */
export function evaluateCheck(check: ThesisCheck, tape: Tape): CheckResult {
  const ts = new Date(tape.now).toISOString();
  const out = (ok: boolean, value: number | string, label: string): CheckResult => ({ status: ok ? "supported" : "contradicted", evidence: { value: typeof value === "number" ? r(value) : value, source: { label }, ts } });
  switch (check.kind) {
    case "metric_threshold": {
      const [metric, coin] = check.series.split(":") as [Metric, string];
      const c = tape.coins[coin];
      const v = c ? metricOf(c.snapshot, metric) : null;
      return v == null || !Number.isFinite(v) ? { status: "unknown" } : out(cmp(v, check.op, check.value), v, `watch ${check.series}`);
    }
    case "price_vs_level": {
      const c = tape.coins[check.asset];
      return c && c.snapshot.mark > 0 ? out(cmp(c.snapshot.mark, check.op, check.level), c.snapshot.mark, `hyperliquid mark ${check.asset}`) : { status: "unknown" };
    }
    case "funding_sign": {
      const v = tape.coins[check.asset]?.snapshot.funding.hl;
      if (v == null || !Number.isFinite(v)) return { status: "unknown" };
      return out(check.sign === "positive" ? v > 0 : v < 0, v, `hyperliquid funding APR % ${check.asset}`);
    }
    case "oi_change": {
      const c = tape.coins[check.asset];
      const v = c ? oiChangeOver(c, check.window_h) : null;
      return v == null ? { status: "unknown" } : out(cmp(v, check.op, check.pct), v, `OI % change ${check.window_h}h ${check.asset}`);
    }
    case "price_held": {
      const c = tape.coins[check.asset];
      if (!c) return { status: "unknown" };
      const from = Math.floor(tape.now / H) * H - check.window_h * H;
      const bars = closedIn(c.bars1h, from, tape.now);
      // Every hour of the window must be there, or "held" is not known.
      if (bars.length < check.window_h) return { status: "unknown" };
      const breach = bars.find((b) => !cmp(b.c, check.op, check.level));
      return out(!breach, breach ? breach.c : bars.at(-1)!.c, `1h closes ${check.asset} over ${check.window_h}h${breach ? `, broke at ${new Date(breach.t + H).toISOString()}` : ""}`);
    }
    case "rel_move": {
      const a = tape.coins[check.asset];
      const b = tape.coins[check.vs];
      const ma = a ? moveOver(a, check.window_h, tape.now) : null;
      const mb = b ? moveOver(b, check.window_h, tape.now) : null;
      if (ma == null || mb == null) return { status: "unknown" };
      return out(cmp(ma - mb, check.op, check.pct), ma - mb, `${check.asset} % move minus ${check.vs} over ${check.window_h}h`);
    }
    case "event_exists":
    case "unknown":
      return { status: "unknown" };
  }
}

/** A check result as the claim's status: for an invalidation a true check means triggered. */
export function claimStatus(kind: LedgerClaim["kind"], r: CheckResult["status"]): LedgerClaimStatus {
  if (kind === "claim") return r;
  return r === "supported" ? "triggered" : r === "contradicted" ? "clear" : "unknown";
}
