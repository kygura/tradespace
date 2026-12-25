// An account's state for a decision: read fresh, or, when the read fails, the last good one.
//
// Every successful read leaves its snapshot (and the desk account it was read for) at kv `engine:last:<accountId>`.
// When the fresh read of an account fails (Propr's API is down, say), the decision is made on that last good snapshot
// and the age is carried with it, so the result and the log show how stale it was ("send anyway" is the owner's choice
// for an account on auto). That holds for STALE_MAX_MS and inside one trading day: an older snapshot, or one from before
// the firm's daily reset, says nothing about today's room or what is open now. With no last good snapshot at all there is nothing to size against: no send, and the reason
// is recorded.
import { activeAlgos, withAlgos } from "../algo/store.ts";
import type { DeskAccount } from "../desk/types.ts";
import { RESET_OFFSET } from "../journal/firms.ts";
import type { Kv } from "../journal/store.ts";
import { modeOf, readModes } from "./modes.ts";
import { readAccounts, type StateDeps } from "./readers/accounts.ts";
import type { AccountSnapshot, RiskProfile } from "./types.ts";

export const lastKey = (accountId: string) => `engine:last:${accountId}`;

export interface LastRead {
  at: number;
  snapshot: AccountSnapshot;
  account: DeskAccount;
}

/** A last good snapshot older than this decides nothing. */
export const STALE_MAX_MS = 30 * 60_000;

/** Why a last good snapshot is too old to decide on; null when it still stands. */
export function tooStale(last: Pick<LastRead, "at" | "account">, now: number): string | null {
  const age = now - last.at;
  if (age > STALE_MAX_MS) return `the last good snapshot is ${Math.round(age / 60_000)}m old, over the ${STALE_MAX_MS / 60_000}m limit`;
  const off = last.account.platform === "breakout" ? RESET_OFFSET.breakout : RESET_OFFSET.propr;
  const day = (t: number) => Math.floor((t - off) / 86_400_000);
  return day(last.at) !== day(now) ? "the last good snapshot is from before the firm's daily reset" : null;
}

export async function saveLast(kv: Kv, id: string, v: LastRead): Promise<void> {
  await kv.set(lastKey(id), v);
}

export async function loadLast(kv: Kv | null, id: string): Promise<LastRead | null> {
  if (!kv) return null;
  try {
    const v = (await kv.get(lastKey(id))) as Partial<LastRead> | null;
    return v && typeof v.at === "number" && v.snapshot && typeof v.snapshot === "object" && v.account && typeof v.account === "object" ? (v as LastRead) : null;
  } catch {
    return null;
  }
}

export type Resolved =
  | { ok: true; id: string; snapshot: AccountSnapshot; profile: RiskProfile; account: DeskAccount; /** null: read fresh. */ staleSnapshotAgeMs: number | null }
  /** `inactive`: the account is listed but not tradable (disabled, breached, dropped): it is never decided on an old snapshot. */
  | { ok: false; id: string; reason: string; inactive?: boolean };

/** Fresh or last good for each id (every account the desk reads when `ids` is left out). Never throws.
 * What the running algos have still to send counts as pending on their accounts, but for the algo `except`.
 * `skipped` is every listed account that is not tradable, with why (so a caller that named one can say so). */
export async function resolveAccounts(deps: StateDeps, now: number, ids?: string[], except?: string): Promise<{ resolved: Resolved[]; notes: string[]; skipped: Array<{ accountId: string; reason: string }> }> {
  const only = ids?.length === 1 ? ids[0] : undefined;
  const state = await readAccounts(deps, now, only ? { only } : {});
  const modes = await readModes(deps.kv);
  const algos = deps.kv ? await activeAlgos(deps.kv) : [];
  // The stored modes name accounts only when the account list itself could not be read: then the last good snapshots
  // are all there is. Otherwise an id that is no longer on the desk is not resurrected from its mode.
  const listFailed = state.errors.some((e) => e.accountId === "*");
  const wanted = ids ?? [...new Set([...state.snapshots.map((s) => s.id), ...state.errors.filter((e) => e.accountId !== "*").map((e) => e.accountId), ...(listFailed ? Object.keys(modes) : [])])];
  const resolved: Resolved[] = [];
  for (const id of wanted) {
    const snap = state.snapshots.find((s) => s.id === id);
    const acct = state.accounts[id];
    if (snap && acct) {
      // Saved as read: the algos running are counted again whenever it is used.
      if (deps.kv) await saveLast(deps.kv, id, { at: now, snapshot: snap, account: acct }).catch(() => {});
      resolved.push({ ok: true, id, snapshot: withAlgos(snap, algos, except), profile: state.profiles[id] ?? state.profileFor(acct), account: acct, staleSnapshotAgeMs: null });
      continue;
    }
    const inactive = state.skipped.find((e) => e.accountId === id);
    if (inactive) {
      resolved.push({ ok: false, id, reason: `not tradable (${inactive.reason}): nothing sent`, inactive: true });
      continue;
    }
    const why = state.errors.find((e) => e.accountId === id)?.reason ?? state.errors.find((e) => e.accountId === "*")?.reason ?? "not read";
    const last = await loadLast(deps.kv, id);
    if (!last) {
      resolved.push({ ok: false, id, reason: `fresh read failed (${why}) and no last good snapshot is stored: nothing sent` });
      continue;
    }
    const old = tooStale(last, now);
    if (old) {
      resolved.push({ ok: false, id, reason: `fresh read failed (${why}) and ${old}: nothing sent` });
      continue;
    }
    // The figures are old; the mode, the switches and the limits are not.
    const snapshot = withAlgos({ ...last.snapshot, mode: modeOf(modes, id) }, algos, except);
    resolved.push({ ok: true, id, snapshot, profile: state.profileFor(last.account), account: last.account, staleSnapshotAgeMs: Math.max(0, now - last.at) });
  }
  return { resolved, notes: state.notes, skipped: state.skipped };
}
