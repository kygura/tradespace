// Branch simulation, ported from hypertrade (src/server/sim/engine.ts and montecarlo.ts): the replay of a branch on
// daily candles, its stats against holding BTC and holding USDC, and the forward Monte Carlo fan. Pure: no I/O.
import { isPerp, STABLES, type Allocation, type BranchConfig } from "./config.ts";
export interface DailyClose {
  ts: number; // ms epoch
  c: number;
  l?: number; // intraday low/high, only used for perp liquidation checks
  h?: number;
  v?: number; // volume that day in coins; only the cash-out runs (liquidity.ts) read it
}

export interface EquityPoint {
  ts: number;
  value: number;
}

interface BranchStats {
  finalValue: number;
  cagrPct: number;
  maxDrawdownPct: number;
  vsBtcPct: number;
  vsUsdcPct: number;
  /** Annualized (365 d) volatility of daily returns. */
  volPct: number;
  /** Annualized mean / stdev of daily returns, zero risk-free rate. */
  sharpe: number;
  sortino: number;
  /** CAGR / max drawdown; 0 when there was no drawdown. */
  calmar: number;
  /** Longest stretch below a previous high, in days (open at the end counts). */
  longestDrawdownDays: number;
  /** Trading fees paid (config.costs.feeBps). */
  feesUsd: number;
  /** Funding paid by perp legs (negative = received; config.costs.fundingAprPct). */
  fundingUsd: number;
  /** Time-weighted return: growth with external cash flows taken out. */
  twrPct: number;
  /** External cash in minus cash out over the run. */
  netFlowUsd: number;
}

/** The same strategy started on many past dates and held for windowDays each. */
export interface RollingResult {
  windowDays: number;
  stepDays: number;
  points: { ts: number; returnPct: number; vsBtcPct: number; maxDrawdownPct: number }[];
  summary: { n: number; positivePct: number; beatBtcPct: number; p10: number; median: number; p90: number; worst: number; best: number };
}

export interface MonthlyReturn {
  month: string; // YYYY-MM
  returnPct: number;
}

/** A scheduled move as filled: index into config.schedule, the day, the portfolio value right after. */
export interface ExecutedMove {
  step: number;
  date: string; // YYYY-MM-DD
  valueUsd: number;
}

export interface BranchResult {
  equity: EquityPoint[];
  benchmarks: { btc: EquityPoint[]; usdc: EquityPoint[] };
  stats: BranchStats;
  /** Calendar-month returns (UTC); the first month runs from the start. Time-weighted with a cashflow. */
  monthly: MonthlyReturn[];
  /** Growth of the starting capital with cash flows taken out; only present with a cashflow. */
  twr?: EquityPoint[];
  /** Rolling start-date windows; absent for scheduled branches, rollingWindowDays 0 or too short a history. */
  rolling?: RollingResult;
  /** Scheduled moves that fell inside the replay, in fill order. Only with a schedule. */
  moves?: ExecutedMove[];
}

const DAY_MS = 86400000;

/** Thrown by simulate() when an allocation coin has no candle data at all —
 * priceAt() would fall back to 0 for it, and dividing initial capital by that
 * 0 poisons the whole equity curve with Infinity/NaN. Fail fast instead. */
export class NoPriceDataError extends Error {
  constructor(public readonly coin: string, message = `no price data for ${coin}`) {
    super(message);
    this.name = "NoPriceDataError";
  }
}

/**
 * Price of `coin` at-or-before `ts`, carrying the last known close forward
 * over gaps. Stablecoins are a constant $1 and need no candle data at all.
 * Before the first available candle, falls back to that first close (flat
 * backward extrapolation) rather than failing the whole simulation.
 */
function priceAt(coin: string, ts: number, series: DailyClose[] | undefined): number {
  if (STABLES.has(coin)) return 1;
  return candleAt(ts, series)?.c ?? 0;
}

function candleAt(ts: number, series: DailyClose[] | undefined): DailyClose | undefined {
  if (!series || series.length === 0) return undefined;
  // Last candle at or before ts (series ascending by ts); the first one when ts precedes them all.
  let lo = 0;
  let hi = series.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (series[mid]!.ts > ts) hi = mid;
    else lo = mid + 1;
  }
  return series[Math.max(0, lo - 1)]!;
}

// ponytail: perp legs are a deliberately thin model — no maintenance margin
// (liquidation only at 100% margin loss), no funding payments, no fees or
// slippage, and liquidation is checked on daily low/high (or close) only, not
// intraday paths. Add these if the simulated paths are ever traded on.
interface PerpLeg {
  margin: number;
  entryPx: number;
  sign: 1 | -1; // +1 long, -1 short
  lev: number;
}


/** margin + pnl; can go negative (the leg is then liquidated / floored at 0). */
function legEquity(leg: PerpLeg, px: number): number {
  return leg.margin + leg.sign * leg.margin * leg.lev * (px / leg.entryPx - 1);
}

/** Builds the daily grid the simulation runs on: BTC's own candle timestamps
 * (BTC is always fetched for the benchmark) filtered to startDate..endDate. */
