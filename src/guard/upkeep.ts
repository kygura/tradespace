// Order upkeep: what the guard does with a trade that risks more than his limits allow, when PROPR_GUARD_UPKEEP is on.
// Without it the guard closes such a trade outright. With it, code sorts the trade into one of three tiers:
//
//   cancel    the trade is beyond saving: its loss at the stop alone would take the account through the drawdown floor
//             or the daily limit, or no tighter stop fits (price is already past it, or there is no room left), or the
//             stop that fits keeps less than MIN_KEEP of the trade's distance to its stop. Closed at once, as before.
//   tighten   a tighter stop brings the loss at the stop down to the cap. The guard moves the stop there (a new
//             reduce-only stop for the whole position, then the old stops cancelled), so the account is inside its
//             limits from that tick on, whatever happens next.
//   review    every tightened trade goes to the agent loop (the tradespace routine) as a guard_upkeep item: code gives
//             the facts (old and new stop, risk before and after, the cap, the room to each limit, the target and the
//             R:R before and after) and the agent answers keep or close (POST /api/v1/guard/upkeep/:id). Close: the guard
//             closes it on its next tick. Keep, or no answer: the tightened stop stays.
//
// The math here is pure and the guard (src/guard/propr-guard.ts) acts on it. Code never loosens a stop and never opens.
import type { LivePosition } from "../journal/propr-sync.ts";
import type { Kv } from "../journal/store.ts";

/** A tightened stop must keep at least this share of the trade's distance from entry to its stop; under it the trade is
 * no longer the one he planned, and it is closed instead. */
export const MIN_KEEP = 1 / 3;

export const UPKEEP_KEY = "guard:upkeep";
/** Reviews the agent has not answered are dropped after this long; the tightened stop stays. */
export const REVIEW_TTL_MS = 24 * 3_600_000;

/** Round a stop price toward the entry (tighter, never looser) under Hyperliquid's price rule: at most 5 significant
 * figures and at most 6 decimals (6 − szDecimals; the guard does not know szDecimals, so it takes 6, and Propr rounds
 * further if it must, which a 5-figure price rarely needs). */
export function tightRound(px: number, side: "long" | "short"): number {
  if (!(px > 0)) return px;
  const intDigits = Math.floor(Math.log10(px)) + 1;
  const up = side === "long"; // a long's stop sits under the entry: tighter is higher
  if (intDigits > 5) {
    const g = 10 ** (intDigits - 5);
    return (up ? Math.ceil(px / g - 1e-9) : Math.floor(px / g + 1e-9)) * g;
  }
  const dp = Math.max(0, Math.min(6, 5 - intDigits));
  const f = 10 ** dp;
  return (up ? Math.ceil(px * f - 1e-9) : Math.floor(px * f + 1e-9)) / f;
}

/** Loss at the stop from the entry, in dollars. */
export const riskAt = (p: Pick<LivePosition, "qty" | "entry">, stop: number) => p.qty * Math.abs(p.entry - stop);

export type Tightened = { stop: number; risk: number; keep: number };

/** The stop that brings the position's loss at its stop down to `cap`, rounded toward the entry. `keep`: the new
 * distance from entry to stop as a share of the old one. Null when no such stop works: the cap is zero or less, the
 * position has no stop, or price is already past the new stop (it would fill at once: a close by another name). */
export function tightenedStop(p: LivePosition, cap: number): Tightened | null {
  if (p.stop == null || !(cap > 0) || !(p.qty > 0)) return null;
  const long = p.side === "long";
  const raw = long ? p.entry - cap / p.qty : p.entry + cap / p.qty;
  const stop = tightRound(raw, p.side);
  if (long ? stop >= p.entry : stop <= p.entry) return null;
  // Only ever tighter than the stop it replaces.
  if (long ? stop <= p.stop : stop >= p.stop) return null;
  // Price already through it: a stop there triggers at once.
  if (long ? p.mark <= stop : p.mark >= stop) return null;
  const old = Math.abs(p.entry - p.stop);
  return { stop, risk: riskAt(p, stop), keep: old > 0 ? Math.abs(p.entry - stop) / old : 0 };
}

/** The account's room under each limit, in dollars, measured as the trade's risk is: from the closed balance. */
export type Room = { floor: number; day: number };

