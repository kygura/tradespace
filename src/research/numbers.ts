// The weekly review's numbers, computed from the journal by pure code; Claude only reads them. A week runs Monday
// 00:00 UTC to the next Monday. A trade belongs to the week it closed in; plans to the week they were written in.
import type { Row } from "../journal/engine.ts";
import type { Plan } from "../journal/plan.ts";
import type { CooldownDoc } from "../journal/cooldown.ts";
import type { Thesis } from "../journal/thesis.ts";
import { regimeFit } from "../journal/regime.ts";
import type { MarketRegime } from "../regime.ts";
import type { Bucket, ResearchStance, ReviewNumbers } from "./types.ts";

const DAY = 86_400_000;
export const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] as const;

const r2 = (x: number) => Math.round(x * 100) / 100;
const ts = (s: string | null | undefined) => {
  const t = s ? Date.parse(s) : NaN;
  return Number.isFinite(t) ? t : null;
};

/** Monday (UTC, YYYY-MM-DD) of the week holding `at`. */
export function mondayOf(at: number): string {
  const d = new Date(at);
  const day = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  return new Date(day - ((d.getUTCDay() + 6) % 7) * DAY).toISOString().slice(0, 10);
}

/** The week a review run covers: the one holding the day before `now`, so Monday's run reads the week just ended and
 * a run mid-week reads the week so far. */
export const reviewWeek = (now: number) => mondayOf(now - DAY);

/** Closed trades in the week, oldest close first. */
export function weekTrades(rows: Row[], weekStart: string): Row[] {
  const a = Date.parse(weekStart + "T00:00:00Z");
  const b = a + 7 * DAY;
  return rows
    .filter((r) => r.status === "closed" && !r.prior)
    .filter((r) => {
      const t = ts(r.closed);
      return t != null && t >= a && t < b;
    })
    .sort((x, y) => ts(x.closed)! - ts(y.closed)!);
}

/** Won: positive P&L, or positive R when the P&L isn't known. */
export const isWin = (r: Row) => (r.pnl_pct != null ? r.pnl_pct > 0 : (r.realized_r ?? 0) > 0);
export const isLoss = (r: Row) => (r.pnl_pct != null ? r.pnl_pct < 0 : (r.realized_r ?? 0) < 0);

/** Against the regime as judged when it was entered (the gate's stamp); the regime given only when there's no stamp. */
export function againstRegime(r: Row, regime: MarketRegime | null): boolean {
  const note = r.gate?.regime;
  if (note) return /against the regime/.test(note);
  return regimeFit(regime, r.pair, r.side)?.fit === "against";
}

/** Against his thesis for the coin: the opposite bias (neutral counts as neither). */
export const againstThesis = (r: Row, theses: Thesis[]) => {
  const t = theses.find((x) => x.coin === r.pair);
  return !!t && t.bias !== "neutral" && t.bias !== r.side;
};

export const RESEARCH_STANCE_ORDER = ["supports", "challenges", "mixed", "none"] as const;

/** The research stance of the plan a trade came from; "none" without a plan or without finished research. */
export function researchStance(r: Row, plans: Plan[]): ResearchStance | "none" {
  const p = r.plan_id ? plans.find((x) => x.id === r.plan_id) : undefined;
  return p?.research_status === "done" && p.research ? p.research.stance : "none";
}

function buckets(rows: Row[], key: (r: Row) => string, order?: readonly string[]): Bucket[] {
  const m = new Map<string, Bucket>();
  for (const r of rows) {
    const k = key(r);
    const b = m.get(k) ?? { key: k, trades: 0, total_r: 0 };
    b.trades++;
    b.total_r += r.realized_r ?? 0;
    m.set(k, b);
  }
  const out = [...m.values()].map((b) => ({ ...b, total_r: r2(b.total_r) }));
  return order ? out.sort((a, b) => order.indexOf(a.key) - order.indexOf(b.key)) : out.sort((a, b) => b.trades - a.trades || a.key.localeCompare(b.key));
}

const sumR = (rows: Row[]) => ({ trades: rows.length, total_r: r2(rows.reduce((s, r) => s + (r.realized_r ?? 0), 0)) });

export function reviewNumbers(rows: Row[], plans: Plan[], cooldown: CooldownDoc, theses: Thesis[], regime: MarketRegime | null, weekStart: string): ReviewNumbers {
  const a = Date.parse(weekStart + "T00:00:00Z");
  const b = a + 7 * DAY;
  const inWeek = (s: string | null | undefined) => {
    const t = ts(s);
    return t != null && t >= a && t < b;
  };
  const closed = weekTrades(rows, weekStart);
  const wins = closed.filter(isWin).length;
  const withR = closed.filter((r) => r.realized_r != null);
  const totalR = withR.length ? r2(withR.reduce((s, r) => s + r.realized_r!, 0)) : null;
  const weekPlans = plans.filter((p) => inWeek(p.created));
  // Stop-outs: losing closes this week, plus any the cooldown recorded this week (by trade id, counted once).
  const stops = new Set(closed.filter(isLoss).map((r) => r.id));
  for (const s of cooldown.stops) if (inWeek(s.closed)) stops.add(s.tradeId);
  const opened = rows.filter((r) => !r.prior && inWeek(r.opened));
  return {
    week_start: weekStart,
    trades: closed.length,
    wins,
    win_rate: closed.length ? r2(wins / closed.length) : null,
    total_r: totalR,
    avg_r: totalR != null ? r2(totalR / withR.length) : null,
    by_coin: buckets(closed, (r) => r.pair),
    by_weekday: buckets(closed, (r) => WEEKDAYS[(new Date(ts(r.opened) ?? ts(r.closed)!).getUTCDay() + 6) % 7]!, WEEKDAYS),
    by_research: buckets(closed, (r) => researchStance(r, plans), RESEARCH_STANCE_ORDER) as ReviewNumbers["by_research"],
    against_regime: sumR(closed.filter((r) => againstRegime(r, regime))),
    against_thesis: sumR(closed.filter((r) => againstThesis(r, theses))),
    plans: { saved: weekPlans.length, placed: weekPlans.filter((p) => p.status === "placed").length, refused: weekPlans.filter((p) => p.status === "refused").length },
    stop_outs: stops.size,
    overrides: opened.filter((r) => r.gate?.override).length,
  };
}

/** Losses close together: the longest losing streak, and losses that came within 24 h of the previous loss. */
export function lossClusters(closed: Row[]): { longest_streak: number; within_24h_of_a_loss: number } {
  let streak = 0;
  let longest = 0;
  let near = 0;
  let lastLoss: number | null = null;
  for (const r of closed) {
    if (isLoss(r)) {
      streak++;
      longest = Math.max(longest, streak);
      const t = ts(r.opened) ?? ts(r.closed)!;
      if (lastLoss != null && t - lastLoss < DAY) near++;
      lastLoss = ts(r.closed);
    } else streak = 0;
  }
  return { longest_streak: longest, within_24h_of_a_loss: near };
}
