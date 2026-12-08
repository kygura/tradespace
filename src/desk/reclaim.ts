// Margin reclaim, ported from propr-desk (agent/src/reclaim.ts): when a higher-rung entry is cut by free margin, unconfirmed
// entry tickets on the same account that rank below it (a lower rung, none recorded, or stale by distance) are withdrawn
// first. Never a position, never a ticket on the new entry's own coin and side.
import type { Ticket } from "./types.ts";

export interface ReclaimPick { ticket: Ticket; margin: number; why: string }

export function planReclaim(a: { needMargin: number; rung: number; pending: Ticket[]; mids: Record<string, number | undefined>; maxAwayPct: number; exclude: { coin: string; side: string } }): { picks: ReclaimPick[]; freed: number } {
  if (!(a.needMargin > 0)) return { picks: [], freed: 0 };
  const cands = a.pending.flatMap((t): Array<ReclaimPick & { rung: number | null; dist: number }> => {
    if (t.status !== "sent" || t.intent.kind !== "open") return [];
    const { coin, side, entry } = t.intent;
    if (coin === a.exclude.coin && side === a.exclude.side) return [];
    const rung = t.rung ?? null, mid = a.mids[coin], dist = mid && mid > 0 ? (Math.abs(entry - mid) / mid) * 100 : 0;
    const stale = dist > a.maxAwayPct && (rung === null || rung <= a.rung);
    const why = rung === null ? "no rung recorded" : rung < a.rung ? `R${rung} is below R${a.rung}` : stale ? `${dist.toFixed(2)}% from the mid, over ${a.maxAwayPct}%` : "";
    if (!why) return [];
    return [{ ticket: t, margin: (t.notionalUsd ?? 0) / (t.leverage || 1), why, rung, dist }];
  });
  cands.sort((x, y) => (x.rung ?? 0) - (y.rung ?? 0) || y.dist - x.dist);
  const picks: ReclaimPick[] = [];
  let freed = 0;
  for (const c of cands) { if (freed >= a.needMargin) break; picks.push({ ticket: c.ticket, margin: c.margin, why: c.why }); freed += c.margin; }
  return { picks, freed };
}
