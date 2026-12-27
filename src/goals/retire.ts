// A goal holds the aim and the reasoning, never an order or a price level: those are worked out from the market when
// they are used, and the only stored ones are setups in the inbox (src/desk/inbox.ts), each with its time and expiry.
// Goals written before 27 Dec 2026 may still carry trade proposals and price checks. This takes them out of use and
// keeps them on their node as dated history. Titles and text are never touched. Pure: the goals pass
// (src/goals/recheck.ts) writes the result.
import { isLevelCheck, type GoalDoc } from "./contract.ts";

export const RETIRE_REASON = "Goals hold no orders or price levels: the stored ones are history, and none is a source for a trade";

/** The goal with its orders and price checks retired, as one logged revision; null when it holds none. */
export function retireOrders(doc: GoalDoc, at: string): GoalDoc | null {
  const d = structuredClone(doc);
  const changes: string[] = [];
  for (const n of d.nodes) {
    const checks = n.checks.filter((c) => isLevelCheck(c.check));
    const live = n.kind === "proposal" && (n.status === "active" || n.status === "blocked");
    if (!n.proposal && !checks.length && !live) continue;
    const order = n.proposal;
    if (order || checks.length) n.retired = [...(n.retired ?? []), { at, status: n.status, proposal: order, checks }];
    n.proposal = null;
    n.checks = n.checks.filter((c) => !isLevelCheck(c.check));
    if (live) n.status = "dropped";
    n.updatedAt = at;
    changes.push(`${n.id} "${n.title}": ${[order && "order", checks.length && `${checks.length} price check(s)`, live && "trade idea"].filter(Boolean).join(", ")} retired, kept as history`);
  }
  if (!changes.length) return null;
  const rev = d.goal.headRev + 1;
  d.goal.headRev = rev;
  d.goal.updatedAt = at;
  d.revisions = [{ rev, at, author: "system" as const, reason: RETIRE_REASON, changes }, ...d.revisions];
  return d;
}
