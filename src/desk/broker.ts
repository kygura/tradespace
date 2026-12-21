// How a ticket reaches a firm, for everything that is not an entry (entries go through the engine, src/desk/engine.ts).
// "manual" (Breakout, no API): the ticket is recorded and sent to the owner's phone, who places it by hand and reports
// the fill (`bun run desk fill`). "propr": the repo's Propr path (src/core/propr.ts): close, cancel by order id, balance.
import type { Kv } from "../journal/store.ts";
import type { AccountState, AlertSink, BrokerKind, DeskAccount, FirmBook, Room, Ticket } from "./types.ts";
import { manualBroker } from "./broker-manual.ts";
import { proprBroker, type ProprOps } from "./broker-propr.ts";

export interface BrokerResult {
  /** sent: alert out (manual); placed / proposed: Propr took it (proposed = waits for the owner's approval);
   * dry_run: built, nothing recorded or sent; duplicate: this ticket was already handled; refused / failed: not done. */
  status: "sent" | "placed" | "proposed" | "dry_run" | "duplicate" | "refused" | "failed";
  detail: string;
}

export interface Broker {
  kind: BrokerKind;
  send(ticket: Ticket, account: DeskAccount, state: AccountState, room?: Room): Promise<BrokerResult>;
  /** Withdraw the desk's own orders on a symbol by id, one by one (a chase re-pricing); never every order on it. Propr only.
   * `ok: false` stops at the first one that could not be cancelled (filled, gone): later ones are left alone. */
  cancelOrders?(account: DeskAccount, symbol: string, orderIds: string[]): Promise<{ ok: boolean; note: string }>;
  /** Live balance and equity from the firm, when it has an API (Propr). */
  refresh?(account: DeskAccount): Promise<{ balance: number; equity: number; dayStartBalance: number; firm?: FirmBook } | null>;
}

/** What brokers write to: the desk's ledger (ledger.ts) behind two calls, so tests can hold it in memory. */
export interface TicketBook {
  has(accountId: string, ticketId: string): boolean;
  record(ticket: Ticket): void;
}

export interface BrokerDeps {
  book: TicketBook;
  sinks: AlertSink[];
  /** Build and show tickets but record and send nothing (`--once`, or TRADING_ENABLED not true). */
  dry: () => boolean;
  env: Record<string, string | undefined>;
  /** The desk's store (the server's kv): the Propr path's journal, approvals and switches. Absent or null: kvFromEnv. */
  kv?: Kv | null;
  /** Stand-ins for src/core/propr.ts (tests). */
  propr?: ProprOps;
}

/** One broker per account kind, built once. */
export function brokerFactory(d: BrokerDeps): (a: DeskAccount) => Broker {
  const manual = manualBroker(d);
  const propr = proprBroker(d);
  return (a) => (a.broker === "propr" ? propr : manual);
}
