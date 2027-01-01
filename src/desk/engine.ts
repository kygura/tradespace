// The desk's way into the one execution engine (src/engine/run.ts). Every entry the desk makes, from the decider's
// propose_order, the routine's takes, the rules-only setups, the inbox and a chase's re-price, becomes an Intent and goes
// through here; nothing in the desk sizes or sends an entry itself.
//
//   accounts   the desk's own list (ctx.accounts: Propr's API accounts merged in by syncPropr, then the hand-listed ones).
//   manual     a hand-listed account's ticket goes through the manual broker: recorded in the desk ledger, then the phone.
//   preview    read and evaluate only (a dry desk and `--once`): nothing recorded, queued, sent or logged.
import { hlMids } from "../sources/hyperliquid.ts";
import type { Kv } from "../journal/store.ts";
import { MemoryKv } from "../journal/store.ts";
import { orderClientOf } from "../engine/approve.ts";
import type { ManualSend } from "../engine/executor.ts";
import { liveDeps } from "../engine/readers/accounts.ts";
import { runIntent, type AccountOutcome } from "../engine/run.ts";
import type { AccountMode, Intent } from "../engine/types.ts";
import type { Fetch } from "../http.ts";
import type { AccountsRead } from "./accounts.ts";
import type { DeskAccount } from "./types.ts";

export type DeskEngine = (intent: Intent, o?: { preview?: boolean; asSent?: boolean; maxMode?: AccountMode; /** the agent key that armed it */ key?: string }) => Promise<AccountOutcome[]>;

export interface DeskEngineDeps {
  env: Record<string, string | undefined>;
  /** The desk's store (modes, ledger copies, the engine log). None: an empty one, so every account reads dry. */
  kv: Kv | null;
  accounts: () => DeskAccount[];
  manual: ManualSend;
  now: () => number;
  fetch?: Fetch;
}

/** The accounts as the engine's readers take them, from the desk's current list. */
export function accountsRead(list: DeskAccount[], now: number): AccountsRead {
  return {
    accounts: list.filter((a) => a.enabled && a.status === "active"),
    manual: list.filter((a) => !a.proprAccountId).map((a) => ({ id: a.id, label: a.label, platform: a.platform, size: a.size, status: a.status })),
    notes: [],
    error: null,
    at: new Date(now).toISOString(),
  };
}

export function deskEngine(d: DeskEngineDeps): DeskEngine {
  const fallback = new MemoryKv();
  return (intent, o) => {
    const kv = d.kv ?? fallback;
    const state = liveDeps(d.env, d.kv, { fetch: d.fetch });
    const now = d.now;
    return runIntent(intent, { state: { ...state, accounts: async () => accountsRead(d.accounts(), now()) }, env: d.env, kv, client: orderClientOf(d.env, d.fetch, kv), manual: d.manual, mid: async (coin) => (await hlMids(d.fetch))[coin] ?? null, now, ...(o?.key ? { origin: { keyId: o.key } } : {}) }, o);
  };
}
