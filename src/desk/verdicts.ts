// The routine's take verdicts become sized tickets. In routine mode the desk calls no model: the "tradespace events"
// routine reviews the queue and answers each signal with take, watch or pass (POST /api/v1/signals/ack, recorded in
// `signals:verdicts`, kill and target checked against the live mark there). This reads that document and sends each fresh
// take through proposeOpen, the one path every entry takes: the guards, sizing per enabled account under its firm's
// rules (daily room, floor, R:R after fees, fixed leverage, hedge ban, entries per day) and a ticket per account, which
// the manual broker puts on the queue as a `manual_order` for the owner's phone. The routine decides; code sizes and
// refuses. Nothing here places an order at Breakout (no API); a Propr account follows its broker and TRADING_ENABLED.
import type { VerdictRecord } from "../verdicts/record.ts";
import type { OpenIn } from "./tools.ts";

/** A take older than this is not ticketed: the routine judged a tape that has moved on. */
export const VERDICT_MAX_AGE_MIN = 30;

/** Fresh takes not yet handled, oldest first. Pure. A take needs a kill and a target (sizing reads the R:R). */
export function freshTakes(items: readonly VerdictRecord[], seen: Readonly<Record<string, number>>, now: number, maxAgeMin = VERDICT_MAX_AGE_MIN): { take: VerdictRecord[]; skipped: { id: string; why: string }[] } {
  const take: VerdictRecord[] = [], skipped: { id: string; why: string }[] = [];
  for (const v of items) {
    if (v.verdict !== "take" || seen[verdictKey(v)]) continue;
    const at = Date.parse(v.at);
    if (!Number.isFinite(at) || now - at > maxAgeMin * 60_000) continue;
    if (!v.coin) skipped.push({ id: v.id, why: "no coin" });
    else if (v.kill == null || v.target == null) skipped.push({ id: v.id, why: "a take needs a kill and a target to be sized" });
    else take.push(v);
  }
  return { take: take.sort((a, b) => a.at.localeCompare(b.at)), skipped };
}

export const verdictKey = (v: Pick<VerdictRecord, "id">) => `verdict:${v.id}`;

/** The entry intent for a take: a limit at the better of the mark the routine judged and the current mid, so it never
 * chases; the kill is the stop, the target the take-profit. */
export function takeIntent(v: VerdictRecord, mid: number | undefined): OpenIn {
  const ref = v.mark ?? mid ?? 0;
  const m = mid ?? ref;
  const entry = v.side === "long" ? Math.min(ref, m) : Math.max(ref, m);
  const at = (x: string) => `${x.slice(0, 16).replace("T", " ")}Z`;
  return {
    coin: v.coin, side: v.side, orderType: "limit", entry, stop: v.kill!, targets: [v.target!], setup: `routine_${v.kind}`, ...(v.timeframe ? { timeframe: v.timeframe } : {}), reason: `routine take on ${v.kind} ${v.id}: ${v.reason}`,
    trigger: `${v.severity} ${v.kind} on ${v.coin} at ${at(v.ts)}${v.px != null ? `, price ${v.px}` : ""}; the routine took it ${at(v.at)}${v.mark != null ? ` at mark ${v.mark}` : ""}`,
    invalidation: `the routine's kill: ${v.side === "long" ? "a trade below" : "a trade above"} ${v.kill}`,
  };
}