function buildGrid(candlesByCoin: Record<string, DailyClose[]>, startMs: number, endMs = Infinity): number[] {
  const btc = candlesByCoin.BTC ?? [];
  return btc.map((c) => c.ts).filter((ts) => ts >= startMs && ts <= endMs);
}

function shouldRebalance(mode: BranchConfig["rebalance"], prevTs: number, ts: number): boolean {
  if (mode === "monthly") {
    const a = new Date(prevTs), b = new Date(ts);
    return a.getUTCFullYear() !== b.getUTCFullYear() || a.getUTCMonth() !== b.getUTCMonth();
  }
  if (mode === "weekly") {
    // Epoch-anchored weeks (bucket = floor(ts / 7 days)), not ISO/calendar
    // weeks: the Unix epoch (1970-01-01) was a Thursday, so the boundary
    // falls on every Thursday 00:00 UTC rather than Monday. Documented
    // behavior, not "fixed" — matches the grid's UTC daily buckets and is
    // stable/deterministic, just not calendar-week-anchored.
    return Math.floor(prevTs / (7 * DAY_MS)) !== Math.floor(ts / (7 * DAY_MS));
  }
  return false; // "none" and "threshold5pct" are handled by their own triggers
}

/**
 * Runs one portfolio (a set of weighted coin allocations) forward over the
 * grid, applying `rebalance` and `dca`. Reused for both the branch's own
 * allocations and single-asset benchmark curves (weight 100%, rebalance "none").
 */
interface RunOptions {
  costs?: BranchConfig["costs"];
  cashflow?: BranchConfig["cashflow"];
  /** Replaces the default entry fee (fee rate x the whole target notional): a scheduled move pays only on what changes. */
  entryFeeUsd?: number;
}

interface PortfolioRun {
  equity: EquityPoint[];
  /** Time-weighted unit index: 1 at the start (less the entry fee), cash flows taken out. */
  index: number[];
  feesUsd: number;
  /** External cash in minus cash out. */
  netFlowUsd: number;
  /** Funding paid by perp legs (negative = received). */
  fundingUsd: number;
  /** Signed notional per coin on the last day (spot and longs positive, shorts negative); stables left out. */
  exposure: Map<string, number>;
}

