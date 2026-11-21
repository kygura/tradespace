// One scan: pull the market, compute features and signals, build and rank ideas. No filesystem here, so it also
// runs in a browser (bun run build:browser) or a serverless function.
import { DEFAULT_CONFIG, type Config } from "./config.ts";
import { computeFeatures } from "./features.ts";
import { pool, settle, type Fetch } from "./http.ts";
import { buildIdeas } from "./setups.ts";
import { detectSignals } from "./signals.ts";
import { binanceFunding, binanceOiHistory } from "./sources/binance.ts";
import { bybitFunding, bybitOiHistory } from "./sources/bybit.ts";
import { hlCandles, hlContexts, hlFundingHistory } from "./sources/hyperliquid.ts";
import { hypertradeBoard, type BoardRow } from "./sources/hypertrade.ts";
import { okxFunding, okxLiquidations, okxOiHistory } from "./sources/okx.ts";
import { refreshCycle, type CycleCache } from "./cycle/index.ts";
import { crossCheck, entryGate, pocketText } from "./entry-gate.ts";
import { applyRegime, assetRegime, marketRegime, type AssetRegime, type CycleOverlay, type MarketRegime } from "./regime.ts";
import { binanceSymbol, bybitSymbol } from "./sources/symbols.ts";
import type { CoinData, FundingQuote, HlCtx, Idea, Report, Venue } from "./types.ts";

export type State = {
  /** Hyperliquid OI per coin at the last run: the OI fallback when no CEX history answers. */
  hlOi: Record<string, { t: number; oi: number }>;
  /** Ideas already reported, so a repeat inside 12h is marked and not pushed again. */
  sent: Record<string, { t: number; entry: number }>;
  /** The cycle overlay and when it was fetched, so the day's one fetch is reused by later runs (src/cycle/index.ts). */
  cycle?: CycleCache;
};
export const emptyState = (): State => ({ hlOi: {}, sent: {} });

const REPEAT_MS = 12 * 3_600_000;
/** Hourly history per coin: 45 days gives the 24h-return z about 44 independent days to stand on. */
const HISTORY_DAYS = 45;
/** Daily history per core coin for the regime: about 14 months, enough for a 365-day low and a 200-day average. */
const REGIME_DAYS = 420;

/** The cycle overlay for this run, kept per UTC day in the state. Never throws. `venues.cycle` says where it came from. */
export async function readCycle(prev: CycleCache | null, enabled: boolean, f: Fetch, now: number, env: Record<string, string | undefined>, venues: Record<string, string>): Promise<CycleCache | null> {
  if (!enabled) {
    venues.cycle = "off";
    return prev;
  }
  const next = await refreshCycle(prev, { fetch: f, env, now });
  const day = new Date(next.at).toISOString().slice(0, 10);
  venues.cycle = next === prev ? `cached ${day}${next.error ? ` (${next.error})` : ""}` : next.error ?? (next.overlay?.vectorState ? "ok" : "no regime computed");
  return next;
}

/** The higher-timeframe regime from Hyperliquid daily candles of the core coins, plus the cycle overlay when there is one.
 * Never throws: a coin without daily data is left out, and no data at all returns null. */
export async function readRegime(coins: string[], f: Fetch, now: number, cycle: CycleOverlay | null, venues: Record<string, string>): Promise<MarketRegime | null> {
  const assets: Record<string, AssetRegime> = {};
  const errs: string[] = [];
  await pool(coins, 4, async (coin) => {
    const r = await settle(hlCandles(coin, "1d", REGIME_DAYS * 24, f, now));
    if (!r.ok) return void errs.push(`${coin}: ${r.error}`);
    // Drop today's unfinished bar so the regime reads closed days only.
    const bars = r.value.filter((b) => b.t + 86_400_000 <= now);
    if (bars.length >= 150) assets[coin] = assetRegime(coin, bars, cycle);
  });
  venues.daily = Object.keys(assets).length ? (errs.length ? `partial (${errs[0]})` : "ok") : errs[0] ?? "too little history";
  return marketRegime(assets, cycle);
}

