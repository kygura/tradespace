// The Propr broker: what the desk does on a Propr account that is not an entry. Entries never come here: they go through
// the one execution engine (src/engine/run.ts, via src/desk/engine.ts), which sizes and sends them per account. Left:
//   close          the position at market, reduce-only (src/core/propr.ts proprClose), for the one account
//   cancelOrders   the desk's own orders by id (a chase withdrawing its entry), never every order on the symbol
//   move_stop and reduce   no API path: sent to the phone like a manual ticket
//   refresh        the account's live balance and equity
// A close or a cancel pulls risk: the kill switch and the desk's pause do not make it a dry run (src/orders/state.ts). It
// still needs the desk out of dry mode, TRADING_ENABLED=true, the key and the account.
import { AgentJournal } from "../core/journal.ts";
import { proprAccount, proprCancel, proprClose, type TradeCtx } from "../core/propr.ts";
import { liveTradingEnabled } from "../orders/state.ts";
import { hasTradeKey } from "../exec/client.ts";
import { scrub } from "../exec/propr.ts";
import { kvFromEnv } from "../journal/store.ts";
import type { Broker, BrokerDeps, BrokerResult } from "./broker.ts";
import { manualBroker } from "./broker-manual.ts";
import type { DeskAccount } from "./types.ts";

export interface ProprOps {
  proprClose: typeof proprClose;
  proprCancel: typeof proprCancel;
  proprAccount: typeof proprAccount;
}
const REAL: ProprOps = { proprClose, proprCancel, proprAccount };

const err = (e: unknown) => scrub(e instanceof Error ? e.message : String(e));

export function proprBroker(d: BrokerDeps): Broker {
  const ops = d.propr ?? REAL;
  const ctxs = new Map<string, TradeCtx>();
  const tradeCtx = (a?: DeskAccount): TradeCtx => {
    const key = a?.proprAccountId ?? "";
    const hit = ctxs.get(key);
    if (hit) return hit;
    // The server's store whatever its kind; a desk run without one keeps kvFromEnv's choice.
    const kv = d.kv ?? kvFromEnv(d.env);
    const c: TradeCtx = { env: d.env, kv, journal: new AgentJournal(kv), caller: { keyId: "desk", name: "desk loop" } };
    ctxs.set(key, c);
    return c;
  };
  const dryReduce = (a?: DeskAccount) => d.dry() || !liveTradingEnabled(d.env) || !hasTradeKey(d.env) || !a?.proprAccountId;
  const byHand = manualBroker(d);

  return {
    kind: "propr",
    async send(t, a, s, room) {
      if (d.book.has(a.id, t.id)) return { status: "duplicate", detail: `ticket ${t.id} already sent to ${a.id}` };
      const i = t.intent;
      const done = (r: BrokerResult): BrokerResult => {
        if (r.status === "placed" || r.status === "proposed") d.book.record(t);
        return r;
      };
      try {
        if (i.kind === "open") return { status: "refused", detail: `${t.id}: a Propr entry goes through the execution engine, not this broker` };
        if (i.kind === "close") {
          const dry = dryReduce(a);
          const p = s.positions.find((x) => x.id === i.positionId);
          if (!p) return { status: "refused", detail: `no open position ${i.positionId}` };
          const r = (await ops.proprClose(tradeCtx(a), { symbol: p.coin, side: p.side, dry_run: dry, account: a.proprAccountId })) as { status: string };
          return r.status === "dry_run" ? { status: "dry_run", detail: `${t.id}: close ${p.coin} ${p.side} (Propr dry run)` } : done({ status: "placed", detail: `${t.id}: close ${p.coin} ${p.side}: ${r.status}` });
        }
        // A ticket the ledger holds on a Propr account predates the engine: cancelling by symbol would also cancel orders
        // the desk did not place, so the owner cancels it by its order (propr_cancel) instead.
        if (i.kind === "cancel") return { status: "refused", detail: `${t.id}: that ticket predates the execution engine; cancel its orders with propr_cancel (by order id)` };
        // move_stop and reduce: not on the Propr agent path; the owner does them by hand from the alert
        const r = await byHand.send(t, a, s, room);
        return { ...r, detail: `${r.detail} (Propr: no API path for ${i.kind}, sent as a manual ticket)` };
      } catch (e) {
        return { status: "failed", detail: `${t.id}: ${err(e)}` };
      }
    },
    async cancelOrders(a, symbol, orderIds) {
      const dry = dryReduce(a);
      if (dry) return { ok: false, note: `dry: ${orderIds.length} order(s) not cancelled` };
      const notes: string[] = [];
      let filled = false;
      for (const id of orderIds) {
        try {
          const r = (await ops.proprCancel(tradeCtx(a), { symbol, order_id: id, dry_run: false, account: a.proprAccountId })) as { status: string; filled?: number | null };
          // An entry that filled in part is not withdrawn: the caller must not enter again on top of it.
          const took = r.filled !== undefined && r.filled !== 0;
          filled ||= took;
          notes.push(`${id}: ${r.status}${took ? (r.filled == null ? ", what it filled could not be read" : ` after filling ${r.filled}`) : ""}`);
          if (r.status !== "cancelled") return { ok: false, note: notes.join("; ") };
        } catch (e) {
          notes.push(`${id}: ${err(e)}`);
          return { ok: false, note: notes.join("; ") };
        }
      }
      return { ok: !filled, note: notes.join("; ") };
    },
    async refresh(a) {
      if (!hasTradeKey(d.env)) return null;
      const r = await ops.proprAccount(tradeCtx(a), a.proprAccountId);
      if (r.source !== "propr" || r.balance == null || r.equity == null) return null;
      return {
        balance: r.balance, equity: r.equity, dayStartBalance: r.day_start_balance ?? r.balance,
        firm: { openRiskUsd: r.open_risk_usd ?? null, pendingRiskUsd: r.pending_entry_risk_usd ?? null, marginUsd: r.locked_margin_usd ?? 0, positions: r.held ?? [], orders: r.open_orders },
      };
    },
  };
}
