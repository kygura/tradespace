// The manual broker (Breakout has no API): record the ticket in the ledger, then put it on the signal queue (alerts.ts),
// whose routine wake is the owner's phone push. A ticket id already in the ledger is never recorded or alerted again,
// so a retried tick cannot double an order.
import { intentText, sendAll, ticketText } from "./alerts.ts";
import type { Broker, BrokerDeps } from "./broker.ts";

export function manualBroker(d: Pick<BrokerDeps, "book" | "sinks" | "dry">): Broker {
  return {
    kind: "manual",
    async send(t, a, s, room) {
      if (d.book.has(a.id, t.id)) return { status: "duplicate", detail: `ticket ${t.id} already sent to ${a.id}` };
      const pos = t.intent.kind === "open" || t.intent.kind === "cancel" ? undefined : s.positions.find((p) => p.id === (t.intent as { positionId: string }).positionId);
      const text = t.intent.kind === "open" ? ticketText(t, a, room) : intentText(t, a, pos, room);
      if (d.dry()) {
        console.log(`[dry run, not recorded or sent] ${text.title}\n${text.body}`);
        return { status: "dry_run", detail: `${t.id}: ${text.title}` };
      }
      d.book.record(t);
      const coin = t.intent.kind === "open" ? t.intent.coin : (pos?.coin ?? "");
      const alert = { ...text, coin, kind: "manual_order", id: t.id, detail: { ticket: t } };
      const delivered = await sendAll(d.sinks.filter((x) => x.name !== "console"), alert);
      await sendAll(d.sinks.filter((x) => x.name === "console"), alert);
      const remote = d.sinks.some((x) => x.name !== "console");
      return { status: "sent", detail: `${t.id}: ${text.title}${remote ? (delivered ? "" : " (signal queue write FAILED: console only)") : " (no signal queue configured: console only)"}` };
    },
  };
}
