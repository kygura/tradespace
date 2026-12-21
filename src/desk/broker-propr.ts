// The Propr broker: tickets go through the repo's Propr agent path (src/core/propr.ts), with every guard it has: the kill
// switch and the desk's pause, TRADING_ENABLED, the firm rules, the account lock, approval mode (a live ladder only
// queues for the owner unless the desk saved "auto" for this account). Dry run unless src/exec's resolveMode says live
// (TRADING_ENABLED=true, PROPR_API_KEY, PROPR_ACCOUNT_ID) and the desk is not in dry mode. That path has no stop move or
// partial reduce, so those go to the phone like a manual ticket.
import { AgentJournal } from "../core/journal.ts";
import { placeLadder, proprAccount, proprCancel, proprClose, type TradeCtx } from "../core/propr.ts";
import { resolveMode } from "../exec/execute.ts";
import { liveTradingEnabled } from "../orders/state.ts";
import { scrub } from "../exec/propr.ts";
import { kvFromEnv } from "../journal/store.ts";
import type { Broker, BrokerDeps, BrokerResult } from "./broker.ts";
import { manualBroker } from "./broker-manual.ts";
import type { DeskAccount, Intent, Ticket } from "./types.ts";

export interface ProprOps {
  placeLadder: typeof placeLadder;
  proprClose: typeof proprClose;
  proprCancel: typeof proprCancel;
  proprAccount: typeof proprAccount;
}
const REAL: ProprOps = { placeLadder, proprClose, proprCancel, proprAccount };

/** The ladder input src/core/risk.ts parses, from a sized open ticket. */
export function ladderInput(t: Ticket, i: Extract<Intent, { kind: "open" }>, dryRun: boolean): Record<string, unknown> {
  const px = i.ladder?.length ? i.ladder.map((l) => l.price) : [i.entry];
  return {
    symbol: i.coin,
    side: i.side,
    range_low: Math.min(...px),
    range_high: Math.max(...px),
    orders: px.length,
    total_risk_usd: t.riskUsd ?? null,
    stop: i.stop,
    targets: i.targets,
    leverage: t.leverage ?? 1,
    dry_run: dryRun,
    reason: `desk ${t.id}: ${i.reason}`.slice(0, 500),
    // The desk's own rungs, prices and shares as it planned them; not an even spread across their range.
    ...(i.ladder?.length ? { rungs: i.ladder.map((l) => ({ price: l.price, weight: l.qtyFrac })) } : {}),
  };
}

const err = (e: unknown) => scrub(e instanceof Error ? e.message : String(e));

export function proprBroker(d: BrokerDeps): Broker {
  const ops = d.propr ?? REAL;
  const ctxs = new Map<string, TradeCtx>();
  /** An account read from Propr's API carries its own Propr id; the rest use PROPR_ACCOUNT_ID as before. */
  const envOf = (a?: DeskAccount) => (a?.proprAccountId ? { ...d.env, PROPR_ACCOUNT_ID: a.proprAccountId } : d.env);
  const tradeCtx = (a?: DeskAccount): TradeCtx => {
    const key = a?.proprAccountId ?? "";
    const hit = ctxs.get(key);
    if (hit) return hit;
    const env = envOf(a);
    // The server's store whatever its kind; a desk run without one keeps kvFromEnv's choice.
    const kv = d.kv ?? kvFromEnv(env);
    const c: TradeCtx = { env, kv, journal: new AgentJournal(kv), caller: { keyId: "desk", name: "desk loop" } };
    ctxs.set(key, c);
    return c;
  };
  const dryRun = (a?: DeskAccount) => d.dry() || resolveMode(envOf(a)).mode !== "live";
  /** A close or a cancel pulls risk: the kill switch and the desk's pause do not make it a dry run
   * (src/orders/state.ts). It still needs the desk out of dry mode, TRADING_ENABLED=true, the key and the account. */
  const dryReduce = (a?: DeskAccount) => {
    const env = envOf(a);
    return d.dry() || !liveTradingEnabled(env) || !env.PROPR_API_KEY?.trim() || !env.PROPR_ACCOUNT_ID?.trim();
  };
  const byHand = manualBroker(d);

  return {
    kind: "propr",
    async send(t, a, s, room) {
      if (d.book.has(a.id, t.id)) return { status: "duplicate", detail: `ticket ${t.id} already sent to ${a.id}` };
      const i = t.intent;
      const dry = i.kind === "close" || i.kind === "cancel" ? dryReduce(a) : dryRun(a);
      const done = (r: BrokerResult): BrokerResult => {
        if (r.status === "placed" || r.status === "proposed") d.book.record(t);
        return r;
      };
      try {
        if (i.kind === "open") {
          const r = await ops.placeLadder(tradeCtx(a), ladderInput(t, i, dry));
          const why = r.reasons.join("; ");
          if (r.status === "dry_run") return { status: "dry_run", detail: `${t.id}: Propr dry run (${resolveMode(envOf(a)).reason}), ${r.requests?.length ?? 0} request(s) built` };
          if (r.status === "proposed") return done({ status: "proposed", detail: `${t.id}: queued for approval on the desk (proposal ${r.proposalId ?? "?"})` });
          if (r.status === "placed" || r.status === "partial") return done({ status: "placed", detail: `${t.id}: ${r.status} on Propr, orders ${(r.order_ids ?? []).join(", ")}${why ? ` (${why})` : ""}` });
          return { status: r.status === "refused" ? "refused" : "failed", detail: `${t.id}: ${why || r.status}` };
        }
        if (i.kind === "close") {
          const p = s.positions.find((x) => x.id === i.positionId);
          if (!p) return { status: "refused", detail: `no open position ${i.positionId}` };
          const r = (await ops.proprClose(tradeCtx(a), { symbol: p.coin, side: p.side, dry_run: dry })) as { status: string };
          return r.status === "dry_run" ? { status: "dry_run", detail: `${t.id}: close ${p.coin} ${p.side} (Propr dry run)` } : done({ status: "placed", detail: `${t.id}: close ${p.coin} ${p.side}: ${r.status}` });
        }
        if (i.kind === "cancel") {
          const coin = s.pending.find((x) => x.id === i.ticketId)?.intent;
          if (coin?.kind !== "open") return { status: "refused", detail: `no pending open ticket ${i.ticketId}` };
          const r = (await ops.proprCancel(tradeCtx(a), { symbol: coin.coin, dry_run: dry })) as { status: string };
          return r.status === "dry_run" ? { status: "dry_run", detail: `${t.id}: cancel ${coin.coin} entries (Propr dry run)` } : done({ status: "placed", detail: `${t.id}: cancel ${coin.coin} entries: ${r.status}` });
        }
        // move_stop and reduce: not on the Propr agent path; the owner does them by hand from the alert
        const r = await byHand.send(t, a, s, room);
        return { ...r, detail: `${r.detail} (Propr: no API path for ${i.kind}, sent as a manual ticket)` };
      } catch (e) {
        return { status: "failed", detail: `${t.id}: ${err(e)}` };
      }
    },
    async refresh(a) {
      if (!d.env.PROPR_API_KEY?.trim()) return null;
      const r = await ops.proprAccount(tradeCtx(a));
      if (r.source !== "propr" || r.balance == null || r.equity == null) return null;
      return {
        balance: r.balance, equity: r.equity, dayStartBalance: r.day_start_balance ?? r.balance,
        firm: { openRiskUsd: r.open_risk_usd, pendingRiskUsd: r.pending_entry_risk_usd, marginUsd: r.locked_margin_usd ?? 0, positions: r.held },
      };
    },
  };
}
