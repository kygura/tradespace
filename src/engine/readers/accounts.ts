// Account state readers: one AccountSnapshot per active desk account, read from where each lives, plus the matching
// RiskProfile. Read only. A failure on one account is reported and the others still return.
//   Propr    by the account's own id from Propr's API (readers/propr.ts), never PROPR_ACCOUNT_ID.
//   manual   from the desk ledger's copy in the store (readers/manual.ts).
// Mode per account: the setups inbox's modes (desk:inbox, src/desk/inbox.ts), else the legacy desk setting
// (PROPR_TRADE_MODE=auto bound to one Propr account id, src/exec/approvals.ts), else dry. No mode is stored here.
// Nothing runs at import: no env, no network, no clock.
import type { AccountsRead } from "../../desk/accounts.ts";
import { readInbox } from "../../desk/inbox-store.ts";
import type { DeskAccount } from "../../desk/types.ts";
import { ProprClient, proprBaseUrl } from "../../exec/propr.ts";
import type { Fetch } from "../../http.ts";
import type { Kv } from "../../journal/store.ts";
import { accountsSource } from "../../desk/accounts.ts";
import type { AccountMode, AccountSnapshot, RiskProfile } from "../types.ts";
import { readManualSnapshot } from "./manual.ts";
import { profileOf } from "./profile.ts";
import { attemptsOnce, readProprSnapshot, type ProprSource } from "./propr.ts";

type Env = Record<string, string | undefined>;

export interface StateDeps {
  /** The active accounts (src/desk/accounts.ts accountsSource: Propr's API list plus the hand-listed ones). */
  accounts: () => Promise<AccountsRead>;
  /** Propr's reads; null without a key (Propr accounts then error one by one). */
  propr: ProprSource | null;
  /** The desk's store: ledger copies, the inbox's modes, the guard's memo. Null: no store (seed figures, all dry). */
  kv: Kv | null;
  /** The desk's saved trade mode as the executor reads it (PROPR_TRADE_MODE, PROPR_TRADE_MODE_ACCOUNT). */
  legacyTradeMode?: { mode?: string; account?: string };
  /** TRADING_ENABLED and PROPR_KILL, read once by the caller; both off when absent (the profile default). */
  switches?: RiskProfile["switches"];
}

export interface AccountsState {
  snapshots: AccountSnapshot[];
  /** The profile for each snapshot, by account id. */
  profiles: Record<string, RiskProfile>;
  /** Accounts that could not be read, and source problems (accountId "*"). */
  errors: Array<{ accountId: string; reason: string }>;
  /** Listed but not sized (breached or dropped), with why. */
  skipped: Array<{ accountId: string; reason: string }>;
  notes: string[];
}

const MODES: readonly string[] = ["dry", "approve", "auto"];
const msg = (e: unknown) => String(e instanceof Error ? e.message : e).slice(0, 300);

export function modeFor(a: DeskAccount, modes: Record<string, string>, legacy?: StateDeps["legacyTradeMode"]): AccountMode {
  const set = modes[a.id];
  if (set && MODES.includes(set)) return set as AccountMode;
  const bound = legacy?.account?.trim();
  if (a.proprAccountId && legacy?.mode?.trim().toLowerCase() === "auto" && bound && bound === a.proprAccountId) return "auto";
  return "dry";
}

export async function readAccounts(deps: StateDeps, now: number): Promise<AccountsState> {
  const out: AccountsState = { snapshots: [], profiles: {}, errors: [], skipped: [], notes: [] };
  let read: AccountsRead;
  try {
    read = await deps.accounts();
  } catch (e) {
    out.errors.push({ accountId: "*", reason: `account list unreadable: ${msg(e)}` });
    return out;
  }
  if (read.error) out.errors.push({ accountId: "*", reason: read.error });
  out.notes.push(...read.notes);
  for (const m of read.manual) if (m.status !== "active") out.skipped.push({ accountId: m.id, reason: `status ${m.status}` });

  let modes: Record<string, string> = {};
  if (deps.kv) {
    try {
      modes = (await readInbox(deps.kv)).modes;
    } catch (e) {
      out.notes.push(`modes unreadable (${msg(e)}): every account dry`);
    }
  }
  const propr = deps.propr ? attemptsOnce(deps.propr) : null;
  const results = await Promise.all(
    read.accounts.map(async (a): Promise<{ s: AccountSnapshot } | { e: string } | { skip: string }> => {
      if (!a.enabled || a.status !== "active") return { skip: "not active" };
      try {
        const mode = modeFor(a, modes, deps.legacyTradeMode);
        if (a.proprAccountId) {
          if (!propr) return { e: "no Propr client (PROPR_API_KEY missing)" };
          return { s: await readProprSnapshot(a, { client: propr.client, kv: deps.kv, mode, now }) };
        }
        return { s: await readManualSnapshot(a, { kv: deps.kv, mode, now, notes: out.notes }) };
      } catch (e) {
        return { e: msg(e) };
      }
    }),
  );
  read.accounts.forEach((a, i) => {
    const r = results[i]!;
    if ("s" in r) {
      out.snapshots.push(r.s);
      out.profiles[a.id] = profileOf(a, deps.switches);
    } else if ("e" in r) out.errors.push({ accountId: a.id, reason: r.e });
    else out.skipped.push({ accountId: a.id, reason: r.skip });
  });
  return out;
}

/** The live deps from the environment: Propr's reads with the key, the desk accounts source, the legacy trade mode.
 * Call it at start-up, not at import. */
export function liveDeps(env: Env, kv: Kv | null, o: { fetch?: Fetch; accountsTtlMs?: number } = {}): StateDeps {
  const key = env.PROPR_API_KEY?.trim();
  const propr = key ? new ProprClient(key, proprBaseUrl(env.PROPR_API_URL), o.fetch ?? fetch) : null;
  return {
    accounts: accountsSource(env, { reader: propr, ttlMs: o.accountsTtlMs ?? 0 }),
    propr,
    kv,
    legacyTradeMode: { mode: env.PROPR_TRADE_MODE, account: env.PROPR_TRADE_MODE_ACCOUNT },
    switches: { tradingEnabled: /^(1|true|yes|on)$/i.test(env.TRADING_ENABLED?.trim() ?? ""), killed: /^(1|true|yes|on)$/i.test(env.PROPR_KILL?.trim() ?? "") },
  };
}
