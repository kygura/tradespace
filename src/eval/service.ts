// What GET /api/eval serves (docs/eval.md §8): per asset, today's regime, the path fan with level odds, and how each
// tracked spec (core/champions.ts) did over the last year and what it holds today. Read only: it places no orders.
import { CHAMPIONS } from "./core/champions.ts";
import { evaluate, type Metrics } from "./core/objective.ts";
import { EVAL_ASSETS, medianRatio, realizedVol, type EvalPanel } from "./core/panel.ts";
import { simulatePaths, type PathResult } from "./core/paths.ts";
import { labelRegimes, type Regime } from "./core/regimes.ts";
import { positions, specKey, type StrategySpec } from "./core/strategies.ts";
import { costOf, levelsFor, type LiveMarket, type NamedLevel, type readLive } from "./levels.ts";
import { panelOf, type EvalStore } from "./store.ts";

export interface ChampionView {
  name: string;
  why: string;
  key: string;
  spec: StrategySpec;
  /** Position on the last day (information, not an order). */
  now: number;
  lastYear: Pick<Metrics, "sharpe" | "maxDD" | "totalReturn" | "exposure" | "ivCarry">;
}

export interface AssetView {
  asset: string;
  /** The last daily close: the regime, the moves and the rules are read from closes to here. */
  asOf: string;
  /** The live price, or that close when `live` is false. */
  spot: number;
  live: boolean;
  regime: Regime;
  ivSource: EvalPanel["ivSource"];
  /** What recent buyers paid, with the day it was measured (levels.ts costOf). */
  cost: ReturnType<typeof costOf>;
  paths: PathResult;
  champions: ChampionView[];
}

export interface EvalView {
  generatedAt: string;
  horizon: number;
  assets: AssetView[];
  notes: string[];
}

export interface EvalOptions {
  horizon?: number;
  /** Levels per asset (upper-case ticker); default the desk's own (levels.ts). */
  levels?: Record<string, number[]>;
  races?: Record<string, Array<[number, number]>>;
  n?: number;
  /** Each coin's market now; a coin without one starts at its last close. */
  live?: Record<string, LiveMarket>;
}

export function assetView(panel: EvalPanel, o: EvalOptions = {}): AssetView {
  const regimes = labelRegimes(panel);
  const last = panel.price.length - 1;
  const live = o.live?.[panel.asset];
  const named: NamedLevel[] | null = o.levels?.[panel.asset] ? null : levelsFor(panel, live);
  const paths = simulatePaths(panel, { horizon: o.horizon ?? 60, n: o.n ?? 4000, spot: live?.price, levels: named?.map((l) => l.level) ?? o.levels![panel.asset], races: o.races?.[panel.asset], keepPaths: 12 });
  if (named) paths.levels = paths.levels.map((l, i) => ({ ...l, name: named[i]!.name }));
  const from = Math.max(1, last - 365);
  const champions = CHAMPIONS.filter((c) => !c.assets || c.assets.includes(panel.asset)).map((c): ChampionView => {
    const pos = positions(c.spec, panel, regimes);
    const m = evaluate(panel, pos, regimes, from, last + 1);
    return {
      name: c.name,
      why: c.why,
      key: specKey(c.spec),
      spec: c.spec,
      now: Math.round((pos[last] ?? 0) * 1000) / 1000,
      lastYear: { sharpe: m.sharpe, maxDD: m.maxDD, totalReturn: m.totalReturn, exposure: m.exposure, ivCarry: m.ivCarry },
    };
  });
  return {
    asset: panel.asset,
    asOf: paths.asOf,
    spot: paths.spot,
    live: !!live,
    regime: regimes[last]!,
    ivSource: panel.ivSource,
    cost: costOf(panel),
    paths,
    champions,
  };
}

/** Panels for the eval assets from the store, BTC first so HYPE can borrow its variance premium. */
export async function loadPanels(store: EvalStore, assets: readonly string[] = EVAL_ASSETS): Promise<{ panels: EvalPanel[]; notes: string[] }> {
  const notes: string[] = [];
  const panels: EvalPanel[] = [];
  let vp: number | undefined;
  const order = [...assets].sort((a, b) => (a === "BTC" ? -1 : b === "BTC" ? 1 : 0));
  for (const a of order) {
    const s = await store.series(a);
    const p = s ? panelOf(s, vp) : null;
    if (!p) {
      notes.push(`${a}: no history stored yet (bun run eval backfill, or wait for the next scheduled refresh)`);
      continue;
    }
    if (a === "BTC") vp = medianRatio(p.iv, realizedVol(p.price)) ?? undefined;
    panels.push(p);
  }
  return { panels: assets.map((a) => panels.find((p) => p.asset === a.toUpperCase())).filter((p): p is EvalPanel => !!p), notes };
}

