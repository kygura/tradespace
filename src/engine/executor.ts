// The executor: one accepted decision, for one account, carried out the way the account's mode says. Nothing here sizes
// or checks: the decision's legs, stop and targets go out exactly as the engine chose them (src/engine/orders.ts).
//
// What it does is keyed off the mode read from the store at this moment (src/engine/modes.ts), never the decision's own
// `action` (which was true when the account was read). The switches are read from the env at this moment too.
//   PROPR_KILL on                 refused, whatever the mode.
//   TRADING_ENABLED not true      behaves as dry: the result says what it would have sent, nothing leaves.
//   dry                           recorded in the log (kv engine:log), nothing leaves.
//   approve                       queued for the owner as an "engine" proposal (src/exec/approvals.ts) and an
//                                 order_proposed signal item; approving it evaluates the intent again (approve.ts).
//   auto, Propr account           the orders go through the order gateway (src/orders/send.ts submitOrders), one request
//                                 per leg, under that account's lock, leverage set first when the decision asks for it.
//   auto, hand-listed account     a ticket with the engine's numbers goes to the manual broker (a phone alert).
//
// It cancels and closes in exactly one case, and only what this call itself placed: a leg whose entry Propr accepted but
// whose stop it refused. That one entry is undone (a resting limit: the order id just placed is cancelled; any quantity
// that filled, including a cancel that lost the race and a market entry: exactly that quantity is closed with a
// reduce-only order on that account) and a high order_failed signal item says so (detail kind engine_stop_refused). It
// never touches another order or position, never closes more than the entry filled, never retries the undo, and sends
// no further leg. When the undo itself fails or the fill cannot be read, the result and the alert say so loudly.
import { createHash } from "node:crypto";
import { accountLock, LockBusy, type LockOpts } from "../exec/lock.ts";
import { PROPOSAL_MAX_MS, ProposalStore } from "../exec/approvals.ts";
import type { ProprClient } from "../exec/propr.ts";
import { scrub } from "../exec/propr.ts";
import { OPEN_ORDER_STATUSES } from "../exec/propr.ts";
import { submitOrders, submitReduce } from "../orders/send.ts";
import { switchesFromEnv } from "../orders/state.ts";
import type { Kv } from "../journal/store.ts";
import type { DeskAccount, Ticket } from "../desk/types.ts";
import { deskItem, appendItems, type QueuedSignal } from "../watch/queue.ts";
import { modeOf, readModes } from "./modes.ts";
import { ENGINE_ID_BUCKET_MS, engineRequests, undoCloseRequest, type EngineRequest } from "./orders.ts";
import type { AccountMode, AcceptedDecision, Intent } from "./types.ts";
import { idBucket } from "../exec/ulid.ts";

type Env = Record<string, string | undefined>;

/** What the executor may call on Propr. `cancelOrder` is used only for an order id this call just placed (undoing an
 * entry whose stop was refused); a close goes out as a reduce-only order through createOrders. */
export type OrderPort = Pick<ProprClient, "createOrders" | "orders" | "marginConfig" | "setLeverage" | "cancelOrder">;

/** How an entry whose stop was refused was undone (see the header). */
export interface Undo {
  /** True when nothing of this entry is left working or open without a stop. */
  ok: boolean;
  /** Limit entries: whether Propr took the cancel (false: it was already filled, cancelled or expired; null: not tried or errored). */
  cancelled: boolean | null;
  /** What this entry filled, read back from Propr; null when it could not be read. */
  filledQty: number | null;
  /** The reduce-only close sent for exactly the filled quantity (0: none was needed or it failed). */
  closedQty: number;
  closeOrderId?: string;
  /** One line per step, with the order ids. */
  steps: string[];
}
/** The manual broker's send, for a hand-listed account (src/desk/broker-manual.ts behind the desk's ledger and sinks). */
export type ManualSend = (t: Ticket, a: DeskAccount) => Promise<{ status: string; detail: string }>;