function runPortfolio(
  allocations: Allocation[],
  rebalance: BranchConfig["rebalance"],
  initialCapitalUsd: number,
  grid: number[],
  candlesByCoin: Record<string, DailyClose[]>,
  dca: NonNullable<BranchConfig["dca"]> = [],
  opts: RunOptions = {},
): PortfolioRun {
  const out: PortfolioRun = { equity: [], index: [], feesUsd: 0, netFlowUsd: 0, fundingUsd: 0, exposure: new Map() };
  if (grid.length === 0) return out;
  const cashflow = opts.cashflow;
  const price = (coin: string, ts: number) => priceAt(coin, ts, candlesByCoin[coin]);
  const t0 = grid[0]!;
  const feeRate = (opts.costs?.feeBps ?? 0) / 10000;
  const fundingPerDay = (opts.costs?.fundingAprPct ?? 0) / 100 / 365;
  // Traded notional per $ of capital put to work at the target weights (stables are cash, not a trade).
  const exposure = allocations.reduce((s, a) => s + (STABLES.has(a.coin) ? 0 : (a.weightPct / 100) * (a.leverage ?? 1)), 0);
  const entryFee = Math.min(initialCapitalUsd, opts.entryFeeUsd ?? feeRate * exposure * initialCapitalUsd);
  const capital = initialCapitalUsd - entryFee;
  out.feesUsd += entryFee;

  // qty[coin] in units of the asset for spot legs; USD is tracked as a "coin" priced at 1.
  const qty = new Map(
    allocations.filter((a) => !isPerp(a)).map((a) => [a.coin, ((a.weightPct / 100) * capital) / price(a.coin, t0)]),
  );
  // Perp leg state, parallel to `allocations` (null = spot leg).
  const legs: (PerpLeg | null)[] = allocations.map((a) =>
    isPerp(a)
      ? { margin: (a.weightPct / 100) * capital, entryPx: price(a.coin, t0), sign: a.side === "short" ? -1 : 1, lev: a.leverage ?? 1 }
      : null,
  );
  // DCA targets not already held as spot: held as spot from their first buy.
  const dcaOnly = [...new Set(dca.map((d) => d.coin))].filter((c) => !qty.has(c));
  for (const c of dcaOnly) qty.set(c, 0);

  const holding = (i: number, ts: number) => {
    const leg = legs[i], coin = allocations[i]!.coin;
    return leg ? Math.max(0, legEquity(leg, price(coin, ts))) : qty.get(coin)! * price(coin, ts);
  };
  // Current notional of a leg (what a trade back to target is measured against).
  const notional = (i: number, ts: number) => {
    const leg = legs[i], coin = allocations[i]!.coin;
    if (STABLES.has(coin)) return 0;
    if (!leg) return qty.get(coin)! * price(coin, ts);
    return legEquity(leg, price(coin, ts)) > 0 ? leg.margin * leg.lev * (price(coin, ts) / leg.entryPx) : 0;
  };

  let prevTs = t0;
  let prevValue = 0;
  for (const ts of grid) {
    if (ts !== t0) {
      // Funding accrues on the open notional for the days since the last grid point; it comes out of margin.
      if (fundingPerDay !== 0) {
        const days = (ts - prevTs) / DAY_MS;
        legs.forEach((leg, i) => {
          if (!leg || leg.margin <= 0) return;
          const cost = leg.sign * notional(i, ts) * fundingPerDay * days;
          leg.margin -= cost;
          out.fundingUsd += cost;
        });
      }
      // Liquidation on the day's adverse extreme (low for longs, high for
      // shorts) when the candle has it, else the close. Skipped on day 0: the
      // legs enter at that day's close, after its low/high happened. A zeroed
      // margin keeps the leg at 0 until a rebalance re-funds it.
      legs.forEach((leg, i) => {
        if (!leg) return;
        const c = candleAt(ts, candlesByCoin[allocations[i]!.coin]);
        const extreme = c && c.ts === ts ? (leg.sign > 0 ? c.l : c.h) : undefined;
        if (legEquity(leg, extreme ?? price(allocations[i]!.coin, ts)) <= 0) leg.margin = 0;
      });
    }

    let value = 0;
    for (let i = 0; i < allocations.length; i++) value += holding(i, ts);
    // Coins held only via DCA sit outside the weighted allocations: a rebalance leaves them alone.
    let dcaValue = 0;
    for (const c of dcaOnly) dcaValue += qty.get(c)! * price(c, ts);
    const base = value;
    value += dcaValue;

    const drifted = shouldRebalance(rebalance, prevTs, ts);
    const thresholdBreached =
      rebalance === "threshold5pct" &&
      allocations.some((a, i) => Math.abs(holding(i, ts) / base - a.weightPct / 100) > 0.05);

    if (drifted || thresholdBreached) {
      // Fee on the notional actually traded back to target, then the targets are set on what is left.
      let target = base;
      if (feeRate > 0) {
        let turnover = 0;
        allocations.forEach((a, i) => {
          if (!STABLES.has(a.coin)) turnover += Math.abs((a.weightPct / 100) * base * (a.leverage ?? 1) - notional(i, ts));
        });
        const fee = Math.min(base, feeRate * turnover);
        target = base - fee;
        value -= fee;
        out.feesUsd += fee;
      }
      // Perp legs realize their PnL into the total and re-enter at today's price.
      allocations.forEach((a, i) => {
        const leg = legs[i];
        if (leg) {
          leg.margin = (a.weightPct / 100) * target;
          leg.entryPx = price(a.coin, ts);
        } else qty.set(a.coin, ((a.weightPct / 100) * target) / price(a.coin, ts));
      });
    }

    // Self-financing DCA: on each period boundary move amountUsd from the
    // stable sleeve (USDC, then USDT) into spot at today's close; a short
    // sleeve buys what is left, an empty one buys nothing. The first buy is on
    // the first boundary *after* the start (day 0 is never a boundary, same as
    // rebalancing), so "weekly since Jan" doesn't double-buy on day 0.
    for (const d of dca) {
      if (!shouldRebalance(d.every, prevTs, ts)) continue;
      let spent = 0;
      for (const s of STABLES) {
        const take = Math.min(d.amountUsd - spent, qty.get(s) ?? 0);
        if (take <= 0) continue;
        qty.set(s, qty.get(s)! - take);
        spent += take;
      }
      const fee = feeRate * spent;
      if (fee > 0) {
        value -= fee;
        out.feesUsd += fee;
      }
      qty.set(d.coin, qty.get(d.coin)! + (spent - fee) / price(d.coin, ts));
    }

    // External cash: a contribution is invested at the target weights (perp legs realize and re-enter,
    // like a rebalance); a withdrawal sells the same fraction of every holding. Fees come out of the flow.
    let flow = 0;
    if (cashflow && shouldRebalance(cashflow.every, prevTs, ts)) {
      if (cashflow.amountUsd > 0) {
        const fee = feeRate * exposure * cashflow.amountUsd;
        const net = cashflow.amountUsd - fee;
        allocations.forEach((a, i) => {
          const leg = legs[i];
          const add = (a.weightPct / 100) * net;
          if (leg) {
            const px = price(a.coin, ts);
            leg.margin = Math.max(0, legEquity(leg, px)) + add;
            leg.entryPx = px;
          } else qty.set(a.coin, qty.get(a.coin)! + add / price(a.coin, ts));
        });
        flow = cashflow.amountUsd;
        value += net;
        out.feesUsd += fee;
      } else if (value > 0) {
        const gross = Math.min(-cashflow.amountUsd, value);
        const f = gross / value;
        let sold = 0;
        allocations.forEach((_, i) => (sold += notional(i, ts) * f));
        for (const c of dcaOnly) sold += qty.get(c)! * price(c, ts) * f;
        const fee = Math.min(gross, feeRate * sold);
        for (const [c, q] of qty) qty.set(c, q * (1 - f));
        for (const leg of legs) if (leg) leg.margin *= 1 - f;
        flow = -(gross - fee);
        value -= gross;
        out.feesUsd += fee;
      }
      out.netFlowUsd += flow;
    }

    out.equity.push({ ts, value });
    const prevIndex = out.index.at(-1);
    out.index.push(
      prevIndex === undefined ? (initialCapitalUsd > 0 ? capital / initialCapitalUsd : 0) : prevValue > 0 ? prevIndex * ((value - flow) / prevValue) : prevIndex,
    );
    prevValue = value;
    prevTs = ts;
  }
  const last = grid.at(-1)!;
  const add = (coin: string, n: number) => out.exposure.set(coin, (out.exposure.get(coin) ?? 0) + n);
  allocations.forEach((a, i) => {
    if (!STABLES.has(a.coin)) add(a.coin, (legs[i]?.sign ?? 1) * notional(i, last));
  });
  for (const c of dcaOnly) add(c, qty.get(c)! * price(c, last));
  return out;
}

