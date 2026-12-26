// Which setups in the log are still alive, worked out at read time (GET /api/setups?state=): the page showed every entry
// that was not refused as live, days after its price or its time had passed.
//
//   live     built (ready or dry), its time not up (lapsedEntry, as on the chart), the stop not touched and the first
//            target not reached since it was built, not replaced, and on an account that is still active.
//   ended    built, and one of those no longer holds. `ended` says which, in one word; the page prints it.
//   refused  never built: refused, skipped or failed.
//
// The same setup sized for several accounts is one row with its sizes. Nothing is stored: it reads the log, the inbox and
// 1h candles (src/desk/grade.ts), and it places nothing.
import type { Kv } from "../journal/store.ts";
import type { Bar } from "../types.ts";
import { pool, type Fetch } from "../http.ts";
import { hlHourly, type Candles } from "../verdicts/read.ts";
import type { AccountsRead } from "./accounts.ts";
import { lapsedEntry } from "./chart-levels.ts";
import { ENTRY_WINDOW_H, gradeSetup, subjectOfEntry, type GradeCache } from "./grade.ts";
import { readInbox, type ManualSetup } from "./inbox.ts";
import { readSetupsSince, SETUPS_MAX, type SetupEntry } from "./setups.ts";

const H = 3_600_000;
/** A log entry older than this is not looked at for Live: tickets lapse within days. */
const LIVE_BACK_MS = 14 * 24 * H;
const BACK_MS = 60 * 24 * H;

export const SETUP_STATES = ["live", "ended", "refused"] as const;
export type SetupState = (typeof SETUP_STATES)[number];
export type EndedWhy = "stopped" | "target" | "replaced" | "account_closed" | "lapsed";

/** One account's size for a setup. */
export type SetupSize = Pick<SetupEntry, "accountId" | "accountLabel" | "platform" | "status" | "qty" | "notionalUsd" | "leverage" | "riskUsd" | "riskPct" | "room" | "riskOfDailyPct" | "riskOfFloorPct" | "refusal">;
/** A setup with its state and one size per account; the other fields are the newest record's. */
export type SetupRow = SetupEntry & {
  state: SetupState;
  ended?: EndedWhy;
  sizes: SetupSize[];
  /** Its candles couldn't be read, so whether the price passed it is not known. */
  unchecked?: true;
};

const built = (e: SetupEntry) => e.status === "ready" || e.status === "dry";
/** The same setup, however often and on however many accounts it was logged. */
export const idea = (e: Pick<SetupEntry, "coin" | "side" | "entry" | "stop" | "targets">) => `${e.coin}|${e.side}|${e.entry}|${e.stop}|${e.targets.join(",")}`;
const inboxId = (e: SetupEntry) => (e.setup?.startsWith("inbox_") ? e.setup.slice(6) : null);

/** Whether a record's account is gone: the firm's list was read and does not have it, or he marked it breached. Pure. */
export function accountClosed(e: Pick<SetupEntry, "accountId" | "platform">, r: Pick<AccountsRead, "accounts"> & Partial<AccountsRead>): boolean {
  if (!e.accountId) return false;
  if (r.manual?.some((m) => m.id === e.accountId && m.status !== "active")) return true;
  if ([...r.accounts, ...(r.exitOnly ?? [])].some((a) => a.id === e.accountId)) return false;
  return !!r.listed?.some((f) => f === e.platform);
}

/** What the price did to a setup since it was built, on its 1h bars, the running one included. Pure. */
export function priceEnded(e: SetupEntry, bars: readonly Bar[], now: number, inbox?: ReadonlyMap<string, ManualSetup>): "stopped" | "target" | null {
  const s = subjectOfEntry(e, inbox);
  // An hour ahead, so the bar still running counts.
  const g = gradeSetup(s, bars, now + H);
  if (g.exit?.kind === "stop") return "stopped";
  if (g.exit?.kind === "target") return "target";
  const past = (x: number) => (e.side === "long" ? x <= e.stop : x >= e.stop);
  // Never filled, yet the price went through the stop: a gap, or the hour it was built in.
  const until = s.expiresAtMs ?? s.atMs + ENTRY_WINDOW_H * H;
  const since = bars.filter((b) => b.t >= s.atMs && b.t < until);
  const last = bars[bars.length - 1];
  return since.some((b) => past(e.side === "long" ? b.l : b.h)) || (now < until && last && last.t + H > s.atMs && past(last.c)) ? "stopped" : null;
}

/** Records a newer one took the place of: the same inbox setup logged again at other prices on the same account, or an
 * inbox setup he cancelled or a newer version replaced. `log` is newest first. Pure. */
export function replacedIds(log: readonly SetupEntry[], inbox: ReadonlyMap<string, ManualSetup>): Set<string> {
  const out = new Set<string>();
  const newest = new Map<string, string>();
  for (const e of log) {
    const from = inboxId(e);
    if (!from || !built(e)) continue;
    const s = inbox.get(from);
    if (s && (s.replacedBy || s.state === "cancelled")) out.add(e.id);
    const key = `${from}|${e.accountId ?? ""}`;
    const had = newest.get(key);
    if (had == null) newest.set(key, idea(e));
    else if (had !== idea(e)) out.add(e.id);
  }
  return out;
}

const sizeOf = (e: SetupEntry): SetupSize => ({
  accountId: e.accountId, accountLabel: e.accountLabel, platform: e.platform, status: e.status, qty: e.qty, notionalUsd: e.notionalUsd, leverage: e.leverage,
  riskUsd: e.riskUsd, riskPct: e.riskPct, room: e.room, riskOfDailyPct: e.riskOfDailyPct, riskOfFloorPct: e.riskOfFloorPct, refusal: e.refusal,
});

