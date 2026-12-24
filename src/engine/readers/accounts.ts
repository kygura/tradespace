// Account state readers: one AccountSnapshot per active desk account, read from where each lives, plus the matching
// RiskProfile. Read only. A failure on one account is reported and the others still return.
//   Propr    by the account's own id from Propr's API (readers/propr.ts); the environment names no account.
//   manual   from the desk ledger's copy in the store (readers/manual.ts).
// Mode per account: the engine's mode store (kv desk:modes, src/engine/modes.ts), else dry.
// Nothing runs at import: no env, no network, no clock.
import type { AccountsRead } from "../../desk/accounts.ts";
import type { DeskAccount } from "../../desk/types.ts";
import { ProprClient, proprBaseUrl } from "../../exec/propr.ts";
import type { Fetch } from "../../http.ts";
import type { Kv } from "../../journal/store.ts";
import { accountsSource } from "../../desk/accounts.ts";
import { modeOf, readModes } from "../modes.ts";
import type { AccountMode, AccountSnapshot, RiskProfile } from "../types.ts";
import { liveProfiles, type ProfileFor } from "./live.ts";
import { readManualSnapshot } from "./manual.ts";
import { profileOf } from "./profile.ts";
import { attemptsOnce, readProprSnapshot, type ProprSource } from "./propr.ts";

type Env = Record<string, string | undefined>;

export interface StateDeps {
  /** The active accounts (src/desk/accounts.ts accountsSource: Propr's API list plus the hand-listed ones). */
  accounts: () => Promise<AccountsRead>;
  /** Propr's reads; null without a key (Propr accounts then error one by one). */
  propr: ProprSource | null;
  /** The desk's store: ledger copies, the modes, the guard's memo. Null: no store (seed figures, all dry). */
  kv: Kv | null;
  /** TRADING_ENABLED and PROPR_KILL, read once by the caller; both off when absent (the profile default). */
  switches?: RiskProfile["switches"];
  /** The live risk profiles (liveDeps: server env, the desk's settings, the stored limits), read once per call. Left
   * out, an account's profile is the engine's defaults for its firm and rules (profileOf with `switches`). */
  profiles?: (now: number) => Promise<ProfileFor>;
}

export interface AccountsState {
  snapshots: AccountSnapshot[];
  /** The desk accounts the snapshots were read for, by id (the executor needs the Propr account id to send). */
  accounts: Record<string, DeskAccount>;
  /** The profile for each snapshot, by account id. */
  profiles: Record<string, RiskProfile>;
  /** The profile for any desk account (a last good snapshot is decided on a profile read now, not the old one). */
  profileFor: ProfileFor;
  /** Accounts that could not be read, and source problems (accountId "*"). */
  errors: Array<{ accountId: string; reason: string }>;
  /** Listed but not sized (breached or dropped), with why. */
  skipped: Array<{ accountId: string; reason: string }>;
  notes: string[];
}

const msg = (e: unknown) => String(e instanceof Error ? e.message : e).slice(0, 300);

/** The account's mode in a map of stored modes: dry unless listed. */
export const modeFor = (a: DeskAccount, modes: Record<string, string>): AccountMode => modeOf(modes, a.id);

const blockedFor = (switches: RiskProfile["switches"] | undefined, why: string): ProfileFor => (a) => ({ ...profileOf(a, switches), blocked: why });

/** `only`: read just this desk account (an approval re-checks the one account it names). */
export async function readAccounts(deps: StateDeps, now: number, opts: { only?: string } = {}): Promise<AccountsState> {
  const profileFor: ProfileFor = deps.profiles ? await deps.profiles(now).catch((e) => blockedFor(deps.switches, `risk profile not readable (${msg(e)}): no new entry`)) : (a) => profileOf(a, deps.switches);
  const out: AccountsState = { snapshots: [], accounts: {}, profiles: {}, profileFor, errors: [], skipped: [], notes: [] };
  let read: AccountsRead;
  try {
    read = await deps.accounts();
  } catch (e) {
    out.errors.push({ accountId: "*", reason: `account list unreadable: ${msg(e)}` });
    return out;
  }
  if (read.error) out.errors.push({ accountId: "*", reason: read.error });
  out.notes.push(...read.notes);
  for (const m of read.manual) if (m.status !== "active" && (!opts.only || m.id === opts.only)) out.skipped.push({ accountId: m.id, reason: `status ${m.status}` });
  // Listed for exits only (Propr gives no starting balance): named in an intent it is refused with that reason.
  for (const x of read.exitOnly ?? []) if (!opts.only || x.id === opts.only) out.skipped.push({ accountId: x.id, reason: x.size > 0 ? "2-Step: its trailing floor is not known, so no entry is sized on it (exits still work)" : "Propr gives no starting balance for it: exits only, no entry is sized" });
  const listed = opts.only ? read.accounts.filter((a) => a.id === opts.only) : read.accounts;

  // readModes never throws: a store that cannot be read leaves every account dry.
  const modes = await readModes(deps.kv);
  const propr = deps.propr ? attemptsOnce(deps.propr) : null;
  const results = await Promise.all(
    listed.map(async (a): Promise<{ s: AccountSnapshot } | { e: string } | { skip: string }> => {
      if (!a.enabled || a.status !== "active") return { skip: "not active" };
      try {
        const mode = modeFor(a, modes);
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
  listed.forEach((a, i) => {
    const r = results[i]!;
    if ("s" in r) {
      out.snapshots.push(r.s);
      out.accounts[a.id] = a;
      out.profiles[a.id] = profileFor(a);
    } else if ("e" in r) out.errors.push({ accountId: a.id, reason: r.e });
    else out.skipped.push({ accountId: a.id, reason: r.skip });
  });
  return out;
}

/** The live deps from the environment: Propr's reads with the key, the desk accounts source.
 * Call it at start-up, not at import. */
export function liveDeps(env: Env, kv: Kv | null, o: { fetch?: Fetch; accountsTtlMs?: number } = {}): StateDeps {
  const key = env.PROPR_API_KEY?.trim();
  const propr = key ? new ProprClient(key, proprBaseUrl(env.PROPR_API_URL), o.fetch ?? fetch) : null;
  return {
    accounts: accountsSource(env, { reader: propr, ttlMs: o.accountsTtlMs ?? 0, kv }),
    propr,
    kv,
    switches: { tradingEnabled: /^(1|true|yes|on)$/i.test(env.TRADING_ENABLED?.trim() ?? ""), killed: /^(1|true|yes|on)$/i.test(env.PROPR_KILL?.trim() ?? "") },
    // The profile the old paths apply, built from the env, the desk's settings and the stored limits (readers/live.ts).
    profiles: async (now) => (await liveProfiles(env, kv, now)).profileFor,
  };
}