export type ExecStatus = "dry_run" | "proposed" | "placed" | "failed" | "refused" | "ticketed";

export interface ExecResult {
  status: ExecStatus;
  accountId: string;
  coin: string;
  side: "long" | "short";
  /** The mode the account was in when this ran (auto when the owner approved it). */
  mode: AccountMode;
  approved: boolean;
  reasons: string[];
  at: string;
  riskUsd: number;
  /** null: the account was read fresh. A number: the decision was made on the last good snapshot this many ms old. */
  staleSnapshotAgeMs: number | null;
  proposalId?: string;
  orderIds?: string[];
  ticketId?: string;
  /** Set when an entry went in and its stop was refused (`undo` says what was done about it). */
  stopRefused?: boolean;
  undo?: Undo;
  /** Per order: what Propr answered. */
  rows?: Array<{ type: string; orderId?: string; status?: string }>;
}

export interface ExecCtx {
  env: Env;
  kv: Kv;
  now?: () => number;
  /** The intent the decision came from (order type, venue decimals). */
  intent: Intent;
  account: DeskAccount;
  client: OrderPort | null;
  manual?: ManualSend;
  staleSnapshotAgeMs?: number | null;
  /** The owner approved this one: it is placed as auto is, whatever the stored mode. The switches still apply. */
  approved?: boolean;
  /** Caps the stored mode for this call: auto becomes approve; it never raises one. Not applied to an owner's approval. */
  maxMode?: AccountMode;
  /** Tests: the lock's wait and sleep. */
  lock?: Partial<LockOpts>;
}

export const ENGINE_LOG_KEY = "engine:log";
export const ENGINE_LOG_KEPT = 200;

/** `mode` held to `max`: dry < approve < auto. Never raises a mode. */
export const capMode = (mode: AccountMode, max: AccountMode | undefined): AccountMode => (max && RANK[max] < RANK[mode] ? max : mode);
const RANK: Record<AccountMode, number> = { dry: 0, approve: 1, auto: 2 };

const iso = (ms: number) => new Date(ms).toISOString();
const msg = (e: unknown) => scrub(e instanceof Error ? e.message : String(e));
const BAD = ["rejected", "cancelled", "expired"];
const usd = (x: number) => `$${Math.round(x).toLocaleString("en-US")}`;

/** Newest first, ENGINE_LOG_KEPT kept; a failed write is swallowed (the result is what the caller acts on). */
export async function appendLog(kv: Kv, r: ExecResult): Promise<void> {
  for (let i = 0; i < 5; i++) {
    try {
      const { value, version } = await kv.getVersioned(ENGINE_LOG_KEY);
      const cur = Array.isArray(value) ? value : [];
      if (await kv.setIfVersion(ENGINE_LOG_KEY, version, [r, ...cur].slice(0, ENGINE_LOG_KEPT))) return;
    } catch {
      return;
    }
  }
}

export async function readLog(kv: Kv): Promise<ExecResult[]> {
  const { value } = await kv.getVersioned(ENGINE_LOG_KEY);
  return Array.isArray(value) ? (value as ExecResult[]) : [];
}

const sentence = (d: AcceptedDecision) =>
  `${d.side} ${d.coin}: ${d.legs.length} leg${d.legs.length === 1 ? "" : "s"} ${d.legs.map((l) => `${l.qty} at ${l.price}`).join(", ")}, stop ${d.stop}${d.targets.length ? `, targets ${d.targets.join(", ")}` : ""}, risk ${usd(d.riskUsd)} (${d.riskPct}%), ${d.setLeverage}x`;

/** A short, typeable id the same trade gets again inside one bucket (the manual broker's ledger dedupes on it). */
export function ticketId(d: AcceptedDecision, now: number): string {
  const h = createHash("sha256").update([d.accountId, d.coin, d.side, d.stop, d.targets.join("/"), d.legs.map((l) => `${l.price}x${l.qty}`).join(","), idBucket(now, ENGINE_ID_BUCKET_MS)].join("|")).digest("hex");
  return `E${h.slice(0, 5).toUpperCase()}`;
}