/** The grid index each scheduled step fills on, or undefined when its window has no day in the grid.
 * A plain step fills on the first grid day at or after `date`; a step with `until` on the lowest (or highest)
 * close of `ref` between `date` and `until`, the earliest such day on a tie. */
export function resolveSchedule(
  schedule: NonNullable<BranchConfig["schedule"]>,
  candlesByCoin: Record<string, DailyClose[]>,
  grid: number[],
): (number | undefined)[] {
  return schedule.map((s) => {
    const from = Date.parse(s.date);
    if (!s.until) {
      const i = grid.findIndex((ts) => ts >= from);
      return i < 0 ? undefined : i;
    }
    const to = Date.parse(s.until);
    const ref = s.ref ?? "BTC";
    const sign = s.at === "high" ? -1 : 1;
    let best: number | undefined;
    let bestPx = Infinity;
    grid.forEach((ts, i) => {
      if (ts < from || ts > to) return;
      const px = sign * priceAt(ref, ts, candlesByCoin[ref]);
      if (px < bestPx) {
        bestPx = px;
        best = i;
      }
    });
    return best;
  });
}

/** Runs the starting allocations, then each filled move's, on its slice of the grid. A phase runs up to and including
 * the day of the next move, so that close values the old holdings and the next phase starts from that value. A move on
 * day 0 replaces the starting allocations; of two on one day the later step wins. */
function runScheduled(config: BranchConfig, grid: number[], candlesByCoin: Record<string, DailyClose[]>, opts: RunOptions) {
  const filled = resolveSchedule(config.schedule!, candlesByCoin, grid);
  const phases: { from: number; allocations: Allocation[]; step?: number }[] = [{ from: 0, allocations: config.allocations }];
  const order = filled
    .map((from, step) => ({ from, step }))
    .filter((p): p is { from: number; step: number } => p.from !== undefined)
    .sort((a, b) => a.from - b.from || a.step - b.step);
  for (const { from, step } of order) {
    const p = { from, allocations: config.schedule![step]!.allocations, step };
    if (phases.at(-1)!.from === from) phases[phases.length - 1] = p;
    else phases.push(p);
  }
  const equity: EquityPoint[] = [];
  const index: number[] = [];
  const moves: ExecutedMove[] = [];
  let netFlowUsd = 0;
  let scale = 1; // the stitched index on the day the phase starts, before the move
  const feeRate = (opts.costs?.feeBps ?? 0) / 10000;
  let feesUsd = 0;
  let fundingUsd = 0;
  let prevExposure: Map<string, number> | undefined;
  let capital = config.initialCapitalUsd;
  phases.forEach((ph, k) => {
    const slice = grid.slice(ph.from, (phases[k + 1]?.from ?? grid.length - 1) + 1);
    if (capital <= 0) {
      // Wiped out: nothing left to move. The slice's first day is the previous phase's last point.
      for (const ts of slice.slice(1)) {
        equity.push({ ts, value: 0 });
        index.push(0);
      }
      return;
    }
    // A move pays the fee rate on the change in signed notional per coin: keeping a position open costs nothing.
    let entryFeeUsd: number | undefined;
    if (prevExposure) {
      const target = new Map<string, number>();
      for (const a of ph.allocations) {
        if (STABLES.has(a.coin)) continue;
        target.set(a.coin, (target.get(a.coin) ?? 0) + (a.side === "short" ? -1 : 1) * (a.weightPct / 100) * capital * (a.leverage ?? 1));
      }
      let turnover = 0;
      for (const c of new Set([...target.keys(), ...prevExposure.keys()])) turnover += Math.abs((target.get(c) ?? 0) - (prevExposure.get(c) ?? 0));
      entryFeeUsd = feeRate * turnover;
    }
    const run = runPortfolio(ph.allocations, config.rebalance, capital, slice, candlesByCoin, config.dca, { ...opts, entryFeeUsd });
    if (k > 0) {
      // The move day: replaced by the value after the move.
      equity.pop();
      index.pop();
    }
    if (ph.step !== undefined) moves.push({ step: ph.step, date: new Date(slice[0]!).toISOString().slice(0, 10), valueUsd: run.equity[0]!.value });
    equity.push(...run.equity);
    index.push(...run.index.map((v) => v * scale));
    scale = index.at(-1)!;
    netFlowUsd += run.netFlowUsd;
    feesUsd += run.feesUsd;
    fundingUsd += run.fundingUsd;
    capital = run.equity.at(-1)!.value;
    prevExposure = run.exposure;
  });
  return { equity, index, moves, feesUsd, fundingUsd, netFlowUsd };
}

