// What the desk knows, gathered for Claude: the regime read (and the cycle overlay), Hyperliquid funding / OI /
// 24 h move for the universe, the scan's latest ideas (read the way /api/today reads them), open trades and theses.
// Never throws for a missing piece: each one comes back null with the reason, and the note says what it lacked.
import { chartOf } from "../charts/settings.ts";
import { CORE } from "../config.ts";
import { regimeRow } from "../feed.ts";
import { hlContexts } from "../sources/hyperliquid.ts";
import type { Fetch } from "../http.ts";
import type { HlCtx, Report } from "../types.ts";
import type { CycleCache } from "../cycle/index.ts";
import type { MarketRegime } from "../regime.ts";
import { computeRows } from "../journal/engine.ts";
import { limitsNow } from "../journal/limits.ts";
import { readRegimeNow, regimeFit, regimeStale } from "../journal/regime.ts";
import type { Journal, RegimeCache } from "../journal/store.ts";
import { thesisStale, type Thesis } from "../journal/thesis.ts";
import { userTheses } from "../thesis/legacy.ts";
import { readRuns } from "../journal/today.ts";
import { IntelStore } from "../intel/store.ts";
import type { RegimeThesis } from "../intel/core/types.ts";
import { loadEvents } from "../intel/events.ts";
import { isOutlierKind, windowsNow, type WindowsNow } from "../intel/windows.ts";
import { readQueue } from "../watch/queue.ts";

type Env = Record<string, string | undefined>;

export type MarketLine = { coin: string; mark: number; move_24h_pct: number | null; funding_apr_pct: number; oi_usd: number; volume_24h_usd: number };
export type DeskContext = {
  now: string;
  universe: string[];
  regime: ReturnType<typeof regimeRow> | null;
  regime_note: string | null;
  market: MarketLine[] | null;
  market_note: string | null;
  scan: { generated_at: string; ideas: Array<Record<string, unknown>> } | null;
  open_trades: Array<Record<string, unknown>>;
  theses: Array<Thesis & { stale: boolean }>;
  /** The living regime thesis (src/intel/), compact; absent when none has been written. */
  regime_thesis?: ReturnType<typeof compactThesis> | null;
  /** The volatility windows (src/intel/windows.ts): session edges, scheduled releases and the watch's outliers of the
   * last hour; what comes next. Null when the calendar could not be read. */
  windows?: Pick<WindowsNow, "state" | "lines" | "blackout"> | null;
};

/** The regime thesis as the desk note reads it: the call, its lines and levels, the field's lean. */
export const compactThesis = (t: RegimeThesis) => ({
  version: t.version,
  created: t.created,
  phase: t.phase,
  stance: t.stance,
  conviction: t.conviction,
  tldr: t.tldr,
  lines: t.lines,
  key_levels: t.key_levels.map((k) => ({ metric: k.metric, level: k.level, status: k.status })),
  field: { score: t.consensus.score, label: t.consensus.label, agreement: t.consensus.agreement },
});

export type ContextDeps = {
  journal: Journal;
  env: Env;
  now: number;
  fetchFn?: Fetch;
  /** Stand-ins for tests. */
  hlContextsFn?: (f?: Fetch) => Promise<HlCtx[]>;
  readRegimeFn?: (env: Env, now: number, cycle?: CycleCache | null) => Promise<RegimeCache>;
};

const r2 = (x: number) => Math.round(x * 100) / 100;

/** The regime: the last read in the store; a fresh one when it's due (the CLI runs where no page has asked lately). */
export async function regimeRead(stored: RegimeCache | null, deps: Pick<ContextDeps, "env" | "now" | "readRegimeFn">): Promise<RegimeCache | null> {
  let reg = stored;
  if (regimeStale(reg, deps.now)) {
    const fresh = await (deps.readRegimeFn ?? readRegimeNow)(deps.env, deps.now, stored?.cycle ?? null).catch((e) => ({ at: deps.now, m: null, error: String(e) }) as RegimeCache);
    if (fresh.m) reg = fresh;
    else if (reg && fresh.cycle) reg = { ...reg, cycle: fresh.cycle };
    else if (!reg) reg = fresh;
  }
  return reg;
}

