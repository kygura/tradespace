// One home for account balances: the desk ledger. The desk keeps each account's live balance in its ledger
// (DESK_STATE_DIR/<id>.json, src/desk/ledger.ts) and mirrors it to the store on every save as desk:state:<id>. An
// account's lastRead in radar/desk-accounts.json is only the owner's dashboard read the ledger starts from. Anything
// that shows a balance outside the desk process (the journal's /api/state, so the web app's Accounts page) reads it
// here: the ledger's copy in the store when there is one, else the seed, else the account's starting size, and says
// which. The journal's own per-firm balance (src/journal/engine.ts computeStats, from logged trades) is legacy.
import type { Kv } from "../journal/store.ts";
import { loadDeskConfig } from "./rules.ts";
import type { DeskAccount } from "./types.ts";

/** The store key the ledger mirrors one account to. */
export const ledgerKey = (accountId: string) => `desk:state:${accountId}`;

export type BalanceSource = "ledger" | "seed" | "size";

export interface DeskBalance {
  id: string;
  label: string;
  platform: DeskAccount["platform"];
  plan: string;
  stage: DeskAccount["stage"];
  size: number;
  enabled: boolean;
  balance: number;
  equity: number;
  /** The balance at the firm's last daily reset, which the daily loss limit is measured from. */
  dayStartBalance: number;
  openPositions: number;
  /** When the number was written (ledger) or read (seed); null for the starting size. */
  at: string | null;
  source: BalanceSource;
  /** Where the number came from, in words. */
  from: string;
}

type Ledger = { accountId: string; balance: number; equity: number; dayStartBalance?: number; positions?: unknown[]; updatedAt?: string };
const fin = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);
const isLedger = (v: unknown, id: string): v is Ledger => !!v && typeof v === "object" && (v as Ledger).accountId === id && fin((v as Ledger).balance) && fin((v as Ledger).equity);

/** One account's balance: the ledger's copy when it is one, else the seed, else the size. `note` explains a failed read. */
export function balanceOf(a: DeskAccount, ledger: unknown, note?: string): DeskBalance {
  const base = { id: a.id, label: a.label, platform: a.platform, plan: a.plan, stage: a.stage, size: a.size, enabled: a.enabled };
  const tail = note ? `; ${note}` : "";
  if (isLedger(ledger, a.id)) {
    const at = typeof ledger.updatedAt === "string" ? ledger.updatedAt : null;
    return { ...base, balance: ledger.balance, equity: ledger.equity, dayStartBalance: fin(ledger.dayStartBalance) ? ledger.dayStartBalance : ledger.balance, openPositions: Array.isArray(ledger.positions) ? ledger.positions.length : 0, at, source: "ledger", from: `the desk ledger${at ? `, written ${at}` : ""}${tail}` };
  }
  const r = a.lastRead;
  if (r) return { ...base, balance: r.balance, equity: r.equity, dayStartBalance: r.dayStartBalance, openPositions: 0, at: r.readAt, source: "seed", from: `radar/desk-accounts.json lastRead, the owner's dashboard read of ${r.readAt} (no ledger in the store yet)${tail}` };
  return { ...base, balance: a.size, equity: a.size, dayStartBalance: a.size, openPositions: 0, at: null, source: "size", from: `the starting size (no ledger in the store and no dashboard read yet)${tail}` };
}

/** Every account's balance, the ledger first. A store that can't be read falls back to the seed and says so. */
export async function readDeskBalances(kv: Kv, accounts: DeskAccount[]): Promise<DeskBalance[]> {
  return Promise.all(
    accounts.map(async (a) => {
      try {
        return balanceOf(a, await kv.get(ledgerKey(a.id)));
      } catch (e) {
        return balanceOf(a, null, `store not read (${e instanceof Error ? e.message : String(e)})`);
      }
    }),
  );
}

/** The desk's accounts as the journal app sees them (DESK_ACCOUNTS_PATH, else radar/desk-accounts.json), read once.
 * A missing or bad file gives none and the reason. */
export function deskAccountsFor(env: Record<string, string | undefined>): () => { accounts: DeskAccount[]; error: string | null } {
  let got: { accounts: DeskAccount[]; error: string | null } | null = null;
  return () => {
    if (got) return got;
    try {
      got = { accounts: loadDeskConfig(env.DESK_ACCOUNTS_PATH?.trim() || undefined).accounts, error: null };
    } catch (e) {
      got = { accounts: [], error: e instanceof Error ? e.message : String(e) };
    }
    return got;
  };
}