/** What the branch holds at the end: the last scheduled move's allocations, else the starting ones. */
export function finalAllocations(config: BranchConfig): Allocation[] {
  const last = [...(config.schedule ?? [])].sort((a, b) => Date.parse(a.date) - Date.parse(b.date)).at(-1);
  return last?.allocations ?? config.allocations;
}

function maxDrawdownPct(equity: EquityPoint[]): number {
  let peak = -Infinity;
  let worst = 0;
  for (const p of equity) {
    if (p.value > peak) peak = p.value;
    if (peak > 0) worst = Math.max(worst, (peak - p.value) / peak);
  }
  return worst * 100;
}

/** Annualized vol, Sharpe and Sortino of daily returns (365-day year, zero risk-free rate). Same as hypertrade's. */
export function riskStats(equity: EquityPoint[]): { volPct: number; sharpe: number; sortino: number } {
  const r: number[] = [];
  for (let i = 1; i < equity.length; i++) r.push(equity[i - 1]!.value > 0 ? equity[i]!.value / equity[i - 1]!.value - 1 : 0);
  const n = r.length;
  if (n < 2) return { volPct: 0, sharpe: 0, sortino: 0 };
  const mean = r.reduce((a, x) => a + x, 0) / n;
  const sd = Math.sqrt(r.reduce((a, x) => a + (x - mean) ** 2, 0) / (n - 1));
  const down = Math.sqrt(r.reduce((a, x) => a + Math.min(0, x) ** 2, 0) / n);
  const ann = Math.sqrt(365);
  return { volPct: sd * ann * 100, sharpe: sd > 0 ? (mean / sd) * ann : 0, sortino: down > 0 ? (mean / down) * ann : 0 };
}

/** Longest run, in days, from a high until the value first gets back to it (or the end). */
export function longestDrawdownDays(points: EquityPoint[]): number {
  let peak = -Infinity;
  let peakTs = points[0]?.ts ?? 0;
  let longest = 0;
  for (const p of points) {
    if (p.value >= peak) {
      peak = p.value;
      peakTs = p.ts;
    } else longest = Math.max(longest, (p.ts - peakTs) / DAY_MS);
  }
  return Math.round(longest);
}

/** Calendar-month returns (UTC) of a value curve; the first month runs from the first point. */
export function monthlyReturns(points: EquityPoint[]): MonthlyReturn[] {
  const out: MonthlyReturn[] = [];
  let open = points[0]?.value;
  for (let i = 0; i < points.length; i++) {
    const p = points[i]!;
    const month = new Date(p.ts).toISOString().slice(0, 7);
    const next = points[i + 1];
    if (next && new Date(next.ts).toISOString().slice(0, 7) === month) continue;
    out.push({ month, returnPct: open && open > 0 ? (p.value / open - 1) * 100 : 0 });
    open = p.value;
  }
  return out;
}

function cagrPct(initial: number, final: number, firstTs: number, lastTs: number): number {
  const days = (lastTs - firstTs) / DAY_MS;
  if (days <= 0 || initial <= 0) return 0;
  return ((final / initial) ** (365 / days) - 1) * 100;
}

export function simulate(config: BranchConfig, candlesByCoin: Record<string, DailyClose[]>): BranchResult {
  return simulateFull(config, candlesByCoin).result;
}

export interface FullSimulation {
  result: BranchResult;
  /** Daily time-weighted returns of the branch: the history a bootstrap projection resamples. */
  dailyReturns: number[];
}

