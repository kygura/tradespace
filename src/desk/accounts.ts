// The accounts the desk trades, from their two sources and nowhere else:
//   Propr   every active challenge or funded account Propr's API lists for PROPR_API_KEY (src/desk/propr-accounts.ts,
//           GETs only), with its live balance.
//   manual  the active entries of radar/desk-accounts.json "accounts" (accounts with no API, Breakout), added or marked
//           breached by hand when the owner says so.
// The journal's /api/state and GET /api/public/accounts (balances only with a key) read this; the desk loop builds the same list
// (setupDesk + syncAccounts) and publishes it as desk:roster for the watch. Breached accounts are named but never sized.
import { floorUsdOf, NO_LIMIT } from "../exec/propr-limits.ts";
import type { Kv } from "../journal/store.ts";
import { balanceOf, ledgerKey } from "./balances.ts";
import { discoverPropr, proprReader, type ProprReader } from "./propr-accounts.ts";
import { activeAccounts, loadDeskConfig } from "./rules.ts";
import type { DeskAccount, OwnLimits } from "./types.ts";

type Env = Record<string, string | undefined>;

/** A hand-listed account as the public list names it. */
export interface ManualEntry {
  id: string;
  label: string;
  platform: DeskAccount["platform"];
  size: number;
  status: DeskAccount["status"];
}

export interface AccountsRead {
  /** Active accounts only: Propr from its API, then the active hand-listed ones. */
  accounts: DeskAccount[];
  /** Propr accounts whose starting balance Propr does not give: never sized, but exits and reads reach them. */
  exitOnly?: DeskAccount[];
  /** Every hand-listed account with its status (breached ones included). */
  manual: ManualEntry[];
  /** Firms whose list was read in full just now, so an account missing from it is closed. Never a firm that failed to read. */
  listed?: Array<"propr" | "breakout">;
  notes: string[];
  /** A source that failed (config unreadable, Propr unreachable); the other source still answers. */
  error: string | null;
  at: string;
}

/** Both sources, cached `ttlMs` (default 5 minutes: the Propr read is 1 + N GETs). A failed Propr read keeps the last
 * good Propr list and says so. */
export function accountsSource(env: Env, o: { reader?: ProprReader | null; now?: () => number; ttlMs?: number; kv?: Kv | null } = {}): () => Promise<AccountsRead> {
  const now = o.now ?? Date.now;
  const ttl = o.ttlMs ?? 5 * 60_000;
  const reader = o.reader !== undefined ? o.reader : proprReader(env, fetch, o.kv);
  let cached: { at: number; read: AccountsRead } | null = null;
  let lastPropr: DeskAccount[] = [];
  let lastExitOnly: DeskAccount[] = [];
  let inflight: Promise<AccountsRead> | null = null;
  const load = async (): Promise<AccountsRead> => {
    const errors: string[] = [];
    const notes: string[] = [];
    let manual: DeskAccount[] = [];
    let entries: ManualEntry[] = [];
    let fromApi = true;
    const listed: Array<"propr" | "breakout"> = [];
    let policy = {};
    let own: Record<string, OwnLimits> | undefined;
    try {
      const c = loadDeskConfig(env.DESK_ACCOUNTS_PATH?.trim() || undefined);
      manual = activeAccounts(c.accounts);
      entries = c.accounts.map((a) => ({ id: a.id, label: a.label, platform: a.platform, size: a.size, status: a.status }));
      fromApi = c.propr.fromApi;
      policy = c.propr.policy;
      own = c.propr.own;
      listed.push("breakout");
    } catch (e) {
      errors.push(e instanceof Error ? e.message : String(e));
    }
    let propr: DeskAccount[] = [];
    let exitOnly: DeskAccount[] = [];
    if (!fromApi) notes.push("Propr accounts: off (propr.fromApi is false)");
    else if (!reader) notes.push("Propr accounts: no PROPR_API_KEY, none read");
    else {
      try {
        const r = await discoverPropr(reader, { env, policy, own, now: now(), kv: o.kv });
        propr = lastPropr = r.accounts;
        exitOnly = lastExitOnly = r.exitOnly;
        notes.push(...r.notes);
        listed.push("propr");
        if (!propr.length) notes.push("Propr accounts: the API lists no active challenge or funded account");
      } catch (e) {
        propr = lastPropr;
        exitOnly = lastExitOnly;
        errors.push(`Propr read failed${lastPropr.length ? ", showing the last good read" : ""}: ${String(e instanceof Error ? e.message : e).slice(0, 200)}`);
      }
    }
    return { accounts: [...propr, ...manual], exitOnly, manual: entries, listed, notes, error: errors.length ? errors.join("; ") : null, at: new Date(now()).toISOString() };
  };
  return () => {
    if (cached && now() - cached.at < ttl) return Promise.resolve(cached.read);
    if (inflight) return inflight;
    inflight = load()
      .then((read) => {
        cached = { at: now(), read };
        return read;
      })
      .finally(() => {
        inflight = null;
      });
    return inflight;
  };
}

