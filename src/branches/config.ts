// A branch: a named allocation strategy replayed on daily candles (hypertrade's "Assets & Branches", folded in).
// This package has no runtime dependencies, so the config is checked by hand here instead of with zod; the rules
// match hypertrade's BranchConfigSchema, so a config saved there loads here unchanged.

export const STABLES = new Set(["USDC", "USDT"]);
/** A perp leg is short or leveraged; everything else is spot. */
export const isPerp = (a: { side?: string; leverage?: number }) => a.side === "short" || (a.leverage ?? 1) > 1;

export type Rebalance = "none" | "monthly" | "weekly" | "threshold5pct";
export type Allocation = { coin: string; weightPct: number; side?: "long" | "short"; leverage?: number };
export type Dca = { coin: string; amountUsd: number; every: "weekly" | "monthly" };
export type Scenario = { horizonDays: number; assumptions: { coin: string; annualReturnPct: number; annualVolPct: number }[]; paths: number };
export type BranchConfig = {
  description?: string;
  startDate: string;
  initialCapitalUsd: number;
  allocations: Allocation[];
  rebalance: Rebalance;
  scenario?: Scenario;
  dca?: Dca[];
};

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

function allocation(x: unknown, i: number): Allocation {
  const w = `allocations[${i}]`;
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
      allocations: list(o.allocations, "allocations", 10).map(allocation),
      rebalance: o.rebalance as Rebalance,
    };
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
      only(s, ["horizonDays", "assumptions", "paths"], "scenario");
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
    scenario: c.scenario && { ...c.scenario, assumptions: c.scenario.assumptions.map((a) => ({ ...a, coin: up(a.coin) })) },
  };
}