/** The day's emerging perps: liquid, not in the core list, ranked by the size of the 24h move or the funding. */
export function pickEmerging(ctxs: HlCtx[], cfg: Config): string[] {
  const core = new Set(cfg.core);
  return ctxs
    .filter((c) => !core.has(c.coin) && c.dayNtlVlm >= cfg.emergingMinVolumeUsd && c.prevDayPx > 0)
    .map((c) => ({ coin: c.coin, s: Math.max(Math.abs(c.mark / c.prevDayPx - 1) / 0.1, Math.abs(c.funding * 24 * 365 * 100) / 100) }))
    .sort((a, b) => b.s - a.s)
    .slice(0, cfg.emergingSlots)
    .map((x) => x.coin);
}

export async function scan(
  opts: { fetch?: Fetch; now?: number; config?: Config; state?: State; coins?: string[]; /** false skips the cycle overlay (default true). */ cycle?: boolean; /** Read for BGEOMETRICS_TOKEN, HYPERTRADE_URL and HYPERTRADE_TOKEN. */ env?: Record<string, string | undefined>; /** false skips the regime read. */ regime?: boolean } = {},
): Promise<{ report: Report; state: State }> {
  const f = opts.fetch ?? fetch;
  const now = opts.now ?? Date.now();
  const cfg = opts.config ?? DEFAULT_CONFIG;
  const prev = opts.state ?? emptyState();
  const venues: Record<string, string> = {};

  const ctxs = await hlContexts(f);
  venues.hyperliquid = "ok";
  const byCoin = new Map(ctxs.map((c) => [c.coin, c]));
  const wanted = opts.coins ?? [...cfg.core, ...pickEmerging(ctxs, cfg)];
  const universe = wanted.filter((c) => byCoin.has(c));
  for (const c of wanted) if (!byCoin.has(c)) venues[`missing:${c}`] = "not listed on Hyperliquid";

  const [bin, byb] = await Promise.all([settle(binanceFunding(f)), settle(bybitFunding(f))]);
  venues.binance = bin.ok ? "ok" : bin.error;
  venues.bybit = byb.ok ? "ok" : byb.error;
  let okxOk = 0;
  let okxErr = "";

  const data = await pool(universe, 4, async (coin): Promise<CoinData> => {
    const ctx = byCoin.get(coin)!;
    const [bars, fh] = await Promise.all([hlCandles(coin, "1h", HISTORY_DAYS * 24, f, now), settle(hlFundingHistory(coin, 7 * 24, f, now))]);

    // OI history: the first venue that answers, in order of depth.
    let oiHist: CoinData["oiHist"] = null;
    for (const [venue, get] of [
      ["binance", () => binanceOiHistory(coin, 168, f)],
      ["bybit", () => bybitOiHistory(coin, 168, f)],
      ["okx", () => okxOiHistory(coin, bars, f)],
    ] as Array<[Venue, () => Promise<{ t: number; oi: number }[]>]>) {
      if ((venue === "binance" && !bin.ok) || (venue === "bybit" && !byb.ok)) continue;
      const r = await settle(get());
      if (r.ok && r.value.length >= 6) {
        oiHist = { venue, points: r.value };
        break;
      }
    }

    const funding: FundingQuote[] = [{ venue: "hyperliquid", rate: ctx.funding, intervalH: 1, apr: ctx.funding * 24 * 365 * 100 }];
    if (bin.ok) {
      const q = bin.value.get(binanceSymbol(coin));
      if (q) funding.push(q);
    }
    if (byb.ok) {
      const q = byb.value.get(bybitSymbol(coin));
      if (q) funding.push(q);
    }
    const [okf, liq] = await Promise.all([settle(okxFunding(coin, f)), settle(okxLiquidations(coin, ctx.mark, f, now))]);
    if (okf.ok) {
      funding.push(okf.value);
      okxOk++;
    } else okxErr = okf.error;

    return { coin, ctx, bars1h: bars, fundingHist: fh.ok ? fh.value : [], oiHist, funding, liq: liq.ok ? liq.value : null };
  });
  venues.okx = okxOk ? "ok" : okxErr || "no data";
  const cycle = opts.regime === false ? (prev.cycle ?? null) : await readCycle(prev.cycle ?? null, opts.cycle !== false, f, now, opts.env ?? {}, venues);
  const regime = opts.regime === false ? null : await readRegime(cfg.core.filter((c) => byCoin.has(c)), f, now, cycle?.overlay ?? null, venues);

  const sizeDecimals = Object.fromEntries(universe.map((c) => [c, byCoin.get(c)!.szDecimals]).filter(([, v]) => v != null)) as Record<string, number>;
  const report: Report = { generatedAt: new Date(now).toISOString(), venues, universe, sizeDecimals, ideas: [], watch: [], signals: {}, features: {}, regime };
  const next: State = { hlOi: { ...prev.hlOi }, sent: Object.fromEntries(Object.entries(prev.sent).filter(([, v]) => now - v.t < REPEAT_MS)), ...(cycle ? { cycle } : {}) };
  const candidates: Idea[] = [];
  const gated: Report["watch"] = [];
  // hypertrade's liquidation board, read once and only when a coin swept a level and HYPERTRADE_URL is set.
  const htUrl = opts.env?.HYPERTRADE_URL?.trim();
  let board: Map<string, BoardRow> | null | undefined;

  for (const d of data) {
    const feats = computeFeatures(d, now, prev.hlOi[d.coin]);
    // hypertrade's board is the second source for pockets: one read per run, when a coin swept a level or has a pocket.
    if (htUrl && (feats.sweep || feats.pockets?.below || feats.pockets?.above)) {
      if (board === undefined) {
        const r = await settle(hypertradeBoard(htUrl, opts.env?.HYPERTRADE_TOKEN?.trim() || undefined, f));
        venues.hypertrade = r.ok ? "ok" : r.error;
        board = r.ok ? r.value : null;
      }
      const row = board?.get(d.coin);
      if (row && feats.sweep) feats.sweep.hypertrade = feats.sweep.side === "low" ? row.nearestLong : row.nearestShort;
      if (row && feats.pockets) {
        const P = feats.pockets;
        feats.pockets = {
          ...P,
          below: crossCheck(P.below, row.nearestLong, feats.mark, P.atr1d, "below", "hypertrade map (modelled)"),
          above: crossCheck(P.above, row.nearestShort, feats.mark, P.atr1d, "above", "hypertrade map (modelled)"),
        };
      }
    }
    const sigs = detectSignals(feats, cfg, d.liq);
    report.features[d.coin] = feats;
    report.signals[d.coin] = sigs;
    next.hlOi[d.coin] = { t: now, oi: d.ctx.oi };
    // The regime reweights every idea before the best one per coin is chosen, so location can change the pick.
    // Every idea carries its entry gate. One inside an unswept pocket, or a sweep_reclaim without flush, reset and
    // reclaim, never becomes an idea: it goes to the watchlist with the reason.
    const ideas = buildIdeas(d.coin, feats, sigs, cfg)
      .map((i) => (regime ? applyRegime(i, regime) : i))
      .map((i) => ({ ...i, gate: entryGate(i.side, feats) }))
      .sort((a, b) => b.score - a.score);
    const best = ideas.find((i) => !gateBlock(i));
    if (best) candidates.push(best);
    else if (ideas[0]) gated.push({ ...ideas[0], why: gateBlock(ideas[0])! });
  }

  candidates.sort((a, b) => b.score - a.score);
  for (const idea of candidates) {
    if (idea.rr >= cfg.minRR && report.ideas.length < cfg.maxIdeas) {
      const key = `${idea.coin}:${idea.side}:${idea.setup}`;
      const seen = next.sent[key];
      const atr = report.features[idea.coin]?.atr1h ?? 0;
      idea.repeat = !!seen && Math.abs(seen.entry - idea.entry) < atr;
      if (!idea.repeat) next.sent[key] = { t: now, entry: idea.entry };
      report.ideas.push(idea);
    } else {
      const why = idea.rr < cfg.minRR ? `R:R ${idea.rr.toFixed(2)}, under ${cfg.minRR}` : "beyond the idea cap";
      report.watch.push({ ...idea, why });
    }
  }
  report.watch = [...gated.sort((a, b) => b.score - a.score), ...report.watch].slice(0, 5);
  return { report, state: next };
}

/** Why the entry gate keeps an idea off the list, or null when it may fire. Any setup inside an unswept pocket is held
 * back; a sweep_reclaim also needs flush, reset and reclaim. */
export function gateBlock(i: Idea): string | null {
  const g = i.gate;
  if (!g) return null;
  if (g.inPocket && g.pocket) return `gate: ${i.side} inside an unswept ${pocketText(g.pocket)}; wait for the sweep or put the order beyond it`;
  if (i.setup === "sweep_reclaim" && !g.ok) return `gate: ${g.missing.join("; ")}`;
  return null;
}