export function simulateFull(config: BranchConfig, candlesByCoin: Record<string, DailyClose[]>): FullSimulation {
  const moveCoins = (config.schedule ?? []).flatMap((s) => [...s.allocations.map((a) => a.coin), ...(s.until ? [s.ref ?? "BTC"] : [])]);
  for (const coin of [...config.allocations.map((a) => a.coin), ...(config.dca ?? []).map((d) => d.coin), ...moveCoins]) {
    if (STABLES.has(coin)) continue;
    if (!candlesByCoin[coin] || candlesByCoin[coin]!.length === 0) throw new NoPriceDataError(coin);
  }

  const startMs = Date.parse(config.startDate);
  const grid = buildGrid(candlesByCoin, startMs, config.endDate ? Date.parse(config.endDate) : Infinity);
  if (grid.length === 0) throw new NoPriceDataError("BTC", "no price history in range");

  const opts: RunOptions = { costs: config.costs, cashflow: config.cashflow };
  const scheduled = config.schedule?.length ? runScheduled(config, grid, candlesByCoin, opts) : undefined;
  const run = scheduled ?? runPortfolio(config.allocations, config.rebalance, config.initialCapitalUsd, grid, candlesByCoin, config.dca, opts);
  const equity = run.equity;
  // The benchmarks pay the same fee rate (no funding: they hold spot), so "vs BTC" compares like with like.
  // They get the same cash flows too.
  const bench = { costs: config.costs && { feeBps: config.costs.feeBps }, cashflow: config.cashflow };
  const btc = runPortfolio([{ coin: "BTC", weightPct: 100 }], "none", config.initialCapitalUsd, grid, candlesByCoin, [], bench).equity;
  const usdc = runPortfolio([{ coin: "USDC", weightPct: 100 }], "none", config.initialCapitalUsd, grid, candlesByCoin, [], bench).equity;

  const finalValue = equity.at(-1)?.value ?? config.initialCapitalUsd;
  const btcFinal = btc.at(-1)?.value ?? config.initialCapitalUsd;
  const usdcFinal = usdc.at(-1)?.value ?? config.initialCapitalUsd;
  const cap = config.initialCapitalUsd;
  // With external cash the curve mixes performance and deposits: growth stats come from the time-weighted index.
  const twr = config.cashflow ? run.index.map((v, i) => ({ ts: grid[i]!, value: v * cap })) : undefined;
  const growth = twr ?? equity;
  const finalIndex = run.index.at(-1) ?? 1;
  const cagr = grid.length < 2 ? 0 : twr ? cagrPct(1, finalIndex, grid[0]!, grid.at(-1)!) : cagrPct(cap, finalValue, grid[0]!, grid.at(-1)!);
  const maxDd = maxDrawdownPct(growth);
  const spanDays = grid.length > 1 ? (grid.at(-1)! - grid[0]!) / DAY_MS : 0;

  const result: BranchResult = {
    equity,
    benchmarks: { btc, usdc },
    stats: {
      finalValue,
      cagrPct: cagr,
      maxDrawdownPct: maxDd,
      vsBtcPct: btcFinal > 0 ? (finalValue / btcFinal - 1) * 100 : 0,
      vsUsdcPct: usdcFinal > 0 ? (finalValue / usdcFinal - 1) * 100 : 0,
      twrPct: (finalIndex - 1) * 100,
      ...riskStats(growth),
      calmar: maxDd > 0 ? cagr / maxDd : 0,
      longestDrawdownDays: longestDrawdownDays(growth),
      feesUsd: run.feesUsd,
      fundingUsd: run.fundingUsd,
      netFlowUsd: run.netFlowUsd,
    },
    monthly: monthlyReturns(growth),
    ...(twr && { twr }),
    ...(scheduled && { moves: scheduled.moves }),
  };
  // Scheduled moves sit on fixed dates, so replaying the config from other start dates means nothing.
  const dailyReturns: number[] = [];
  for (let k = 1; k < run.index.length; k++) dailyReturns.push(run.index[k - 1]! > 0 ? run.index[k]! / run.index[k - 1]! - 1 : 0);
  if (scheduled) return { result, dailyReturns };
  const rolling = rollingWindows(config, candlesByCoin, grid, config.rollingWindowDays ?? defaultRollingWindow(spanDays));
  if (rolling) result.rolling = rolling;
  return { result, dailyReturns };
}

function quantile(sorted: number[], p: number): number {
  return sorted[Math.floor(p * (sorted.length - 1))]!;
}

/** Window length when the config does not set one: the longest of 365/90/30 days that fits twice in the history. */
export function defaultRollingWindow(spanDays: number): number {
  return [365, 90, 30].find((w) => spanDays >= 2 * w) ?? 0;
}

const MAX_ROLLING_STARTS = 260;

/**
 * Re-runs the strategy from every stepDays-th day of the grid, each held windowDays, and reports the time-weighted
 * return of each start against holding BTC over the same window. Windows overlap, so the starts are not independent
 * samples. Same as hypertrade's.
 */
