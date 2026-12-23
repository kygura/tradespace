// The setups log: every entry the desk builds or refuses, one record per account, with what the owner needs to judge it
// and type it in by hand: entry, size, stop, take-profits, $ risk against the daily limit and the floor, the trigger,
// the conditions it passed, the invalidation and when it lapses. It is written in every mode, dry included: in dry mode
// (TRADING_ENABLED not true) this log is the desk's only output, since nothing is recorded in the ledger, pushed or sent to a firm.
// The owner reads it on Today and per account (GET /api/setups), the routine reads it (GET /api/v1/setups), and he
// executes what he likes on the firm's own site. Nothing here places an order.
//
// Store key (Upstash): desk:setups, a list, newest first, capped at SETUPS_MAX.
import type { Kv } from "../journal/store.ts";
import type { BrokerResult } from "./broker.ts";
import type { Timeframe } from "../timeframe.ts";
import type { DeskAccount, Room, Side, Ticket } from "./types.ts";

export const SETUPS_KEY = "desk:setups";
export const SETUPS_MAX = 500;

/** Who proposed it: the Claude routine's take, the radar's rules-only idea, or the API decider. */
export type SetupSource = "routine" | "rules" | "agent" | "manual";
/** ready: built and handed out (a manual ticket, a Propr order or proposal); dry: built in dry mode, nothing sent;
 * refused: the guards or the sizing said no; skipped: an unconfirmed ticket for the same trade is still out;
 * failed: the broker could not send it. */
export type SetupStatus = "ready" | "dry" | "refused" | "skipped" | "failed";

export interface SetupEntry {
  id: string;
  at: string;
  source: SetupSource;
  status: SetupStatus;
  /** null when refused before any account was looked at (no price, a guard). */
  accountId: string | null;
  accountLabel: string | null;
  platform: string | null;
  coin: string;
  side: Side;
  orderType: "limit" | "market";
  /** The chart it was read on, when it named one. */
  timeframe?: Timeframe;
  entry: number;
  stop: number;
  targets: number[];
  /** Sized fields: absent when refused before sizing. */
  qty?: number;
  notionalUsd?: number;
  leverage?: number;
  riskUsd?: number;
  riskPct?: number;
  rr?: number;
  /** Room before this trade, after open stops and unconfirmed tickets. */
  room?: { dailyUsd: number; floorUsd: number; toTargetUsd: number | null; binding: Room["binding"] };
  /** Risk as % of the room left to the daily limit and to the floor. */
  riskOfDailyPct?: number;
  riskOfFloorPct?: number;
  setup: string | null;
  /** What kind of setup it is, for grading by kind: "conjecture", the owner's first tag, a radar setup's name, the signal
   * kind a routine take answers. Absent on records from before it was kept: grade.ts works it out. */
  type?: string;
  /** How long the idea was given, in hours: what it is graded over (else its chart says). */
  horizonH?: number;
  /** What woke it: the signal or idea it answers. */
  trigger: string;
  /** Why the proposer wants it. */
  reason: string;
  /** Where the idea is wrong. */
  invalidation: string;
  /** Rule checks it passed and warnings, one line each. */
  checks: string[];
  warnings: string[];
  /** Why it was refused, skipped or failed. */
  refusal?: string;
  ticketId?: string;
  expiresAt?: string;
}

const pctOf = (x: number | undefined, of: number) => (x != null && of > 0 ? Math.round((x / of) * 1000) / 10 : undefined);

export function sourceOf(setup: string | undefined, reason: string): SetupSource {
  if (setup?.startsWith("inbox_")) return "manual";
  if (setup?.startsWith("routine_") || reason.startsWith("routine take")) return "routine";
  if (reason.startsWith("rules-only")) return "rules";
  return "agent";
}

export function statusOf(r: BrokerResult["status"]): SetupStatus {
  if (r === "dry_run") return "dry";
  if (r === "sent" || r === "placed" || r === "proposed") return "ready";
  if (r === "duplicate") return "skipped";
  return r === "refused" ? "refused" : "failed";
}

type Base = Pick<SetupEntry, "at" | "source" | "coin" | "side" | "orderType" | "entry" | "stop" | "targets" | "setup" | "trigger" | "reason" | "invalidation" | "timeframe" | "type" | "horizonH">;