/** The engine's decision as a manual ticket: its quantities, not a re-size. */
export function ticketOf(d: AcceptedDecision, intent: Intent, now: number): Ticket {
  const ladder = d.legs.length > 1 ? d.legs.map((l) => ({ price: l.price, qtyFrac: l.qty / d.qty })) : undefined;
  return {
    id: ticketId(d, now),
    accountId: d.accountId,
    intent: { kind: "open", coin: d.coin, side: d.side, orderType: intent.orderType ?? "limit", entry: d.avgEntry, stop: d.stop, targets: d.targets, reason: intent.reason.slice(0, 480), ...(intent.setup ? { setup: intent.setup } : {}), ...(ladder ? { ladder } : {}) },
    qty: d.qty,
    notionalUsd: d.notionalUsd,
    leverage: d.setLeverage,
    riskUsd: d.riskUsd,
    riskPct: d.riskPct,
    rr: d.rr,
    checks: d.checks.filter((c) => c.ok).map((c) => `${c.name}: ${c.detail}`),
    warnings: intent.quality?.rung != null ? [...d.warnings, `rung R${intent.quality.rung}`] : d.warnings,
    createdAt: iso(now),
    expiresAt: iso(now + (intent.expiryMin != null && intent.expiryMin > 0 ? intent.expiryMin : 60) * 60_000),
    status: "sent",
    ...(intent.quality?.confidence != null ? { confidence: intent.quality.confidence } : {}),
    ...(intent.quality?.rung != null ? { rung: intent.quality.rung } : {}),
    ...(intent.quality?.level != null ? { level: intent.quality.level } : {}),
  };
}

async function note(kv: Kv, items: QueuedSignal[], now: number): Promise<void> {
  try {
    await appendItems(kv, items, iso(Math.max(now, Date.now())));
  } catch {
    // Best effort: the result and the log carry it either way.
  }
}

type Finish = (r: Omit<ExecResult, "accountId" | "coin" | "side" | "approved" | "at" | "riskUsd" | "staleSnapshotAgeMs">) => Promise<ExecResult>;

