// How the order gateway sends (src/orders/gateway.ts): one request at a time, read back by intentId when the send
// errors. submitReduce is the reduce lane the guard uses: reduce-only orders only, no entry checks.
import { ProprError, type ProprClient, type ProprOrderRequest } from "../exec/propr.ts";

type SendClient = Pick<ProprClient, "createOrders" | "orders">;

/** The send got no clear answer and the account does not show the orders (or could not be read): Propr may still have
 * taken them, or take them in a moment. Never read as "not sent". */
export class SendUnsure extends Error {}

/** Propr answered and said no. A timeout, a dropped connection, a 5xx or an unreadable answer says nothing either way. */
const refused = (e: unknown) => e instanceof ProprError && e.status >= 400 && e.status < 500 && e.status !== 408;

export type Submitted = { rows: Array<Record<string, unknown>>; reconciled: boolean };

/**
 * Send one request (one entry with its stop and targets, or one close). When the send errors, the account's orders are
 * read back: orders carrying this request's intentIds were taken by Propr, and they are returned (reconciled) instead
 * of the error, so the caller never reports as unsent, or sends again, what is already at the venue. When none of them
 * is there, a refusal stands as it is; any other error is thrown as SendUnsure, as is a failed read-back.
 */
export async function submitOrders(client: SendClient, accountId: string, req: { orderGroupId?: string; orders: ProprOrderRequest[] }): Promise<Submitted> {
  try {
    return { rows: await client.createOrders(accountId, req), reconciled: false };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const ids = new Set(req.orders.map((o) => o.intentId));
    let seen: Array<Record<string, unknown>>;
    try {
      seen = (await client.orders(accountId)).filter((o) => ids.has(String(o.intentId)));
    } catch {
      throw new SendUnsure(`${msg} (the orders could not be read back: check the account before sending again)`);
    }
    if (!seen.length) {
      if (refused(e)) throw e;
      throw new SendUnsure(`${msg} (not on the account yet: Propr may still take it)`);
    }
    return { rows: seen, reconciled: true };
  }
}

/** Statuses that mean the venue did not keep the order. */
const NOT_TAKEN = ["rejected", "cancelled", "canceled", "expired", "failed"];

/** The status the venue gave one request's order: its own row by intentId, else the only row. Null when it did not say. */
export const statusOf = (s: Submitted, intentId: string): string | null => {
  const row = s.rows.find((r) => r.intentId === intentId) ?? (s.rows.length === 1 && s.rows[0]!.intentId == null ? s.rows[0] : undefined);
  return row?.status == null ? null : String(row.status);
};
export const notTaken = (status: string | null): boolean => status != null && NOT_TAKEN.includes(status);

/** The reduce lane: closes and other reduce-only orders. Refuses, before sending, a request that could open or add. */
export async function submitReduce(client: SendClient, accountId: string, req: { orderGroupId?: string; orders: ProprOrderRequest[] }): Promise<Submitted> {
  if (!req.orders.length || req.orders.some((o) => o.reduceOnly !== true)) throw new Error("the reduce lane takes reduce-only orders only: nothing sent");
  return submitOrders(client, accountId, req);
}
