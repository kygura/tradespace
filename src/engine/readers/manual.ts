// A hand-listed account's snapshot (radar/desk-accounts.json, Breakout has no API): its figures come from the desk
// ledger's copy in the store (desk:state:<id>, src/desk/ledger.ts mirrors every save there), else the account's
// lastRead seed, else its size (src/desk/balances.ts balanceOf).
import { balanceOf, ledgerKey } from "../../desk/balances.ts";
import type { LedgerState } from "../../desk/ledger.ts";
import { dayStart } from "../../desk/risk.ts";
import type { DeskAccount } from "../../desk/types.ts";
import { weekStartMs } from "../../guard/propr-guard.ts";
import type { Kv } from "../../journal/store.ts";
import { liveOutside, outsideKey } from "../outside.ts";
import type { AccountMode, AccountSnapshot } from "../types.ts";
import { firmOf, floorsOf, planOf } from "./profile.ts";

const fin = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);
const DAY = 86_400_000;

export async function readManualSnapshot(a: DeskAccount, o: { kv: Kv | null; mode: AccountMode; now: number; notes: string[] }): Promise<AccountSnapshot> {
  const { now } = o;
  const raw = o.kv ? await o.kv.get(ledgerKey(a.id)) : null;
  const b = balanceOf(a, raw);
  const L = b.source === "ledger" ? (raw as Partial<LedgerState>) : null;
  if (!L) o.notes.push(`${a.id}: no ledger in the store, figures from ${b.source === "seed" ? "the lastRead seed" : "the starting size"}; no positions or history`);
  const dayMs = dayStart(now, a.rules.resetOffsetMin);
  // The ledger rolls its day on load; the store's copy may predate the reset, so roll it here the same way.
  const dayStartBalance = L && fin(L.dayStartMs) && dayMs > L.dayStartMs ? b.balance : b.dayStartBalance;
  const closed = (L?.closed ?? []).map((c) => ({ coin: String(c.coin).toUpperCase(), pnl: c.pnl, at: Date.parse(c.closedAt) })).filter((c) => fin(c.pnl) && Number.isFinite(c.at));
  const realisedPnlToday = closed.filter((c) => c.at >= dayMs).reduce((s, c) => s + c.pnl, 0);
  const weekStartBalance = b.balance - closed.filter((c) => c.at >= weekStartMs(now)).reduce((s, c) => s + c.pnl, 0);
  // Tickets sent outside the desk process (the agent API, an approval) are in a record of their own (outside.ts); the ledger's
  // own copy of a ticket (the owner filled it there) wins.
  const outside = o.kv ? liveOutside(await o.kv.get(outsideKey(a.id)).catch(() => null), now) : [];
  const known = new Set([...(L?.pending ?? []), ...(L?.history ?? [])].map((t) => t.id).concat((L?.positions ?? []).map((p) => String(p.ticketId ?? ""))));
  const extra = outside.filter((t) => !known.has(t.id));
  const open = [...(L?.pending ?? []), ...extra].filter((t) => t.status === "sent" && t.intent.kind === "open");
  const risk = (t: (typeof open)[number]) => (fin(t.riskUsd) ? t.riskUsd : t.intent.kind === "open" && fin(t.qty) ? t.qty * Math.abs(t.intent.entry - t.intent.stop) : Infinity);
  const ids = new Set([...(L?.pending ?? []), ...extra, ...(L?.history ?? [])].filter((t) => t.intent.kind === "open" && (t.status === "sent" || t.status === "filled") && Date.parse(t.createdAt) >= dayMs).map((t) => t.id));
  const fl = floorsOf(a, dayStartBalance);
  return {
    id: a.id,
    label: a.label,
    source: "manual",
    firm: firmOf(a),
    plan: planOf(a),
    active: a.enabled && a.status === "active",
    mode: o.mode,
    balance: b.balance,
    equity: b.equity,
    startBalance: a.size,
    dayStartBalance,
    weekStartBalance,
    ...(fin(L?.highWater) ? { highWater: L!.highWater } : {}),
    ...fl,
    // The ledger keeps no mark per position: the entry stands in, so open risk is entry to stop.
    positions: (L?.positions ?? []).map((p) => ({ coin: p.coin.toUpperCase(), side: p.side, qty: p.qty, entry: p.entry, mark: p.entry, stop: p.stop })),
    working: [...new Set(open.map((t) => (t.intent.kind === "open" ? t.intent.coin.toUpperCase() : "")))].filter(Boolean),
    resting: open.flatMap((t) => (t.intent.kind === "open" ? [{ coin: t.intent.coin.toUpperCase(), side: t.intent.side, riskUsd: risk(t) }] : [])),
    pendingEntries: open.length,
    pendingRiskUsd: open.reduce((s, t) => s + risk(t), 0),
    pendingMarginUsd: open.reduce((s, t) => s + (fin(t.notionalUsd) ? t.notionalUsd / Math.max(1, t.leverage ?? 1) : 0), 0),
    entriesToday: ids.size,
    realisedPnlToday,
    losses: closed.filter((c) => c.pnl < 0 && now - c.at <= 2 * DAY).map((c) => ({ coin: c.coin, at: c.at })),
  };
}