type Judged = { e: SetupEntry; ended?: EndedWhy; unchecked?: true };

/** One row per setup, newest first, each account once with its newest size. A live setup is one row however often it was
 * logged; an ended or refused one is a row for each time it was built. Pure. */
export function groupSetups(items: readonly Judged[], state: SetupState): SetupRow[] {
  const rows = new Map<string, SetupRow>();
  for (const { e, ended, unchecked } of items) {
    const key = state === "live" ? idea(e) : `${e.at}|${idea(e)}`;
    const row = rows.get(key);
    if (!row) {
      rows.set(key, { ...e, state, ...(ended ? { ended } : {}), ...(unchecked ? { unchecked } : {}), sizes: [sizeOf(e)] });
      continue;
    }
    if (!row.sizes.some((s) => s.accountId === e.accountId)) row.sizes.push(sizeOf(e));
    // Accounts that ended differently: what the price did says more than one of them being closed.
    if (row.ended === "account_closed" && ended) row.ended = ended;
  }
  return [...rows.values()];
}

export interface SetupsByState {
  items: SetupRow[];
  /** How many are live now, whichever state was asked for. */
  live: number;
  more: boolean;
}

/** The setups in one state, newest first. `account`: a desk account id or a platform, as readSetups takes it. */
export async function setupsByState(
  kv: Kv,
  q: { state: SetupState; account?: string; coin?: string; limit?: number | string },
  o: { accounts: Pick<AccountsRead, "accounts"> & Partial<AccountsRead>; now?: number; fetch?: Fetch; candles?: Candles; cache?: GradeCache | null },
): Promise<SetupsByState> {
  const now = o.now ?? Date.now();
  const limit = Math.max(1, Math.min(100, Number(q.limit) || 30));
  const acct = q.account?.trim().toLowerCase();
  const coin = q.coin?.trim().toUpperCase();
  const mine = (e: SetupEntry) => (!coin || e.coin.toUpperCase() === coin) && (!acct || e.accountId == null || e.accountId === acct || e.platform === acct);
  const [log, inboxDoc] = await Promise.all([
    readSetupsSince(kv, now - (q.state === "live" ? LIVE_BACK_MS : BACK_MS), { first: 100, cap: SETUPS_MAX }),
    readInbox(kv),
  ]);
  const inbox = new Map(inboxDoc.items.map((s) => [s.id, s]));
  const replaced = replacedIds(log, inbox);

  const running = log.filter((e) => built(e) && mine(e) && !lapsedEntry(e, now) && !replaced.has(e.id) && !accountClosed(e, o.accounts));
  // Only the ended rows a page shows need their word from the candles.
  const over = q.state === "ended" ? log.filter((e) => built(e) && mine(e) && !running.includes(e)) : [];
  const shown = new Set(groupSetups(over.map((e) => ({ e })), "ended").slice(0, limit).map((r) => `${r.at}|${idea(r)}`));
  const page = over.filter((e) => shown.has(`${e.at}|${idea(e)}`));

  const word = new Map<string, "stopped" | "target" | null>();
  const todo: SetupEntry[] = [];
  for (const e of [...running, ...page]) {
    const g = o.cache?.get(e.id);
    if (g) word.set(e.id, g.exit?.kind === "stop" ? "stopped" : g.exit?.kind === "target" ? "target" : null);
    else todo.push(e);
  }
  const candles = o.candles ?? hlHourly(o.fetch);
  const failed = new Set<string>();
  await pool([...new Set(todo.map((e) => e.coin))], 4, async (c) => {
    const of = todo.filter((e) => e.coin === c);
    try {
      const bars = [...(await candles(c, Math.min(...of.map((e) => Date.parse(e.at))) - 2 * H, now))].sort((a, b) => a.t - b.t);
      for (const e of of) word.set(e.id, priceEnded(e, bars, now, inbox));
      if (!bars.length) failed.add(c);
    } catch {
      failed.add(c);
    }
  });

  const live: Judged[] = [];
  const ended: Judged[] = [];
  for (const e of running) {
    const w = word.get(e.id);
    if (w) ended.push({ e, ended: w });
    else live.push({ e, ...(failed.has(e.coin) ? { unchecked: true as const } : {}) });
  }
  const liveRows = groupSetups(live, "live");
  if (q.state === "live") return { items: liveRows.slice(0, limit), live: liveRows.length, more: liveRows.length > limit };
  if (q.state === "refused") {
    const no = groupSetups(log.filter((e) => !built(e) && mine(e)).map((e) => ({ e })), "refused");
    return { items: no.slice(0, limit), live: liveRows.length, more: no.length > limit };
  }
  for (const e of page) ended.push({ e, ended: word.get(e.id) ?? (replaced.has(e.id) ? "replaced" : accountClosed(e, o.accounts) ? "account_closed" : "lapsed") });
  // The same setup still running on another account is its live row, not a second one here.
  const alive = new Set(live.map(({ e }) => idea(e)));
  const rows = groupSetups(ended.filter(({ e }) => !alive.has(idea(e))), "ended").sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  return { items: rows.slice(0, limit), live: liveRows.length, more: rows.length > limit || over.length > page.length };
}

/** Which log entries the chart may draw for a coin: the live ones, as the Live filter has them. */
export async function liveOnly(kv: Kv, coin: string, o: Parameters<typeof setupsByState>[2]): Promise<(e: SetupEntry) => boolean> {
  const { items } = await setupsByState(kv, { state: "live", coin, limit: 100 }, o);
  const ids = new Set(items.map(idea));
  return (e) => ids.has(idea(e));
}