export type UpkeepCall = { tier: "cancel"; reason: string } | { tier: "tighten"; to: Tightened; reason: string };

const usd = (x: number) => `$${Math.round(x).toLocaleString("en-US")}`;
const pct = (x: number) => `${Math.round(x * 100)}%`;

/** Which tier a trade that risks `risk` over a cap of `cap` falls in. Pure. `why`: the rule it broke, for the reason. */
export function upkeepCall(p: LivePosition, risk: number, cap: number, room: Room, why: string): UpkeepCall {
  if (risk >= room.floor) return { tier: "cancel", reason: `${why}; its stop alone would take the account through the drawdown floor (room ${usd(room.floor)})` };
  if (risk >= room.day) return { tier: "cancel", reason: `${why}; its stop alone would breach the daily limit (room ${usd(room.day)})` };
  const to = tightenedStop(p, cap);
  if (!to) return { tier: "cancel", reason: `${why}; no tighter stop fits (${cap > 0 ? "price is already past it" : "no room left under the cap"})` };
  if (to.keep < MIN_KEEP) return { tier: "cancel", reason: `${why}; the stop that fits keeps only ${pct(to.keep)} of its distance (under ${pct(MIN_KEEP)})` };
  return { tier: "tighten", to, reason: `${why}; stop tightened ${p.stop} → ${to.stop}, risk ${usd(risk)} → ${usd(to.risk)}` };
}

/** R:R from the entry, or null without a target. */
export const rrOf = (p: Pick<LivePosition, "entry" | "target">, stop: number) => (p.target == null || p.entry === stop ? null : Math.round((Math.abs(p.target - p.entry) / Math.abs(p.entry - stop)) * 100) / 100);

// ------------------------------------------------------------------------------------------------- the agent's verdicts

export type UpkeepVerdict = { verdict: "keep" | "close"; reason: string; at: string };
/** guard:upkeep, written only by the agent API (one key apart from guard:propr, which the guard rewrites from memory). */
export type UpkeepDoc = { verdicts: Record<string, UpkeepVerdict> };

export const cleanUpkeep = (raw: unknown): UpkeepDoc => {
  const r = (raw && typeof raw === "object" ? raw : {}) as Partial<UpkeepDoc>;
  return { verdicts: r.verdicts && typeof r.verdicts === "object" ? r.verdicts : {} };
};

export class UpkeepRefused extends Error {}

const REASON_MAX = 300;

/** The agent's answer on one guard_upkeep review. Refused when the review is unknown, already answered or closed
 * (the position is gone). `reviews`: the guard's open reviews (guard:propr), read by the caller. */
export async function recordVerdict(kv: Kv, open: Record<string, { status: string }>, a: Record<string, unknown>, now: number): Promise<{ id: string; verdict: "keep" | "close"; recorded: true; note: string }> {
  const id = String(a.id ?? "").trim();
  const verdict = a.verdict;
  const reason = String(a.reason ?? "").trim();
  if (!id) throw new UpkeepRefused("id is required");
  if (verdict !== "keep" && verdict !== "close") throw new UpkeepRefused("verdict must be keep or close");
  if (!reason) throw new UpkeepRefused("reason is required: one line, why");
  const r = open[id];
  if (!r) throw new UpkeepRefused(`no guard review ${id}: copy the id from the guard_upkeep item exactly`);
  if (r.status !== "open") throw new UpkeepRefused(`review ${id} is ${r.status}: nothing to decide`);
  const doc = cleanUpkeep(await kv.get(UPKEEP_KEY));
  if (doc.verdicts[id]) throw new UpkeepRefused(`review ${id} already has a verdict (${doc.verdicts[id]!.verdict})`);
  doc.verdicts[id] = { verdict, reason: reason.slice(0, REASON_MAX), at: new Date(now).toISOString() };
  // Answers for reviews long gone are dropped, so the document stays small.
  for (const [k, v] of Object.entries(doc.verdicts)) if (now - Date.parse(v.at) > 7 * REVIEW_TTL_MS) delete doc.verdicts[k];
  await kv.set(UPKEEP_KEY, doc);
  return { id, verdict, recorded: true, note: verdict === "close" ? "the guard closes the position on its next tick (live) or records that it would (dry)" : "the tightened stop stays" };
}
