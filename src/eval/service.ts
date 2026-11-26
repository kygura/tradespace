// What GET /api/eval serves (docs/eval.md §8): per asset, today's regime, the path fan with level odds, and how each
// tracked spec (core/champions.ts) did over the last year and what it holds today. Read only: it places no orders.
import { CHAMPIONS } from "./core/champions.ts";
import { evaluate, type Metrics } from "./core/objective.ts";
import { EVAL_ASSETS, medianRatio, realizedVol, type EvalPanel } from "./core/panel.ts";
import { simulatePaths, type PathResult } from "./core/paths.ts";
import { labelRegimes, type Regime } from "./core/regimes.ts";
import { positions, specKey, type StrategySpec } from "./core/strategies.ts";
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
  asOf: string;
  spot: number;
  regime: Regime;
  ivSource: EvalPanel["ivSource"];
  sthSource: EvalPanel["sthSource"];
  sthRp: number | null;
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
  /** Levels per asset (upper-case ticker); default ±10/20%, the 200-day mean and the STH cost basis. */
  levels?: Record<string, number[]>;
  races?: Record<string, Array<[number, number]>>;
  n?: number;
}

export function assetView(panel: EvalPanel, o: EvalOptions = {}): AssetView {
  const regimes = labelRegimes(panel);
  const last = panel.price.length - 1;
  const paths = simulatePaths(panel, { horizon: o.horizon ?? 60, n: o.n ?? 4000, levels: o.levels?.[panel.asset], races: o.races?.[panel.asset], keepPaths: 12 });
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
  const sth = panel.sthRp[last];
  return {
    asset: panel.asset,
    asOf: paths.asOf,
    spot: panel.price[last]!,
    regime: regimes[last]!,
    ivSource: panel.ivSource,
    sthSource: panel.sthSource,
    sthRp: sth !== undefined && Number.isFinite(sth) ? sth : null,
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

/** "BTC:58500,66000;ETH:1500" → { BTC: [58500, 66000], ETH: [1500] }. Unknown shapes are dropped. */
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

/** "BTC:58500-66000,53700-74100" → { BTC: [[58500, 66000], [53700, 74100]] }. */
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

/** GET /api/eval: the stored view, or one computed from the stored history when the caller asks for its own levels. */
export async function evalFeed(store: EvalStore, q: URLSearchParams, now = Date.now()): Promise<{ view: EvalView | null; refreshedAt: string | null }> {
  const refreshed = await store.refreshed();
  const h = Number(q.get("horizon") ?? 60);
  const horizon = Number.isInteger(h) && h >= 5 && h <= 180 ? h : 60;
  const levels = parseLevels(q.get("levels"));
  const races = parseRaces(q.get("races"));
  if (horizon === 60 && !levels && !races) return { view: await store.view<EvalView>(), refreshedAt: refreshed?.at ?? null };
  const { panels, notes } = await loadPanels(store);
  return { view: panels.length ? buildView(panels, { horizon, levels, races }, notes, now) : null, refreshedAt: refreshed?.at ?? null };
}
