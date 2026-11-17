// A branch: a named allocation strategy replayed on daily candles (hypertrade's "Assets & Branches", folded in).
// This package has no runtime dependencies, so the config is checked by hand here instead of with zod; the rules
// match hypertrade's BranchConfigSchema, so a config saved there loads here unchanged.

export const STABLES = new Set(["USDC", "USDT"]);
/** A perp leg is short or leveraged; everything else is spot. */
export const isPerp = (a: { side?: string; leverage?: number }) => a.side === "short" || (a.leverage ?? 1) > 1;

export type Rebalance = "none" | "monthly" | "weekly" | "threshold5pct";
export type Allocation = { coin: string; weightPct: number; side?: "long" | "short"; leverage?: number };
export type Dca = { coin: string; amountUsd: number; every: "weekly" | "monthly" };
/** Forward projection. method "gbm" (default) draws from the typed assumptions; "bootstrap" resamples blocks of
 * `blockDays` of the branch's own simulated daily returns. targetUsd reports the share of paths ending at or above it. */
export type Scenario = {
  horizonDays: number;
  assumptions: { coin: string; annualReturnPct: number; annualVolPct: number }[];
  paths: number;
  method?: "gbm" | "bootstrap";
  blockDays?: number;
  targetUsd?: number;
};
/** A dated move: at that day's close the whole portfolio is closed (perp legs realize) and re-opened at
 * `allocations`, weights as percent of the value then. With `until`, it fills instead on the day between `date` and
 * `until` where `ref` (default BTC) closes lowest (`at` "low", the default) or highest: hindsight timing. */
export type ScheduleStep = { date: string; until?: string; at?: "low" | "high"; ref?: string; allocations: Allocation[]; note?: string };
/** Trading costs: feeBps on every traded notional (entry, rebalance, DCA, scheduled moves); fundingAprPct charged
 * daily on perp notional out of margin (longs pay a positive rate, shorts receive it). Hypertrade's CostsSchema. */
export type Costs = { feeBps: number; fundingAprPct?: number };
export type BranchConfig = {
  description?: string;
  startDate: string;
  /** Last day of the replay; default today. */
  endDate?: string;
  initialCapitalUsd: number;
  allocations: Allocation[];
  rebalance: Rebalance;
  scenario?: Scenario;
  dca?: Dca[];
  /** Dated moves after the start, applied in date order. */
  schedule?: ScheduleStep[];
  costs?: Costs;
  /** External cash on a schedule: positive adds money at the target weights, negative withdraws pro rata. */
  cashflow?: Cashflow;
  /** Length of the rolling start-date windows; default 365/90/30 (the longest that fits twice), 0 turns them off. */
  rollingWindowDays?: number;
};
export type Cashflow = { amountUsd: number; every: "weekly" | "monthly" };

const REBALANCE: Rebalance[] = ["none", "monthly", "weekly", "threshold5pct"];
const COIN = /^([A-Za-z0-9]+:)?[A-Za-z0-9]+$/;

class Bad extends Error {}
const obj = (x: unknown, where: string): Record<string, unknown> => {
  if (!x || typeof x !== "object" || Array.isArray(x)) throw new Bad(`${where}: expected an object`);
  return x as Record<string, unknown>;
};
const num = (x: unknown, where: string, min = -Infinity, max = Infinity): number => {
  if (typeof x !== "number" || !Number.isFinite(x)) throw new Bad(`${where}: expected a number`);
  if (x < min || x > max) throw new Bad(`${where}: must be between ${min} and ${max}`);
  return x;
};
const int = (x: unknown, where: string, min: number, max: number) => {
  const n = num(x, where, min, max);
  if (!Number.isInteger(n)) throw new Bad(`${where}: expected a whole number`);
  return n;
};
const date = (x: unknown, where: string): string => {
  if (typeof x !== "string" || Number.isNaN(Date.parse(x))) throw new Bad(`${where}: invalid date`);
  return x;
};
const coin = (x: unknown, where: string): string => {
  if (typeof x !== "string" || x.length > 24 || !COIN.test(x)) throw new Bad(`${where}: invalid coin name`);
  return x;
};
const list = (x: unknown, where: string, max: number): unknown[] => {
  if (!Array.isArray(x)) throw new Bad(`${where}: expected a list`);
  if (x.length > max) throw new Bad(`${where}: at most ${max}`);
  return x;
};
const only = (o: Record<string, unknown>, keys: string[], where: string) => {
  const extra = Object.keys(o).filter((k) => !keys.includes(k));
  if (extra.length) throw new Bad(`${where}: unknown field ${extra.join(", ")}`);
};