/** One coin's Hyperliquid line: mark, 24 h move, funding annualized, OI and volume in USD. */
export const marketLine = (coin: string, c: HlCtx): MarketLine => ({
  coin,
  mark: c.mark,
  move_24h_pct: c.prevDayPx > 0 ? r2((c.mark / c.prevDayPx - 1) * 100) : null,
  funding_apr_pct: r2(c.funding * 24 * 365 * 100),
  oi_usd: Math.round(c.oi * c.mark),
  volume_24h_usd: Math.round(c.dayNtlVlm),
});

/** The volatility windows now: the calendar (macro releases and radar/events.json) and the queue's outlier signals. */
export async function readWindows(kv: Journal["kv"], env: Env, now: number, f?: Fetch): Promise<DeskContext["windows"]> {
  try {
    const [{ events }, signals] = await Promise.all([loadEvents(env, f), readQueue(kv).then((q) => q.queue.items.filter((x) => isOutlierKind(x.kind)), () => [])]);
    const w = windowsNow(now, { events, signals });
    return { state: w.state, lines: w.lines, blackout: w.blackout };
  } catch {
    return null;
  }
}

export async function gatherContext(deps: ContextDeps): Promise<{ ctx: DeskContext; regime: MarketRegime | null }> {
  const { journal, now } = deps;
  const [d, meta, runs, thesis, windows] = await Promise.all([
    journal.read(),
    journal.meta(),
    readRuns(journal.kv, 1).catch(() => ({ runs: [], source: "none" })),
    new IntelStore(journal.kv).thesis().catch(() => null),
    readWindows(journal.kv, deps.env, now, deps.fetchFn),
  ]);

  const reg = await regimeRead(meta.regime, deps);
  const m = reg?.m ?? null;

  const theses = (await userTheses(journal.kv, d.theses)).map((t) => ({ ...t, stale: thesisStale(t, now) }));
  const G = limitsNow(d.gate, now);
  const rows = computeRows(d, G);
  const open = rows.filter((r) => r.status === "open" || r.status === "planned");
  const run = runs.runs[0] ?? null;
  const ideas = (run?.report?.ideas ?? []).slice(0, 8);

  const universe = [...new Set([...CORE, ...theses.map((t) => t.coin), ...open.map((r) => r.pair), ...ideas.map((i) => i.coin)])];

  let market: MarketLine[] | null = null;
  let market_note: string | null = null;
  try {
    const all = await (deps.hlContextsFn ?? hlContexts)(deps.fetchFn);
    const by = new Map(all.map((c) => [c.coin, c]));
    market = universe.flatMap((coin) => {
      const c = by.get(coin);
      if (!c) return [];
      return [marketLine(coin, c)];
    });
    const missing = universe.filter((c) => !by.has(c));
    if (missing.length) market_note = `Not listed on Hyperliquid: ${missing.join(", ")}.`;
  } catch (e) {
    market_note = `Hyperliquid read failed: ${e instanceof Error ? e.message : String(e)}`;
  }

  return {
    regime: m,
    ctx: {
      now: new Date(now).toISOString(),
      universe,
      regime: m ? regimeRow({ regime: m } as Report) : null,
      regime_note: m ? null : reg?.error ?? "no regime read yet",
      market,
      market_note,
      scan: run ? { generated_at: run.generated_at, ideas: ideas.map((i) => ({ coin: i.coin, side: i.side, timeframe: chartOf(i as { tf?: string }), setup: i.setup, thesis: i.thesis, entry: i.entry, stop: i.stop, target: i.target, rr: i.rr, score: i.score, regime: i.regime?.note ?? null })) } : null,
      open_trades: open.map((r) => ({
        account: r.account,
        coin: r.pair,
        side: r.side,
        status: r.status,
        entry: r.entry,
        stop: r.stop,
        target: r.target,
        planned_rr: r.planned_rr,
        opened: r.opened,
        regime_limits: regimeFit(m, r.pair)?.note ?? null,
      })),
      theses,
      regime_thesis: thesis ? compactThesis(thesis) : null,
      windows,
    },
  };
}
