// Decline-required duties, ported from propr-desk (agent/src/vol.ts). A big move (a hard "bigmove" wake) on a coin obliges
// the decider to answer: call decline_required with the ONE check that is missing (no_edge when nothing argues for a
// trade), or propose an entry that argues its way in. Staying flat is the default, the answer is what is required. Code verifies
// the factual checks at call time; the judgment checks are accepted and marked unverified, and a reviewer model reads those
// after the run (API mode). A duty left unanswered is journaled.
import type { Trigger } from "./loop.ts";

export const DECLINE_CHECKS = ["no_edge", "no_valid_level", "bias_against_move", "stop_beyond_liquidation", "blackout", "no_room", "already_positioned", "quiet_regime"] as const;
export type DeclineCheck = (typeof DECLINE_CHECKS)[number];
export const JUDGMENT_CHECKS: readonly DeclineCheck[] = ["no_edge", "no_valid_level", "bias_against_move", "stop_beyond_liquidation"];

export interface Duty { coin: string; dir: "up" | "down"; reason: string }
export interface Decline { check: DeclineCheck; detail: string; verified: boolean }

/** One duty per coin with a big move in this wake. */
export function dutiesOf(triggers: readonly Trigger[]): Duty[] {
  const out = new Map<string, Duty>();
  for (const t of triggers) {
    if (t.kind !== "bigmove" || !t.coin || out.has(t.coin)) continue;
    out.set(t.coin, { coin: t.coin, dir: /\s-\d/.test(t.reason) ? "down" : "up", reason: t.reason });
  }
  return [...out.values()];
}

export const dutyBlock = (ds: Duty[]) =>
  ds.map((d) => `BIG MOVE on ${d.coin} (${d.dir}): ${d.reason}. An answer is required, not a trade: call decline_required with the check that is missing, or propose an entry on ${d.coin} if one argues its way in (the normal rules apply).`).join("\n");

/** What one run did with its duties: filled by propose_order and decline_required. */
export function dutyRun(duties: Duty[]) {
  const entered = new Set<string>(), declined = new Map<string, Decline>();
  return { duties, entered, declined, outcome: (d: Duty) => (entered.has(d.coin) ? "entered" : declined.has(d.coin) ? "declined" : "ignored") as "entered" | "declined" | "ignored" };
}
export type DutyRun = ReturnType<typeof dutyRun>;

export const REFUSAL_REVIEW_SYSTEM = "You review a trading desk agent's refusal to act on a big move. It named a judgment check that code cannot verify. Answer only JSON: {\"verdict\":\"valid\"|\"invalid\",\"objection\":\"...\"}. No position is the default and a big move alone is no reason to trade, so a refusal does not have to prove the trade wrong. Valid unless the thesis levels, the bias or the detail given contradict the reason it names.";