export function buildView(panels: readonly EvalPanel[], o: EvalOptions = {}, notes: string[] = [], now = Date.now()): EvalView {
  return { generatedAt: new Date(now).toISOString(), horizon: o.horizon ?? 60, assets: panels.map((p) => assetView(p, o)), notes };
}

/** "COIN:price,price;COIN:price" → prices by coin. Unknown shapes are dropped. */
export function parseLevels(s: string | null | undefined): Record<string, number[]> | undefined {
  if (!s) return undefined;
  const out: Record<string, number[]> = {};
  for (const part of s.slice(0, 400).split(";")) {
    const [a, xs] = part.split(":");
    if (!a || !xs || !/^[A-Za-z]{2,10}$/.test(a)) continue;
    const v = xs.split(",").map(Number).filter((x) => Number.isFinite(x) && x > 0).slice(0, 12);
    if (v.length) out[a.toUpperCase()] = v;
  }
  return Object.keys(out).length ? out : undefined;
}

/** "COIN:low-high,low-high" → pairs by coin. */
export function parseRaces(s: string | null | undefined): Record<string, Array<[number, number]>> | undefined {
  if (!s) return undefined;
  const out: Record<string, Array<[number, number]>> = {};
  for (const part of s.slice(0, 400).split(";")) {
    const [a, xs] = part.split(":");
    if (!a || !xs || !/^[A-Za-z]{2,10}$/.test(a)) continue;
    const v = xs
      .split(",")
      .map((r) => r.split("-").map(Number))
      .filter((r): r is [number, number] => r.length === 2 && r.every((x) => Number.isFinite(x) && x > 0) && r[0]! < r[1]!)
      .slice(0, 6);
    if (v.length) out[a.toUpperCase()] = v;
  }
  return Object.keys(out).length ? out : undefined;
}

export interface EvalFeed {
  view: EvalView | null;
  /** When the daily history was last refreshed. */
  refreshedAt: string | null;
}

/** An answer is worked out again after this long, so the page's price is never older. */
export const FEED_TTL_MS = 5 * 60_000;

/** GET /api/eval: worked out from the stored history and the market now, one answer per question every few minutes. */
export function evalFeeds(store: EvalStore, read: typeof readLive): (q: URLSearchParams, now?: number) => Promise<EvalFeed> {
  const kept = new Map<string, { at: number; feed: Promise<EvalFeed> }>();
  let market: { at: number; read: ReturnType<typeof readLive> } | null = null;
  return (q, now = Date.now()) => {
    const h = Number(q.get("horizon") ?? 60);
    const horizon = Number.isInteger(h) && h >= 5 && h <= 180 ? h : 60;
    const levels = parseLevels(q.get("levels"));
    const races = parseRaces(q.get("races"));
    const key = JSON.stringify([horizon, levels, races]);
    for (const [k, v] of kept) if (now - v.at >= FEED_TTL_MS) kept.delete(k);
    const had = kept.get(key);
    if (had) return had.feed;
    const feed = (async (): Promise<EvalFeed> => {
      const refreshed = await store.refreshed();
      const { panels, notes } = await loadPanels(store);
      if (!panels.length) return { view: null, refreshedAt: refreshed?.at ?? null };
      if (!market || now - market.at >= FEED_TTL_MS) market = { at: now, read: read(panels.map((p) => p.asset), undefined, now) };
      const m = await market.read;
      // A coin that didn't answer is asked again by the next question.
      if (m.errors.length) market = null;
      return { view: buildView(panels, { horizon, levels, races, live: m.live }, [...notes, ...m.errors], now), refreshedAt: refreshed?.at ?? null };
    })();
    kept.set(key, { at: now, feed });
    // A failed or empty answer, or one without every live price, isn't kept.
    feed.then(
      (r) => (!r.view || r.view.assets.some((a) => !a.live)) && kept.delete(key),
      () => kept.delete(key),
    );
    if (kept.size > 12) kept.delete(kept.keys().next().value!);
    return feed;
  };
}
