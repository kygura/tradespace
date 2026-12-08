// Decline-required duties, ported from propr-desk (agent/src/vol.ts). A big move (a hard "bigmove" wake) on a coin obliges
// the decider to either propose an entry on it or call decline_required with the ONE check that blocks it. Code verifies
// the factual checks at call time; the judgment checks are accepted and marked unverified, and a reviewer model reads those
// after the run (API mode). A duty left unanswered is journaled.
import type { Trigger } from "./loop.ts";

export const DECLINE_CHECKS = ["no_valid_level", "bias_against_move", "stop_beyond_liquidation", "blackout", "no_room", "entry_limit_reached", "loss_cooldown", "already_positioned", "quiet_regime"] as const;
export type DeclineCheck = (typeof DECLINE_CHECKS)[number];
export const JUDGMENT_CHECKS: readonly DeclineCheck[] = ["no_valid_level", "bias_against_move", "stop_beyond_liquidation"];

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
  ds.map((d) => `BIG MOVE on ${d.coin} (${d.dir}): ${d.reason}. A decision is required: propose an entry on ${d.coin} (the normal rules apply) or call decline_required with the check that blocks it.`).join("\n");

/** What one run did with its duties: filled by propose_order and decline_required. */
export function dutyRun(duties: Duty[]) {
  const entered = new Set<string>(), declined = new Map<string, Decline>();
  return { duties, entered, declined, outcome: (d: Duty) => (entered.has(d.coin) ? "entered" : declined.has(d.coin) ? "declined" : "ignored") as "entered" | "declined" | "ignored" };
}
export type DutyRun = ReturnType<typeof dutyRun>;

export const REFUSAL_REVIEW_SYSTEM = "You review a trading desk agent's refusal to act on a big move. It named a judgment check that code cannot verify. Answer only JSON: {\"verdict\":\"valid\"|\"invalid\",\"objection\":\"...\"}. Valid when the thesis levels, the bias and the detail given support the refusal; invalid when they contradict it or it is vague.";