export async function executeDecision(d: AcceptedDecision, ctx: ExecCtx): Promise<ExecResult> {
  const now = (ctx.now ?? Date.now)();
  const approved = ctx.approved === true;
  const base = { accountId: d.accountId, coin: d.coin, side: d.side, approved, at: iso(now), riskUsd: d.riskUsd, staleSnapshotAgeMs: ctx.staleSnapshotAgeMs ?? null };
  const finish: Finish = async (r) => {
    const out: ExecResult = { ...base, ...r };
    await appendLog(ctx.kv, out);
    return out;
  };
  const modes = await readModes(ctx.kv);
  const mode: AccountMode = approved ? "auto" : capMode(modeOf(modes, d.accountId), ctx.maxMode);
  const sw = switchesFromEnv(ctx.env);
  if (sw.killed) return finish({ status: "refused", mode, reasons: ["kill switch on (PROPR_KILL, or the desk is paused): nothing sent"] });
  if (mode === "dry" || !sw.tradingEnabled) {
    const why = mode === "dry" ? "dry mode: nothing sent" : "TRADING_ENABLED is not true: behaves as dry, nothing sent";
    return finish({ status: "dry_run", mode, reasons: [why, `would send ${sentence(d)}`] });
  }

  if (mode === "approve") {
    const sized = { legs: d.legs, stop: d.stop, targets: d.targets, qty: d.qty, avgEntry: d.avgEntry, notionalUsd: d.notionalUsd, riskUsd: d.riskUsd, riskPct: d.riskPct, rr: d.rr, leverage: d.leverage, setLeverage: d.setLeverage, warnings: d.warnings };
    let q: Awaited<ReturnType<ProposalStore["add"]>>;
    try {
      q = await new ProposalStore(ctx.kv).add({ source: "engine", accountId: d.accountId, intent: ctx.intent, sized, label: ctx.account.label, ttlMs: PROPOSAL_MAX_MS }, now);
    } catch (e) {
      return finish({ status: "failed", mode, reasons: [`not proposed, nothing sent: ${msg(e)}`] });
    }
    if (q.existing) return finish({ status: "proposed", mode, proposalId: q.id, reasons: [`already awaiting approval on the desk (until ${q.expires})`] });
    const text = `Engine ${ctx.account.label}: ${sentence(d)}. Approve or reject it on the Today page; it expires ${q.expires}, and approving evaluates it again on the fresh account.`;
    await note(ctx.kv, [deskItem({ id: `engine-proposed-${q.id}`, kind: "order_proposed", severity: "high", coin: d.coin, at: iso(now), text, detail: { engine: true, proposalId: q.id, accountId: d.accountId, decision: sized } })], now);
    return finish({ status: "proposed", mode, proposalId: q.id, reasons: [`awaiting approval on the desk until ${q.expires}`, sentence(d)] });
  }

  // auto (or approved): it is sent.
  if (!ctx.account.proprAccountId) {
    if (!ctx.manual) return finish({ status: "refused", mode, reasons: ["no manual broker on this run: nothing sent"] });
    const t = ticketOf(d, ctx.intent, now);
    try {
      const r = await ctx.manual(t, ctx.account);
      if (r.status === "sent") return finish({ status: "ticketed", mode, ticketId: t.id, reasons: [r.detail] });
      if (r.status === "dry_run") return finish({ status: "dry_run", mode, ticketId: t.id, reasons: [r.detail] });
      if (r.status === "duplicate") return finish({ status: "refused", mode, ticketId: t.id, reasons: [`already sent: ${r.detail}`] });
      return finish({ status: r.status === "refused" ? "refused" : "failed", mode, ticketId: t.id, reasons: [r.detail] });
    } catch (e) {
      return finish({ status: "failed", mode, reasons: [`the manual ticket failed: ${msg(e)}`] });
    }
  }
  return placeOnPropr(d, ctx, mode, now, finish);
}

