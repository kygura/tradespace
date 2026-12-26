// The limits Propr sets on one account: its daily loss, its drawdown, and whether the floor is fixed or trails the highest
// equity (Classic 2-Step). Propr's own answer says all of it: the challenge's phases carry the percentages, the account its
// highWaterMark. What an answer leaves out falls back to the plan's published figures (journal/firms.ts, propr.xyz/rules).
import { DAILY_PCT, DD } from "../journal/firms.ts";

type Row = Record<string, unknown>;
export type ProprLimits = { dailyPct: number; ddPct: number; trailing: boolean; /** Profit target of the phase, % of the start, when given. */ targetPct: number | null };

/** A loss limit that is none: all of the account. */
export const NO_LIMIT = 100;

/** Classic 2-Step, rulebook sections 06 and 07. */
const TWO_STEP = { dailyPct: 5, ddPct: 8 };

const n = (v: unknown): number | null => {
  const x = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : NaN;
  return Number.isFinite(x) ? x : null;
};
const pct = (v: unknown, max: number) => {
  const x = n(v);
  return x != null && x >= 1 && x <= max ? x : null;
};
const rows = (v: unknown): Row[] => (Array.isArray(v) ? v.filter((x): x is Row => !!x && typeof x === "object") : []);

/** The attempt's own words (challenge name, type, slug...), phases left out: a phase's name is not the plan's. */
export const wordsOf = (attempt: Row): string => {
  const { phases: _p, ...challenge } = (attempt.challenge ?? {}) as Row;
  return JSON.stringify([challenge, attempt.challengeName, attempt.name, attempt.type, attempt.plan, attempt.program]).toLowerCase();
};
const isTwoStep = (attempt: Row) => /(?:^|[^0-9a-z])(?:2|two)[\s_-]*steps?(?![a-z0-9])/.test(wordsOf(attempt));

/** The phase the attempt is in, as its challenge describes it. Null when that is not clear. */
function phaseOf(attempt: Row): Row | null {
  const challenge = (attempt.challenge ?? {}) as Row;
  const all = rows(challenge.phases);
  const mine = rows(attempt.phases);
  const cur = mine.find((x) => x.attemptPhaseId != null && x.attemptPhaseId === attempt.currentPhaseId) ?? (attempt.currentPhase && typeof attempt.currentPhase === "object" ? (attempt.currentPhase as Row) : undefined) ?? mine.find((x) => x.status === "active");
  const id = cur?.phaseId ?? attempt.currentPhaseId;
  return all.find((x) => id != null && x.phaseId === id) ?? (all.length === 1 ? all[0]! : null);
}

/** `plan`: the 1-Step plan the attempt names (classic, pro, turbo), or null. */
export function limitsOf(attempt: Row, plan: string | null): ProprLimits {
  // Your own Hyperliquid account has no firm and no floor. The day and week stops are the journal's own.
  if (attempt.venue === "hyperliquid") return { dailyPct: NO_LIMIT, ddPct: NO_LIMIT, trailing: false, targetPct: null };
  const challenge = (attempt.challenge ?? {}) as Row;
  const phase = phaseOf(attempt);
  const all = rows(challenge.phases);
  // The phase it is in; not known, the strictest of its phases; then what the challenge or the attempt says.
  const least = (k: string, max: number) => pct(phase?.[k], max) ?? (all.length ? all.map((x) => pct(x[k], max)).reduce((a, b) => (a == null ? b : b == null ? a : Math.min(a, b)), null) : null) ?? pct(challenge[k], max) ?? pct(attempt[k], max);
  const type = [phase?.drawdownType, ...(phase ? [] : all.map((x) => x.drawdownType)), challenge.drawdownType, attempt.drawdownType].filter((x): x is string => typeof x === "string" && !!x);
  const trailing = type.length ? type.some((x) => /trail/i.test(x)) : isTwoStep(attempt);
  const dd = least("maxDrawdownPercent", 20);
  const daily = least("maxDailyLossPercent", 10);
  const targetPct = pct(phase?.profitTargetPercent, 50);
  if (trailing) return { dailyPct: daily ?? (isTwoStep(attempt) ? TWO_STEP.dailyPct : DAILY_PCT), ddPct: dd ?? TWO_STEP.ddPct, trailing, targetPct };
  // Fixed floor: a named plan's published figure stands unless Propr's own is tighter. No plan named and no figure given:
  // the strictest floor Propr sells, so room is never overstated.
  const table = plan && plan in DD ? DD[plan as keyof typeof DD] : null;
  return { dailyPct: Math.min(daily ?? DAILY_PCT, isTwoStep(attempt) ? TWO_STEP.dailyPct : DAILY_PCT), ddPct: Math.min(dd ?? table ?? Math.min(...Object.values(DD)), table ?? Infinity), trailing, targetPct };
}

/** The highest equity Propr has on record for the account, never under what it is now. `known`: Propr's answer had it. */
export function highWaterOf(acct: Row | undefined, equity: number, start: number): { high: number; known: boolean } {
  const own = n(acct?.highWaterMark);
  return { high: Math.max(own ?? 0, equity, start), known: own != null && own > 0 };
}

/** The equity the account may not touch: fixed under the start, or trailing the high and stopping at the start. */
export function floorUsdOf(l: Pick<ProprLimits, "ddPct" | "trailing">, start: number, high: number): number {
  const dd = (start * l.ddPct) / 100;
  return l.trailing ? Math.min(start, Math.max(high, start) - dd) : start - dd;
}
