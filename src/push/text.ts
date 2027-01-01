// What a phone shows for a queue item, and until when it is worth ringing. The words are for a lock screen anyone can read:
// the coin, the side and what happened. Never the queue's own text, which has sizes, prices and accounts in it.
import type { Proposal } from "../exec/approvals.ts";
import { parseTimeframe } from "../timeframe.ts";
import type { DeskKind, QueuedSignal } from "../watch/queue.ts";

/** The kinds that ring, and how long after the event they still may. An order also ends at its own expiry. */
export const RINGS = { order_proposed: "4h", manual_order: "15m", limit_breach: "1h", order_failed: "1h", guard_upkeep: "1h", server_loop: "1h" } as const satisfies Partial<Record<DeskKind, string>>;
type Ring = keyof typeof RINGS;
export const rungBy = (kind: string): kind is Ring => Object.hasOwn(RINGS, kind);

/** `until`: ms. For an order it is also what the phone counts down to. */
export type Alert = { title: string; until: number; counts: boolean };

const coinOf = (x: Pick<QueuedSignal, "coin">) => (/^[A-Za-z0-9:]{1,20}$/.test(x.coin) ? x.coin : null);

/** The desk's alerts by the start of their key (src/desk/position-alerts.ts, upkeepAlerts in src/desk/loop.ts). */
const POSITION: Record<string, string> = { nostop: "has no stop.", nearstop: "is close to its stop.", stopx: "crossed its stop.", tgtx: "reached its target." };
const LIMIT: Record<string, string> = { daily: "An account is close to its daily loss limit.", floor: "An account is close to its loss floor.", target: "An account reached its target." };

function words(x: QueuedSignal): string {
  const coin = coinOf(x);
  const key = /^desk-[a-z_]+-([a-z]+):/.exec(x.id)?.[1] ?? "";
  switch (x.kind as Ring) {
    case "manual_order":
      if (POSITION[key]) return `${coin ?? "A position"} ${POSITION[key]}`;
      if (key === "expired") return coin ? `An order on ${coin} expired.` : "An order expired.";
      if (x.id.startsWith("engine-ticket-")) return coin ? `An order on ${coin} is yours to place.` : "An order is yours to place.";
      return coin ? `${coin} needs a look.` : "Something needs a look.";
    case "limit_breach":
      if (x.id.startsWith("agent-budget-")) return "An agent lost all it may lose.";
      return LIMIT[key] ?? "An account is close to a limit.";
    case "order_failed": {
      const on = coin ? ` on ${coin}` : "";
      if (x.id.startsWith("engine-stop-refused-")) return `A stop${on} was refused.`;
      if (x.id.startsWith("engine-unsure-filled-")) return `An unconfirmed order${on} filled.`;
      if (x.id.startsWith("engine-unsure-")) return `An order${on} may not have gone through.`;
      if (x.id.startsWith("engine-failed-")) return `An order${on} failed.`;
      return `An order${on} needs a look.`;
    }
    case "guard_upkeep":
      return coin ? `The stop on ${coin} was tightened.` : "A stop was tightened.";
    case "server_loop":
      return x.id.includes("-up-") ? "The server works again." : "Part of the server stopped working.";
    case "order_proposed":
      return "An order needs your OK.";
  }
}

/** The proposal an order_proposed item is about. */
export const proposalIdOf = (x: Pick<QueuedSignal, "id">) => (x.id.startsWith("engine-proposed-") ? x.id.slice("engine-proposed-".length) : null);

/** What to send for an item now, or null: not a kind that rings, too old, or an order that was already answered. */
export function alertOf(x: QueuedSignal, now: number, proposals: Proposal[]): Alert | null {
  if (!rungBy(x.kind) || x.recordOnly) return null;
  let until = Date.parse(x.ts) + parseTimeframe(RINGS[x.kind])! * 60_000;
  if (!(until > now)) return null;
  if (x.kind !== "order_proposed") return { title: words(x), until, counts: false };
  const p = proposals.find((y) => y.id === proposalIdOf(x));
  if (!p || p.status !== "pending") return null;
  until = Math.min(until, Date.parse(p.expires));
  if (!(until > now)) return null;
  const coin = coinOf(p);
  return { title: coin ? `${coin} ${p.side === "short" ? "short" : "long"} needs your OK.` : words(x), until, counts: true };
}