async function placeOnPropr(d: AcceptedDecision, ctx: ExecCtx, mode: AccountMode, now: number, finish: Finish): Promise<ExecResult> {
  const client = ctx.client;
  const pid = ctx.account.proprAccountId!;
  if (!client) return finish({ status: "refused", mode, reasons: ["no Propr client (PROPR_API_KEY missing): nothing sent"] });
  try {
    return await accountLock(
      ctx.env,
      async () => {
        const reqs = engineRequests(d, ctx.intent, pid, now);
        // A trade whose ids the account already carries, in any status, is not sent again.
        let carried: Set<string>;
        try {
          carried = new Set((await client.orders(pid)).map((o) => String(o.intentId)));
        } catch (e) {
          return finish({ status: "refused", mode, reasons: [`the account's orders could not be read (${msg(e)}): nothing sent`] });
        }
        if (reqs.some((r) => r.orders.some((o) => carried.has(o.intentId)))) return finish({ status: "refused", mode, reasons: ["already sent in this slot: the account carries this trade's order ids"] });

        if (d.setLeverage > 0) {
          try {
            const mc = await client.marginConfig(pid, d.coin);
            if (Number(mc.leverage) !== d.setLeverage || mc.marginMode !== "cross") await client.setLeverage(pid, mc.configId, d.coin, d.setLeverage);
          } catch (e) {
            return finish({ status: "refused", mode, reasons: [`leverage not set (${msg(e)}): nothing sent`] });
          }
        }

        const rows: NonNullable<ExecResult["rows"]> = [];
        const reasons: string[] = [];
        let working = 0;
        let stopRefused = false;
        let undo: Undo | undefined;
        for (const [i, req] of reqs.entries()) {
          let sent: Awaited<ReturnType<typeof submitOrders>>;
          try {
            sent = await submitOrders(client, pid, req);
          } catch (e) {
            reasons.push(`leg ${i + 1} not sent (${msg(e)})`);
            if (i === 0) break;
            continue;
          }
          if (sent.reconciled) reasons.push(`leg ${i + 1}: the send errored but Propr has its orders (matched by id)`);
          const byIntent = new Map(sent.rows.map((o) => [String(o.intentId), o]));
          const got = req.orders.map((o) => {
            const r = byIntent.get(o.intentId);
            return { type: `${o.type} ${i + 1}`, orderId: r?.orderId as string | undefined, status: r?.status as string | undefined };
          });
          rows.push(...got);
          const [entry, stop, ...tps] = got;
          if (!entry?.status || BAD.includes(entry.status)) {
            reasons.push(`leg ${i + 1} entry ${entry?.status ?? "not answered"}`);
            if (i === 0) break;
            continue;
          }
          if (!stop?.status || BAD.includes(stop.status)) {
            stopRefused = true;
            undo = await undoEntry(client, pid, d, req, entry, i, now);
            reasons.push(`leg ${i + 1}: its ${d.coin} entry${entry.orderId ? ` ${entry.orderId}` : ""} was accepted but its stop was ${stop?.status ?? "not answered"}; ${undo.ok ? "the entry was undone" : `UNDO FAILED: PROTECT OR CLOSE THE ${d.coin} ${d.side.toUpperCase()} BY HAND`} (${undo.steps.join("; ")}); no further leg was sent`);
            break;
          }
          if (tps.some((t) => !t.status || BAD.includes(t.status))) reasons.push(`leg ${i + 1} take-profit refused; its stop is in place`);
          working++;
        }
        if (!stopRefused && working < reqs.length) reasons.push(`${working} of ${reqs.length} legs working`);
        const orderIds = rows.flatMap((r) => (r.orderId ? [r.orderId] : []));
        const status: ExecStatus = stopRefused || working === 0 ? "failed" : "placed";
        const at = iso(now);
        if (stopRefused) {
          const head = undo?.ok ? `ENGINE STOP REFUSED on ${ctx.account.label}: the entry was undone, nothing is left unprotected` : `ENGINE STOP REFUSED on ${ctx.account.label}: THE UNDO FAILED, ${d.coin} MAY BE OPEN OR RESTING WITHOUT A STOP`;
          await note(ctx.kv, [deskItem({ id: `engine-stop-refused-${d.accountId}-${d.coin}-${now}`, kind: "order_failed", severity: "high", coin: d.coin, at, text: `${head}: ${sentence(d)}. ${reasons.join(" ")}`, detail: { kind: "engine_stop_refused", accountId: d.accountId, rows, reasons, undo } })], now);
        } else if (status === "placed") {
          await note(ctx.kv, [deskItem({ id: `engine-placed-${d.accountId}-${d.coin}-${now}`, kind: "order_placed", severity: "medium", coin: d.coin, at, text: `Engine ${ctx.account.label} SENT ${sentence(d)}`, detail: { engine: true, accountId: d.accountId, rows } })], now);
        } else {
          await note(ctx.kv, [deskItem({ id: `engine-failed-${d.accountId}-${d.coin}-${now}`, kind: "order_failed", severity: "high", coin: d.coin, at, text: `Engine ${ctx.account.label} FAILED ${sentence(d)}: ${reasons.join("; ")}`, detail: { engine: true, accountId: d.accountId, rows, reasons } })], now);
        }
        return finish({ status, mode, reasons, rows, orderIds, ...(stopRefused ? { stopRefused: true, ...(undo ? { undo } : {}) } : {}) });
      },
      { kv: ctx.kv, accountId: pid, ...ctx.lock },
    );
  } catch (e) {
    if (e instanceof LockBusy) return finish({ status: "refused", mode, reasons: [e.message] });
    return finish({ status: "failed", mode, reasons: [`the send stopped: ${msg(e)}`] });
  }
}

