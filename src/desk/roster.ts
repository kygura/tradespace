// The routine's view of the accounts, built from the one account list (radar/desk-accounts.json) and nothing else.
// The desk publishes its live list (the file plus the Propr accounts its API lists) to the store after every Propr read;
// the watch puts it on the signal queue as `profiles`, falling back to the file alone when the desk has not written
// one lately. Only active accounts are in it, so nothing downstream sizes for a breached account.
import { floorUsdOf, NO_LIMIT } from "../exec/propr-limits.ts";
import type { Kv } from "../journal/store.ts";
import type { Profiles } from "../watch/config.ts";
import { activeAccounts, parseDeskConfig } from "./rules.ts";
import type { DeskAccount } from "./types.ts";

export const ROSTER_KEY = "desk:roster";
/** Older than this, the desk's copy is ignored and the file is read instead (the desk re-reads Propr hourly). */
export const ROSTER_MAX_AGE_MS = 3 * 3_600_000;
/** What each firm is for, and its rules. It holds no levels, so it goes out as `roles` and not as a plan. */
export const ACCOUNT_ROLES = "docs/account-plan.md";

const usd = (x: number) => `$${Math.round(x).toLocaleString("en-US")}`;

/** One account as the routine reads it: what it is, its limits in dollars and the desk's sizing policy. */
export function accountProfile(a: DeskAccount): Profiles["accounts"][number] {
  const r = a.rules;
  const lev = r.leverage;
  const top = Object.entries(lev.byCoin).filter(([c]) => ["BTC", "ETH", "SOL", "HYPE"].includes(c)).map(([c, x]) => `${c} ${x}x`).join(", ");
  return {
    id: a.id,
    platform: a.platform,
    label: a.label,
    status: a.status,
    size: a.size,
    stage: `${a.stage === "eval" ? "evaluation" : "funded"} (${a.plan})`,
    broker: a.broker === "manual" ? "manual: he places the orders by hand from the desk's tickets" : "Propr API",
    ...(r.targetPct == null ? {} : { target: `${r.targetPct}% (${usd((a.size * r.targetPct) / 100)}), on equity` }),
    floor: Math.round(floorUsdOf({ ddPct: r.maxDdPct, trailing: r.ddType === "trailing" }, a.size, a.lastRead?.highWater ?? 0)),
    floorType: r.maxDdPct >= NO_LIMIT ? "none" : r.ddType === "trailing" ? `trailing ${r.maxDdPct}% of the start under the highest equity, never above the start` : `${r.ddType} ${r.maxDdPct}% from start, equity-based`,
    dailyLoss: r.dailyLossPct >= NO_LIMIT ? "no firm limit" : `${r.dailyLossPct}% of the balance at ${String(Math.floor(r.resetOffsetMin / 60)).padStart(2, "0")}:${String(r.resetOffsetMin % 60).padStart(2, "0")} UTC, on equity`,
    balance: "not recorded here: read the desk ledger (bun run desk status, the Accounts page) or ask him",
    riskPctPerTrade: a.policy.riskPctPerTrade,
    riskUsdPerTrade: Math.round((a.size * a.policy.riskPctPerTrade) / 100),
    maxOpenTrades: a.policy.maxOpenTrades,
    minRR: a.policy.minRR,
    leverage: `${lev.mode === "fixed" ? "fixed by the firm per coin" : "chosen per position up to"}: ${top || `${lev.default}x`}`,
  };
}

/** The profiles the routine gets: active accounts only. */
export function rosterProfiles(accounts: DeskAccount[], at: string): Profiles {
  return { updatedAt: at, roles: ACCOUNT_ROLES, accounts: activeAccounts(accounts).map(accountProfile) };
}

/** From the account file's text alone (no Propr API accounts: the desk's copy carries those). */
export function profilesFromFile(text: string, at: string): Profiles {
  return rosterProfiles(parseDeskConfig(text).accounts, at);
}

export async function writeRoster(kv: Kv, accounts: DeskAccount[], now: number): Promise<void> {
  await kv.set(ROSTER_KEY, rosterProfiles(accounts, new Date(now).toISOString()));
}

/** The desk's last copy, or null when there is none or it is older than ROSTER_MAX_AGE_MS. */
export async function readRoster(kv: Kv, now: number): Promise<Profiles | null> {
  const v = (await kv.get(ROSTER_KEY).catch(() => null)) as Profiles | null;
  if (!v || !Array.isArray(v.accounts) || !v.updatedAt) return null;
  return now - Date.parse(v.updatedAt) <= ROSTER_MAX_AGE_MS ? v : null;
}