/** One record. Pure. */
export function setupEntry(base: Base, o: { account?: DeskAccount; status: SetupStatus; ticket?: Ticket; room?: Room; refusal?: string; checks?: string[]; warnings?: string[] }): SetupEntry {
  const a = o.account, t = o.ticket, rm = o.room;
  const id = t?.id ? `${a?.id ?? "desk"}:${t.id}` : `${base.at}:${a?.id ?? "desk"}:${base.coin}:${base.side}`;
  return {
    id,
    ...base,
    status: o.status,
    accountId: a?.id ?? null,
    accountLabel: a?.label ?? null,
    platform: a?.platform ?? null,
    ...(t ? { qty: t.qty, notionalUsd: t.notionalUsd, leverage: t.leverage, riskUsd: t.riskUsd, riskPct: t.riskPct, rr: t.rr, ticketId: t.id, expiresAt: t.expiresAt } : {}),
    ...(rm ? { room: { dailyUsd: rm.dailyUsd, floorUsd: rm.floorUsd, toTargetUsd: rm.toTargetUsd, binding: rm.binding }, riskOfDailyPct: pctOf(t?.riskUsd, rm.dailyUsd), riskOfFloorPct: pctOf(t?.riskUsd, rm.floorUsd) } : {}),
    checks: o.checks ?? t?.checks ?? [],
    warnings: o.warnings ?? t?.warnings ?? [],
    ...(o.refusal ? { refusal: o.refusal } : {}),
  };
}

/** Appends, oldest of the batch first so the list stays newest first. */
export async function appendSetups(kv: Kv, items: SetupEntry[]): Promise<void> {
  for (const x of items) await kv.push(SETUPS_KEY, x, SETUPS_MAX);
}

const isEntry = (x: unknown): x is SetupEntry => !!x && typeof x === "object" && typeof (x as SetupEntry).id === "string" && typeof (x as SetupEntry).coin === "string";

/** Entries read per step. A step re-reads from the newest end (Kv.list has no offset), so the second step goes straight
 * to the cap: the usual read is one page, the worst case one page more than the whole list. */
export const SETUPS_PAGE = 100;

/** The newest entries until `enough` says so or the list (or `cap`) ends: `first`, then `cap`. `full`: the list was read
 * to its end or the cap. */
async function readNewest(kv: Kv, first: number, cap: number, enough: (xs: SetupEntry[]) => boolean): Promise<{ entries: SetupEntry[]; full: boolean }> {
  let n = Math.min(cap, Math.max(1, first));
  for (;;) {
    const raw = await kv.list(SETUPS_KEY, n);
    const entries = raw.filter(isEntry);
    const full = raw.length < n || n >= cap;
    if (full || enough(entries)) return { entries, full };
    n = cap;
  }
}

/** Newest first. `account`: a desk account id, or a platform ("breakout", "propr"); refusals before any account are
 * kept under every filter, since they apply to all. `status`: one status, a comma list ("ready,dry"), or "all"
 * (default). Reads only as far back as it needs for `limit` matches (default 100): `total` counts the matches in what
 * was read, and `more` is true when older entries were left unread, so `total` is then a floor. */
export async function readSetups(kv: Kv, q: { account?: string; status?: string; limit?: number | string } = {}): Promise<{ items: SetupEntry[]; total: number; more: boolean }> {
  const n = Math.max(1, Math.min(SETUPS_MAX, Number(q.limit) || 100));
  const acct = q.account?.trim().toLowerCase();
  const wanted = (q.status ?? "").split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);
  const anyStatus = !wanted.length || wanted.includes("all");
  const match = (x: SetupEntry) => (!acct || x.accountId == null || x.accountId === acct || x.platform === acct) && (anyStatus || wanted.includes(x.status));
  const { entries, full } = await readNewest(kv, Math.max(SETUPS_PAGE, n), SETUPS_MAX, (xs) => xs.filter(match).length >= n);
  const items = entries.filter(match);
  return { items: items.slice(0, n), total: items.length, more: !full };
}

/** The newest entries back to `sinceMs` (by `at`), at most `cap`: the chart's levels (src/desk/chart-levels.ts) want
 * only the live ones, which lapse within a day or two. Reads `first` entries, and up to `cap` only when the oldest of
 * those is still newer than `sinceMs`. */
export async function readSetupsSince(kv: Kv, sinceMs: number, o: { first?: number; cap?: number } = {}): Promise<SetupEntry[]> {
  const cap = Math.min(SETUPS_MAX, o.cap ?? 100);
  const older = (xs: SetupEntry[]) => {
    const t = Date.parse(xs[xs.length - 1]?.at ?? "");
    return !Number.isFinite(t) || t < sinceMs;
  };
  return (await readNewest(kv, o.first ?? 50, cap, older)).entries;
}