function allocation(x: unknown, i: number, prefix = ""): Allocation {
  const w = `${prefix}allocations[${i}]`;
  const o = obj(x, w);
  only(o, ["coin", "weightPct", "side", "leverage"], w);
  const a: Allocation = { coin: coin(o.coin, `${w}.coin`), weightPct: num(o.weightPct, `${w}.weightPct`, 0) };
  if (o.side !== undefined) {
    if (o.side !== "long" && o.side !== "short") throw new Bad(`${w}.side: long or short`);
    a.side = o.side;
  }
  if (o.leverage !== undefined) a.leverage = num(o.leverage, `${w}.leverage`, 1, 50);
  if (STABLES.has(a.coin.toUpperCase()) && isPerp(a)) throw new Bad(`${w}: stablecoins cannot be short or levered`);
  return a;
}

/** The config if it's valid, else the first thing wrong with it. Coins are kept as typed (the API uppercases on save). */
export function parseBranchConfig(raw: unknown): { ok: true; config: BranchConfig } | { ok: false; error: string } {
  try {
    const o = obj(raw, "config");
    if (typeof o.startDate !== "string" || Number.isNaN(Date.parse(o.startDate))) throw new Bad("startDate: invalid date");
    if (!REBALANCE.includes(o.rebalance as Rebalance)) throw new Bad(`rebalance: one of ${REBALANCE.join(", ")}`);
    const config: BranchConfig = {
      startDate: o.startDate,
      initialCapitalUsd: num(o.initialCapitalUsd, "initialCapitalUsd", Number.MIN_VALUE, 1e12),
      allocations: list(o.allocations, "allocations", 10).map((a, i) => allocation(a, i)),
      rebalance: o.rebalance as Rebalance,
    };
    if (o.endDate !== undefined) config.endDate = date(o.endDate, "endDate");
    if (o.cashflow !== undefined && o.cashflow !== null) {
      const c = obj(o.cashflow, "cashflow");
      only(c, ["amountUsd", "every"], "cashflow");
      const amountUsd = num(c.amountUsd, "cashflow.amountUsd", -1e12, 1e12);
      if (amountUsd === 0) throw new Bad("cashflow.amountUsd: must not be 0");
      if (c.every !== "weekly" && c.every !== "monthly") throw new Bad("cashflow.every: weekly or monthly");
      config.cashflow = { amountUsd, every: c.every };
    }
    if (o.rollingWindowDays !== undefined && o.rollingWindowDays !== null) config.rollingWindowDays = int(o.rollingWindowDays, "rollingWindowDays", 0, 1825);
    if (o.costs !== undefined && o.costs !== null) {
      const c = obj(o.costs, "costs");
      only(c, ["feeBps", "fundingAprPct"], "costs");
      config.costs = { feeBps: num(c.feeBps, "costs.feeBps", 0, 500) };
      if (c.fundingAprPct !== undefined) config.costs.fundingAprPct = num(c.fundingAprPct, "costs.fundingAprPct", -200, 200);
    }
    if (o.schedule !== undefined) {
      config.schedule = list(o.schedule, "schedule", 12).map((x, i) => {
        const w = `schedule[${i}]`;
        const s = obj(x, w);
        only(s, ["date", "until", "at", "ref", "allocations", "note"], w);
        const allocs = list(s.allocations, `${w}.allocations`, 10);
        if (allocs.length === 0) throw new Bad(`${w}.allocations: at least one`);
        const step: ScheduleStep = { date: date(s.date, `${w}.date`), allocations: allocs.map((a, j) => allocation(a, j, `${w}.`)) };
        if (s.until !== undefined) step.until = date(s.until, `${w}.until`);
        if (s.at !== undefined) {
          if (s.at !== "low" && s.at !== "high") throw new Bad(`${w}.at: low or high`);
          step.at = s.at;
        }
        if (s.ref !== undefined) step.ref = coin(s.ref, `${w}.ref`);
        if (s.note !== undefined) {
          if (typeof s.note !== "string" || s.note.length > 120) throw new Bad(`${w}.note: text up to 120 characters`);
          step.note = s.note;
        }
        return step;
      });
    }
    if (o.description !== undefined) {
      if (typeof o.description !== "string") throw new Bad("description: expected text");
      config.description = o.description.slice(0, 2000);
    }
    if (o.dca !== undefined) {
      config.dca = list(o.dca, "dca", 8).map((x, i) => {
        const w = `dca[${i}]`;
        const d = obj(x, w);
        only(d, ["coin", "amountUsd", "every"], w);
        if (d.every !== "weekly" && d.every !== "monthly") throw new Bad(`${w}.every: weekly or monthly`);
        return { coin: coin(d.coin, `${w}.coin`), amountUsd: num(d.amountUsd, `${w}.amountUsd`, Number.MIN_VALUE), every: d.every };
      });
    }
    if (o.scenario !== undefined && o.scenario !== null) {
      const s = obj(o.scenario, "scenario");
      only(s, ["horizonDays", "assumptions", "paths", "method", "blockDays", "targetUsd"], "scenario");
      config.scenario = {
        // Capped because the Monte Carlo run is synchronous: no deadline can interrupt it.
        horizonDays: int(s.horizonDays, "scenario.horizonDays", 1, 3650),
        paths: int(s.paths, "scenario.paths", 1, Number.MAX_SAFE_INTEGER),
        assumptions: list(s.assumptions, "scenario.assumptions", 20).map((x, i) => {
          const w = `scenario.assumptions[${i}]`;
          const a = obj(x, w);
          only(a, ["coin", "annualReturnPct", "annualVolPct"], w);
          if (typeof a.coin !== "string") throw new Bad(`${w}.coin: expected text`);
          return { coin: a.coin, annualReturnPct: num(a.annualReturnPct, `${w}.annualReturnPct`), annualVolPct: num(a.annualVolPct, `${w}.annualVolPct`) };
        }),
      };
    }
    if (config.scenario) {
      const s = o.scenario as Record<string, unknown>;
      if (s.method !== undefined) {
        if (s.method !== "gbm" && s.method !== "bootstrap") throw new Bad("scenario.method: gbm or bootstrap");
        config.scenario.method = s.method;
      }
      if (s.blockDays !== undefined) config.scenario.blockDays = int(s.blockDays, "scenario.blockDays", 1, 90);
      if (s.targetUsd !== undefined) config.scenario.targetUsd = num(s.targetUsd, "scenario.targetUsd", Number.MIN_VALUE, 1e13);
    }
    return { ok: true, config };
  } catch (e) {
    if (e instanceof Bad) return { ok: false, error: e.message };
    throw e;
  }
}

/** Uppercases coins (HIP-3 "dex:" prefixes and kPEPE-style names keep their case) so the engine and candle keys agree. */
export function normalizeCoins(c: BranchConfig): BranchConfig {
  const up = (s: string) => (s.includes(":") || /^k[A-Z0-9]+$/.test(s) ? s : s.toUpperCase());
  return {
    ...c,
    allocations: c.allocations.map((a) => ({ ...a, coin: up(a.coin) })),
    dca: c.dca?.map((d) => ({ ...d, coin: up(d.coin) })),
    schedule: c.schedule?.map((s) => ({ ...s, allocations: s.allocations.map((a) => ({ ...a, coin: up(a.coin) })), ...(s.ref && { ref: up(s.ref) }) })),
    scenario: c.scenario && { ...c.scenario, assumptions: c.scenario.assumptions.map((a) => ({ ...a, coin: up(a.coin) })) },
  };
}
