// Tickets sent to a hand-listed account from outside the desk process: the agent API and an owner's approval send through
// the signal queue (src/engine/approve.ts queueManualSend), which the desk's own ledger never sees. The desk's file is the
// master of its ledger and mirrors it over the store's copy, so nothing can be added to that copy safely. These tickets are
// kept in their own store record instead, written by compare-and-set; the account reader (readers/manual.ts) counts them
// as resting entries until they expire, so a second call sees the first one's risk, coin and entry count.
//
// Not in the desk ledger: `desk fill` still needs the ticket by hand. A record whose ticket id the ledger does carry (the
// owner filled it there) is ignored by the reader.
import type { Ticket } from "../desk/types.ts";
import type { Kv } from "../journal/store.ts";

export const outsideKey = (accountId: string) => `engine:tickets:${accountId}`;
const KEPT = 50;

type VKv = Pick<Kv, "getVersioned" | "setIfVersion">;
const asList = (v: unknown): Ticket[] => (Array.isArray(v) ? (v.filter((t) => t && typeof t === "object" && typeof (t as Ticket).id === "string") as Ticket[]) : []);

/** The tickets still open (not past their expiry). */
export const liveOutside = (v: unknown, now: number): Ticket[] => asList(v).filter((t) => Date.parse(t.expiresAt) > now);

/** Adds the ticket under compare-and-set (same id is kept once). Throws when it cannot be written: the caller sends nothing. */
export async function recordOutside(kv: VKv, accountId: string, t: Ticket, now: number): Promise<void> {
  for (let i = 0; i < 5; i++) {
    const { value, version } = await kv.getVersioned(outsideKey(accountId));
    const cur = liveOutside(value, now).filter((x) => x.id !== t.id);
    if (await kv.setIfVersion(outsideKey(accountId), version, [t, ...cur].slice(0, KEPT))) return;
  }
  throw new Error("the record of tickets sent outside the desk kept changing under this write");
}