function rollingWindows(config: BranchConfig, candlesByCoin: Record<string, DailyClose[]>, grid: number[], windowDays: number): RollingResult | undefined {
  if (windowDays <= 0 || grid.length < 2) return undefined;
  const last = grid.at(-1)!;
  const window = windowDays * DAY_MS;
  const starts = grid.filter((ts) => ts + window <= last);
  if (starts.length < 2) return undefined;
  const step = Math.max(7, Math.ceil(starts.length / MAX_ROLLING_STARTS));
  const btc = (ts: number) => priceAt("BTC", ts, candlesByCoin.BTC);
  const opts: RunOptions = { costs: config.costs, cashflow: config.cashflow };
  const points: RollingResult["points"] = [];
  let end = 0;
  for (let i = 0; i < starts.length; i += step) {
    const from = starts[i]!;
    while (end + 1 < grid.length && grid[end + 1]! <= from + window) end++;
    const slice = grid.slice(i, end + 1); // starts is a prefix of grid, so index i is `from`
    const run = runPortfolio(config.allocations, config.rebalance, config.initialCapitalUsd, slice, candlesByCoin, config.dca, opts);
    const growth = run.index.at(-1)!;
    const btcGrowth = btc(slice.at(-1)!) / btc(from);
    points.push({
      ts: from,
      returnPct: (growth - 1) * 100,
      vsBtcPct: btcGrowth > 0 ? (growth / btcGrowth - 1) * 100 : 0,
      maxDrawdownPct: maxDrawdownPct(run.index.map((v, k) => ({ ts: slice[k]!, value: v }))),
    });
  }
  const sorted = points.map((p) => p.returnPct).sort((a, b) => a - b);
  const n = points.length;
  return {
    windowDays,
    stepDays: step,
    points,
    summary: {
      n,
      positivePct: (points.filter((p) => p.returnPct > 0).length / n) * 100,
      beatBtcPct: (points.filter((p) => p.vsBtcPct > 0).length / n) * 100,
      p10: quantile(sorted, 0.1),
      median: quantile(sorted, 0.5),
      p90: quantile(sorted, 0.9),
      worst: sorted[0]!,
      best: sorted.at(-1)!,
    },
  };
}

// ---------- forward Monte Carlo ----------
// hypertrade's src/server/sim/montecarlo.ts as it is: GBM on typed assumptions, or a block bootstrap of the branch's
// own daily returns (which carries perp legs, fees and funding), with the cash flow continued forward.

export interface ProjectionSummary {
  method: "gbm" | "bootstrap";
  /** Value now plus every projected cash flow: what has been put in by the horizon. */
  investedUsd: number;
  finalP10: number;
  finalMedian: number;
  finalP90: number;
  /** Share of paths ending below investedUsd. */
  lossPct: number;
  /** Share of paths ending at or above the scenario's targetUsd (absent without a target). */
  targetPct?: number;
  /** Share of paths that ran out of money (only with withdrawals). */
  depletedPct?: number;
}

export interface MonteCarloResult {
  median: EquityPoint[];
  p10: EquityPoint[];
  p90: EquityPoint[];
  p25?: EquityPoint[];
  p75?: EquityPoint[];
  summary?: ProjectionSummary;
}

export interface MonteCarloOptions {
  /** Daily returns to resample when scenario.method is "bootstrap". */
  history?: number[];
  /** External cash continued past today on the same schedule (fees are not modelled forward). */
  cashflow?: BranchConfig["cashflow"];
}

/** Fewest historical daily returns a bootstrap projection accepts. */
export const MIN_BOOTSTRAP_DAYS = 60;

const MAX_PATHS = 500;

