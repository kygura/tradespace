// Which changes to a setup let more happen on an account in auto. The page's own session needs a fingerprint for those
// (src/journal/app.ts), as it does to switch an account to auto: an armed setup with a fresh read is an order there.
// Holding, cancelling and tightening never do. Agent keys are not asked; what a key may do is in src/agent/.
import type { ManualSetup } from "./inbox.ts";
import { planGate } from "./plan.ts";

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** What of a setup decides what it may do. The timing the watch writes and the desk's own notes stay out. */
export const mayDo = (s: ManualSetup) => ({
  id: s.id, state: s.state, accounts: s.accounts, coin: s.coin, side: s.side, orderType: s.orderType, entries: s.entries, stop: s.stop, targets: s.targets, timeframe: s.timeframe ?? null, trigger: s.trigger,
  invalidationLevel: s.invalidationLevel ?? null, expiresAt: s.expiresAt, maxRiskPct: s.maxRiskPct, minRR: s.minRR, thesisId: s.thesisId ?? null, timing: s.timing && { checks: s.timing.checks, forced: s.timing.forced },
  crowd: s.crowdClaim ?? null, stopAtCluster: s.stopAtCluster ?? null,
});

/** Whether `after` can do on an auto account what `before` could not. `before` null: a new setup. */
export function loosens(before: ManualSetup | null, after: ManualSetup, autos: readonly string[]): boolean {
  const reach = (s: ManualSetup) => autos.filter((id) => !s.accounts.length || s.accounts.some((a) => a.toLowerCase() === id.toLowerCase()));
  const on = reach(after);
  if (!on.length) return false;
  // Any live state: an agent may arm it after the read. A skip, a hold or a read against the side only stops it.
  const r = after.read;
  if (r && r !== before?.read && ["logged", "armed", "held"].includes(after.state) && r.verdict === "go" && (r.bias === "neutral" || r.bias === after.side)) return true;
  if (after.state !== "armed") return false;
  if (before?.state !== "armed") return true;
  if (planGate(before)?.waits === "owner" && !planGate(after)) return true;
  const had = reach(before);
  if (on.some((id) => !had.includes(id))) return true;
  // Notes are capped, so enough new ones push a veto out.
  if (before.annotations.some((a) => a.veto) && !after.annotations.some((a) => a.veto)) return true;
  const [a, b] = [mayDo(before), mayDo(after)];
  if ((["entries", "stop", "targets", "timeframe", "trigger", "thesisId", "crowd"] as const).some((k) => !same(a[k], b[k]))) return true;
  if ((a.timing && !same(a.timing, b.timing)) || (b.stopAtCluster && !same(a.stopAtCluster, b.stopAtCluster))) return true;
  const inv = (x: number | null) => x ?? (after.side === "long" ? -Infinity : Infinity);
  if (after.side === "long" ? inv(b.invalidationLevel) < inv(a.invalidationLevel) : inv(b.invalidationLevel) > inv(a.invalidationLevel)) return true;
  const end = (x: string | null) => (x ? Date.parse(x) : Infinity);
  return end(b.expiresAt) > end(a.expiresAt) || (b.maxRiskPct ?? Infinity) > (a.maxRiskPct ?? Infinity) || (b.minRR ?? 0) < (a.minRR ?? 0);
}