/** The firms that list no active account any more. A firm that could not be read is never one of them. Pure. */
export const closedFirms = (r: Pick<AccountsRead, "accounts"> & Partial<AccountsRead>): Array<"propr" | "breakout"> =>
  (r.listed ?? []).filter((f) => ![...r.accounts, ...(r.exitOnly ?? [])].some((a) => a.platform === f));

const r2 = (x: number) => Math.round(x * 100) / 100;

/** One account as the public list shows it: where it came from, its live balance and the dollar limits it is sized
 * against. Holds no key and no full firm account id. */
export function publicRow(a: DeskAccount, ledger: unknown) {
  const b = a.proprAccountId && a.lastRead
    ? { balance: a.lastRead.balance, equity: a.lastRead.equity, dayStartBalance: a.lastRead.dayStartBalance, at: a.lastRead.readAt, from: "Propr's API" }
    : (() => {
        const x = balanceOf(a, ledger);
        return { balance: x.balance, equity: x.equity, dayStartBalance: x.dayStartBalance, at: x.at, from: x.from };
      })();
  const R = a.rules;
  return {
    id: a.id,
    label: a.label,
    source: a.proprAccountId ? "propr-api" : "manual",
    platform: a.platform,
    plan: a.plan,
    stage: a.stage,
    status: a.status,
    size: a.size,
    balance: r2(b.balance),
    equity: r2(b.equity),
    dayStartBalance: r2(b.dayStartBalance),
    balanceAt: b.at,
    balanceFrom: b.from,
    targetEquity: R.targetPct == null ? null : r2(a.size * (1 + R.targetPct / 100)),
    floorEquity: R.maxDdPct >= NO_LIMIT ? null : r2(floorUsdOf({ ddPct: R.maxDdPct, trailing: R.ddType === "trailing" }, a.size, a.lastRead?.highWater ?? 0)),
    dailyLossEquity: R.dailyLossPct >= NO_LIMIT ? null : r2(b.dayStartBalance * (1 - R.dailyLossPct / 100)),
    leverage: R.leverage.mode,
    riskPctPerTrade: a.policy.riskPctPerTrade,
    riskUsdPerTrade: r2((b.balance * a.policy.riskPctPerTrade) / 100),
    maxOpenTrades: a.policy.maxOpenTrades,
    minRR: a.policy.minRR,
  };
}

/** A row without the owner's money: what the account is and the policy it is sized with. */
export function withoutFigures(r: ReturnType<typeof publicRow>) {
  const { balance: _b, equity: _e, dayStartBalance: _d, balanceAt: _a, balanceFrom: _f, targetEquity: _t, floorEquity: _fl, dailyLossEquity: _dl, riskUsdPerTrade: _r, ...rest } = r;
  return rest;
}

/** The whole public list: active accounts with balances (ledger first for manual ones), breached hand-listed ones
 * by name only. */
export async function publicAccounts(read: AccountsRead, kv: Kv | null) {
  const rows = await Promise.all(read.accounts.map(async (a) => publicRow(a, a.proprAccountId || !kv ? null : await kv.get(ledgerKey(a.id)).catch(() => null))));
  return {
    at: read.at,
    accounts: rows,
    breached: read.manual.filter((m) => m.status === "breached").map((m) => ({ id: m.id, label: m.label, platform: m.platform, size: m.size })),
    sources: "Propr: Propr's API (PROPR_API_KEY). Hand-listed: radar/desk-accounts.json accounts with status active. Size setups only against these accounts.",
    notes: read.notes,
    error: read.error,
  };
}
