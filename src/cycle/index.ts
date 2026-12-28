// The cycle overlay, computed here instead of read from hl-cycles' published site. Inputs are BTC daily closes and
// realized cap (CoinMetrics), four bitcoin-data metrics and DefiLlama's stablecoin supply; the model is a port of
// hl-cycles' HTF phase, Vector regime and Wall-of-Cost phase. The model is in htf.ts and vector.ts, the sources in
// sources.ts. `refreshCycle` keeps the result for a UTC day because bitcoin-data allows 15 keyless calls a day.
import type { Fetch } from "../http.ts";
import type { CycleOverlay } from "../regime.ts";
import { DAY } from "./indicators.ts";
import { cycleHistory, type CycleHistory } from "./history.ts";
import { computeHtf } from "./htf.ts";
import { fetchBitcoinData, fetchCoinMetrics, fetchStablecoins, type SeriesMap } from "./sources.ts";
import { computeRegime, makeCtx, wocPhase } from "./vector.ts";
import type { Row } from "./indicators.ts";

export type CycleInputs = {
  /** BTC daily closes, one row per UTC day start. */
  price: Row[];
  /** sth-realized-price, true-market-mean, sth-sopr, etf-flow-btc, totalStablecoinMcapUSD, RealizedCapUSD. */
  series: SeriesMap;
};

/** `tries`: fetches made on the UTC day of `at` (absent on caches written before it existed: read as 1). `history`: past
 * cycles beside this one, for the Regime page only; absent on a cache from before it existed, which is fetched again.
 * `board`: this fetch's inputs were handed to `keep` (src/cycle/board.ts). */
export type CycleCache = { at: number; overlay: CycleOverlay | null; error: string | null; tries?: number; history?: CycleHistory | null; board?: true };

type Env = Record<string, string | undefined>;

const iso = (t: number) => new Date(t).toISOString().slice(0, 10);
const round3 = (v: number | null | undefined) => (v == null || !Number.isFinite(v) ? null : Math.round(v * 1000) / 1000);
/** After a failed or partial fetch the next try waits this long. */
export const CYCLE_RETRY_MS = 3_600_000;
/** Fetches per UTC day at most. Each one makes 4 bitcoin-data calls, whose keyless limit is 15 a day. */
export const CYCLE_MAX_TRIES = 3;

export const emptyOverlay = (): CycleOverlay => ({ vectorState: null, vectorSince: null, riskOff: null, wocPhase: null, htfPhase: null, compass: null, asOf: null, source: "tradespace" });

/** The overlay as of the last closed day in `inputs.price`. Pure. */
export function computeCycle(inputs: CycleInputs, now: number): CycleOverlay {
  const htf = computeHtf(inputs.price.map((r) => ({ t: r.t, c: r.v })), now);
  const n = htf.length;
  if (!n) return emptyOverlay();
  const L = n - 1;
  const spine = htf.map((p) => p.t);
  const price = htf.map((p) => p.c);
  const reg = computeRegime(makeCtx(spine, price, inputs.series));
  return {
    vectorState: reg.cur,
    vectorSince: reg.since != null ? iso(reg.since) : null,
    riskOff: round3(reg.riskOff[L]),
    wocPhase: wocPhase(price[L]!, reg.sth[L] ?? null, reg.tmm[L] ?? null),
    htfPhase: htf[L]!.phase,
    compass: null,
    asOf: iso(spine[L]!),
    source: "tradespace",
  };
}

/** Past cycles and the current one, from the price alone. Pure. */
export const computeHistory = (inputs: CycleInputs, now: number) => cycleHistory(computeHtf(inputs.price.map((r) => ({ t: r.t, c: r.v })), now));

/** Fetches every input. Never throws: what failed is named in `errors`, and a failed source leaves its series out. */
export async function fetchCycleInputs(f: Fetch, env: Env = {}): Promise<{ inputs: CycleInputs; errors: string[] }> {
  const token = env.BGEOMETRICS_TOKEN?.trim() || undefined;
  // bitcoin-data is sequential inside (one call per metric); the other two sources run beside it.
  const [cm, stables, bg] = await Promise.all([fetchCoinMetrics(f), fetchStablecoins(f), fetchBitcoinData(f, token)]);
  const { PriceUSD, ...cmRest } = cm.series;
  return {
    inputs: { price: PriceUSD ?? [], series: { ...cmRest, ...stables.series, ...bg.series } },
    errors: [...cm.errors, ...stables.errors, ...bg.errors],
  };
}

/** The cache entry that was fetched later (either may be missing). */
export function newerCache(a: CycleCache | null | undefined, b: CycleCache | null | undefined): CycleCache | null {
  if (!a) return b ?? null;
  if (!b) return a;
  return b.at > a.at ? b : a;
}

/** Gets a complete fetch's inputs, for the page's board. It returns at once and works on its own: this read never waits for it. */
export type KeepInputs = (inputs: CycleInputs, now: number) => void;

/**
 * The cache if it still answers, else a fresh fetch and recompute. A fetch with no errors holds for the rest of its UTC
 * day; one with errors is tried again after an hour. On an incomplete fetch the previous overlay is kept and the error
 * recorded. Never throws.
 */
export async function refreshCycle(cache: CycleCache | null, deps: { fetch: Fetch; env: Env; now: number; keep?: KeepInputs }): Promise<CycleCache> {
  const { now } = deps;
  const sameDay = !!cache && Math.floor(cache.at / DAY) === Math.floor(now / DAY) && now - cache.at >= 0;
  if (cache && sameDay) {
    if ((!cache.error && cache.history !== undefined && (!deps.keep || cache.board)) || now - cache.at < CYCLE_RETRY_MS || (cache.tries ?? 1) >= CYCLE_MAX_TRIES) return cache;
  }
  const tries = (sameDay ? (cache!.tries ?? 1) : 0) + 1;
  try {
    const { inputs, errors } = await fetchCycleInputs(deps.fetch, deps.env);
    const error = errors.length ? errors.join("; ") : null;
    // The history needs the price only, so it moves on when another source failed.
    const history = (inputs.price.length ? computeHistory(inputs, now) : null) ?? cache?.history ?? null;
    if (error && cache?.overlay) return { at: now, overlay: cache.overlay, error, tries, history };
    if (!inputs.price.length) return { at: now, overlay: cache?.overlay ?? null, error: error ?? "no price history", tries, history };
    const overlay = computeCycle(inputs, now);
    if (!error && deps.keep) {
      deps.keep(inputs, now);
      return { at: now, overlay, error, tries, history, board: true };
    }
    return { at: now, overlay, error, tries, history };
  } catch (e) {
    return { at: now, overlay: cache?.overlay ?? null, error: e instanceof Error ? e.message : String(e), tries, history: cache?.history ?? null };
  }
}