/** mulberry32 seeded PRNG — deterministic, ~10 lines, no dependency. */
function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Box-Muller standard normal sample from a uniform(0,1) generator. */
function nextGaussian(rand: () => number): number {
  const u1 = Math.max(rand(), Number.EPSILON);
  const u2 = rand();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

function percentile(sorted: number[], p: number): number {
  const idx = Math.floor(p * (sorted.length - 1));
  return sorted[idx]!;
}

/**
 * Forward Monte Carlo of the portfolio value, two ways:
 * - "gbm" (default): per-coin {return, vol} assumptions are weight-blended into one synthetic asset
 *   (return: weighted sum; vol: weighted sum-of-squares, i.e. zero cross-asset correlation) rather
 *   than simulating each coin's path and re-applying the rebalance rule every step.
 *   ponytail: documented simplification — real per-coin paths + rebalance if scenario accuracy
 *   across correlated assets ever matters.
 * - "bootstrap": each path strings together random blocks of `blockDays` consecutive daily returns
 *   from the branch's own simulated history, so fat tails, volatility clustering, perp legs, fees and
 *   funding carry over as they happened. It can only replay what the history contains.
 * A cashflow keeps adding (or withdrawing) on the same weekly/monthly boundaries; a path that hits 0
 * stays at 0.
 */
export function runMonteCarlo(
  scenario: NonNullable<BranchConfig["scenario"]>,
  allocations: BranchConfig["allocations"],
  initialValueUsd: number,
  startTs: number,
  seed = 1,
  opts: MonteCarloOptions = {},
): MonteCarloResult {
  const method = scenario.method ?? "gbm";
  const paths = Math.min(scenario.paths, MAX_PATHS);
  const rand = mulberry32(seed);
  const history = opts.history ?? [];
  if (method === "bootstrap" && history.length < MIN_BOOTSTRAP_DAYS) {
    throw new Error(`bootstrap needs at least ${MIN_BOOTSTRAP_DAYS} days of history, got ${history.length}`);
  }

  // One growth-factor generator per path, so a bootstrap block never straddles two paths.
  let newPath: () => () => number;
  if (method === "bootstrap") {
    const block = Math.min(scenario.blockDays ?? 10, history.length);
    newPath = () => {
      let pos = 0;
      let left = 0;
      return () => {
        if (left === 0) {
          pos = Math.floor(rand() * (history.length - block + 1));
          left = block;
        }
        left--;
        return 1 + history[pos++]!;
      };
    };
  } else {
    const byCoin = new Map(scenario.assumptions.map((a) => [a.coin, a]));
    let annualReturnPct = 0;
    let varianceSum = 0;
    for (const a of allocations) {
      const w = a.weightPct / 100;
      const assumption = byCoin.get(a.coin);
      if (!assumption) continue; // stablecoins / unmodeled coins contribute 0 return & vol
      annualReturnPct += w * assumption.annualReturnPct;
      varianceSum += (w * assumption.annualVolPct) ** 2;
    }
    const mu = annualReturnPct / 100;
    const sigma = Math.sqrt(varianceSum) / 100;
    const dt = 1 / 365;
    const gbm = () => Math.exp((mu - 0.5 * sigma * sigma) * dt + sigma * Math.sqrt(dt) * nextGaussian(rand));
    newPath = () => gbm;
  }

  // Cash flow per day index (same for every path).
  const flows = new Array<number>(scenario.horizonDays + 1).fill(0);
  if (opts.cashflow) {
    for (let d = 1; d <= scenario.horizonDays; d++) {
      if (shouldRebalance(opts.cashflow.every, startTs + (d - 1) * DAY_MS, startTs + d * DAY_MS)) flows[d] = opts.cashflow.amountUsd;
    }
  }
  const investedUsd = initialValueUsd + flows.reduce((s, f) => s + f, 0);

  // values[day][path]; paths are generated one at a time so a bootstrap block stays within one path.
  const values: number[][] = Array.from({ length: scenario.horizonDays + 1 }, () => new Array<number>(paths));
  let depleted = 0;
  for (let p = 0; p < paths; p++) {
    let v = initialValueUsd;
    let broke = false;
    values[0]![p] = v;
    const step = newPath();
    for (let d = 1; d <= scenario.horizonDays; d++) {
      v = Math.max(0, v * step() + flows[d]!);
      if (v === 0 && flows[d]! < 0) broke = true;
      values[d]![p] = v;
    }
    if (broke) depleted++;
  }

  const median: EquityPoint[] = [], p10: EquityPoint[] = [], p90: EquityPoint[] = [], p25: EquityPoint[] = [], p75: EquityPoint[] = [];
  for (let d = 0; d <= scenario.horizonDays; d++) {
    const ts = startTs + d * DAY_MS;
    const sorted = values[d]!.sort((a, b) => a - b);
    median.push({ ts, value: percentile(sorted, 0.5) });
    p10.push({ ts, value: percentile(sorted, 0.1) });
    p90.push({ ts, value: percentile(sorted, 0.9) });
    p25.push({ ts, value: percentile(sorted, 0.25) });
    p75.push({ ts, value: percentile(sorted, 0.75) });
  }
  const finals = values.at(-1)!;
  const share = (pred: (v: number) => boolean) => (finals.filter(pred).length / paths) * 100;
  return {
    median,
    p10,
    p90,
    p25,
    p75,
    summary: {
      method,
      investedUsd,
      finalP10: percentile(finals, 0.1),
      finalMedian: percentile(finals, 0.5),
      finalP90: percentile(finals, 0.9),
      lossPct: share((v) => v < investedUsd),
      ...(scenario.targetUsd !== undefined && { targetPct: share((v) => v >= scenario.targetUsd!) }),
      ...(opts.cashflow && opts.cashflow.amountUsd < 0 && { depletedPct: (depleted / paths) * 100 }),
    },
  };
}

export type SimResult = BranchResult & { montecarlo?: MonteCarloResult; warnings: string[] };

export const PERP_PROJECTION_SKIPPED =
  "Projection skipped: the assumption (gbm) projection models unlevered long-only portfolios, and this branch has a short or levered leg. Use method bootstrap for perp legs.";

/** Replay plus, when the branch has a scenario, the Monte Carlo fan from its final value. The gbm fan blends weights as
 * if every leg were unlevered spot, so a branch with a short or levered leg gets a warning instead of a fan that would
 * understate its range; the bootstrap resamples the branch's own returns, so it covers them. May throw NoPriceDataError. */
export function runBranch(config: BranchConfig, candles: Record<string, DailyClose[]>, now: number): SimResult {
  const { result: r, dailyReturns } = simulateFull(config, candles);
  const result = { ...r, warnings: [] as string[] };
  const scenario = config.scenario;
  if (!scenario) return result;
  const phases = [config.allocations, ...(config.schedule ?? []).map((s) => s.allocations)];
  if (scenario.method !== "bootstrap" && phases.some((p) => p.some(isPerp))) return { ...result, warnings: [PERP_PROJECTION_SKIPPED] };
  if (scenario.method === "bootstrap" && dailyReturns.length < MIN_BOOTSTRAP_DAYS) {
    return { ...result, warnings: [`Projection skipped: resampling history needs at least ${MIN_BOOTSTRAP_DAYS} days, the branch has ${dailyReturns.length}.`] };
  }
  const montecarlo = runMonteCarlo(scenario, finalAllocations(config), result.stats.finalValue, now, 1, { history: dailyReturns, cashflow: config.cashflow });
  return { ...result, montecarlo };
}
