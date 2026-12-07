// The setups log: every entry the desk builds or refuses, one record per account, with what the owner needs to judge it
// and type it in by hand: entry, size, stop, take-profits, $ risk against the daily limit and the floor, the trigger,
// the conditions it passed, the invalidation and when it lapses. It is written in every mode, dry included: in dry mode
// (DESK_DRY=1) this log is the desk's only output, since nothing is recorded in the ledger, pushed or sent to a firm.
// The owner reads it on Today and per account (GET /api/setups), the routine reads it (GET /api/v1/setups), and he
// executes what he likes on the firm's own site. Nothing here places an order.
//
// Store key (Upstash): desk:setups, a list, newest first, capped at SETUPS_MAX.
import type { Kv } from "../journal/store.ts";
import type { BrokerResult } from "./broker.ts";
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

type Base = Pick<SetupEntry, "at" | "source" | "coin" | "side" | "orderType" | "entry" | "stop" | "targets" | "setup" | "trigger" | "reason" | "invalidation">;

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

/** Newest first. `account`: a desk account id, or a platform ("breakout", "propr"); refusals before any account are
 * kept under every filter, since they apply to all. `status`: one status, or "all" (default). */
export async function readSetups(kv: Kv, q: { account?: string; status?: string; limit?: number | string } = {}): Promise<{ items: SetupEntry[]; total: number }> {
  const all = (await kv.list(SETUPS_KEY, SETUPS_MAX)).filter(isEntry);
  const n = Math.max(1, Math.min(SETUPS_MAX, Number(q.limit) || 100));
  const acct = q.account?.trim().toLowerCase();
  const status = q.status?.trim().toLowerCase();
  const items = all.filter((x) => (!acct || x.accountId == null || x.accountId === acct || x.platform === acct) && (!status || status === "all" || x.status === status));
  return { items: items.slice(0, n), total: items.length };
}