const fin = (x: unknown): number | null => {
  const v = typeof x === "string" ? Number(x) : typeof x === "number" ? x : NaN;
  return Number.isFinite(v) ? v : null;
};

/** Undo one leg's entry (its stop was refused). Touches only that entry: cancels the order id just placed, reads back
 * what it filled and closes exactly that quantity, reduce-only, on this account. One attempt of each, no retry. */
async function undoEntry(client: OrderPort, pid: string, d: AcceptedDecision, req: EngineRequest, entry: { orderId?: string; status?: string }, leg: number, now: number): Promise<Undo> {
  const entryReq = req.orders[0]!;
  const u: Undo = { ok: false, cancelled: null, filledQty: null, closedQty: 0, steps: [] };
  const orderId = entry.orderId;
  // 1. Pull the order itself, unless Propr already says it filled.
  if (entry.status !== "filled") {
    if (!orderId) u.steps.push("the entry came back without an order id, so it could not be cancelled");
    else {
      try {
        u.cancelled = await client.cancelOrder(pid, orderId);
        u.steps.push(u.cancelled ? `cancelled ${orderId}` : `cancel of ${orderId} refused (already filled, cancelled or expired)`);
      } catch (e) {
        u.steps.push(`cancel of ${orderId} FAILED (${msg(e)})`);
      }
    }
  }
  // 2. Read what this entry filled (this order only).
  let stillOpen = false;
  try {
    const o = (await client.orders(pid)).find((x) => (orderId && String(x.orderId) === orderId) || String(x.intentId) === entryReq.intentId);
    if (!o) u.steps.push("the entry is not in the account's orders: what it filled could not be read");
    else {
      const cum = fin(o.cumulativeQuantity);
      const status = String(o.status);
      // A status that says nothing has filled (resting, or cancelled/expired/rejected) is zero when no filled quantity is reported.
      u.filledQty = status === "filled" && !(cum != null && cum > 0) ? (fin(o.quantity) ?? fin(entryReq.quantity)) : cum != null ? Math.abs(cum) : BAD.includes(status) || ["open", "pending", "new", "untriggered"].includes(status) ? 0 : null;
      stillOpen = OPEN_ORDER_STATUSES.includes(status) && u.cancelled !== true;
      if (u.filledQty == null) u.steps.push(`the entry's filled quantity could not be read (status ${status})`);
      else u.steps.push(`filled ${u.filledQty} (status ${status})`);
      if (stillOpen) u.steps.push(`${orderId ?? "the entry"} is STILL WORKING`);
    }
  } catch (e) {
    u.steps.push(`the account's orders could not be read (${msg(e)}): what the entry filled is unknown`);
  }
  // 3. Close exactly that quantity, reduce-only.
  let closed = true;
  if (u.filledQty != null && u.filledQty > 0) {
    const close = undoCloseRequest(d, pid, now, leg, u.filledQty);
    try {
      const sent = await submitReduce(client, pid, { orders: [close] });
      const row = sent.rows.find((r) => String(r.intentId) === close.intentId);
      if (!row?.status || BAD.includes(String(row.status))) {
        closed = false;
        u.steps.push(`the reduce-only close of ${u.filledQty} was ${row?.status ?? "not answered"}`);
      } else {
        u.closedQty = u.filledQty;
        u.closeOrderId = row.orderId ? String(row.orderId) : undefined;
        u.steps.push(`closed ${u.filledQty} reduce-only${u.closeOrderId ? ` (${u.closeOrderId})` : ""}`);
      }
    } catch (e) {
      closed = false;
      u.steps.push(`the reduce-only close of ${u.filledQty} FAILED (${msg(e)})`);
    }
  }
  u.ok = u.filledQty != null && closed && !stillOpen;
  return u;
}
