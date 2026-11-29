// Text for the run summary, the signal queue's desk events and the chat relay: what the executor did or would do.
import { deskItem, signalId, type QueuedSignal } from "../watch/queue.ts";
import type { Decision, ExecutionReport } from "./types.ts";

const px = (x: number) => (x >= 1000 ? x.toFixed(0) : x >= 100 ? x.toFixed(1) : x >= 1 ? x.toFixed(3) : x.toPrecision(4));
const usd = (x: number) => `$${Math.round(x).toLocaleString("en-US")}`;

const MODE: Record<ExecutionReport["mode"], string> = { dry_run: "DRY RUN", live: "LIVE", killed: "KILLED" };

function line(d: Decision): string[] {
  const head = `${d.coin} ${d.side.toUpperCase()} (${d.setup.replace(/_/g, " ")}${d.plan ? `, conviction ${d.plan.conviction.toFixed(2)}` : ""})`;
  const p = d.plan;
  const verb = p ? (p.side === "long" ? "buy" : "sell") : "";
  const entries = !p
    ? ""
    : p.rungs.length === 1
      ? `${verb} ${p.qty} ${p.coin} at market`
      : `${verb} ${p.qty} ${p.coin} in ${p.rungs.length} rungs of ${p.rungs[0]!.qty} from ${px(p.rungs[0]!.px)} to ${px(p.rungs[p.rungs.length - 1]!.px)} (${p.rungs[0]!.market ? "first at market" : "all limits"}, average ${px(p.avgEntry)})`;
  const order = p
    ? `${entries} (~${usd(p.notionalUsd)}, ${p.leverage}x if all fill, Propr set to ${p.proprLeverage}x, sized by ${p.sizedBy} at ${p.riskPct}% risk), stop ${px(p.stop)}, target ${px(p.target)}, R:R ${p.rr}${p.rungs.length > 1 ? ` from the first rung, ${p.rrAvg} if all fill` : ""}, risk ${usd(p.riskUsd)} if all fill (worst ${usd(p.worstLossUsd)})`
    : "";
  switch (d.status) {
    case "placed":
      return [`  SENT ${head}: ${order}`, ...d.reasons.map((r) => `    ! ${r}`), ...(d.result ?? []).map((r) => `    ${r.type}: ${r.status ?? "?"}${r.orderId ? ` ${r.orderId}` : ""}`)];
    case "would_place":
      return [`  WOULD SEND ${head}: ${order}`];
    case "proposed":
      return [`  AWAITING APPROVAL ${head}: ${order}`, ...d.reasons.map((r) => `    ${r}`)];
    case "failed":
      return [`  FAILED ${head}: ${d.reasons.join("; ")}`];
    default:
      return [`  skipped ${head}: ${d.reasons.join("; ")}`];
  }
}

export function renderExecution(e: ExecutionReport): string {
  const out = [`PROPR · ${MODE[e.mode]}${e.tradeMode ? ` (${e.tradeMode})` : ""} · ${e.modeReason}`];
  const a = e.account;
  if (a)
    out.push(
      `  account (${a.source}): equity ${usd(a.equity)}, day start ${usd(a.dayStartBalance)}, daily floor ${usd(a.dailyFloor)}, drawdown floor ${usd(a.drawdownFloor)}, ${a.openPositions} open, ${a.entriesToday} entries today`,
    );
  for (const l of e.sweep ?? []) out.push(`  tidy: ${l}`);
  if (e.halted) out.push(`  halted: ${e.halted}`);
  if (!e.decisions.length) out.push("  no idea this run");
  for (const d of e.decisions) out.push(...line(d));
  return out.join("\n");
}

/** The executor stopped before an order, or was due and did not run: one high `executor_halted` item a UTC day per
 * reason (the digits left out, so the same failure on every scan of the day is one item). */
export function haltItem(reason: string, at: string): QueuedSignal {
  const key = reason.toLowerCase().replace(/[^a-z]+/g, "").slice(0, 40);
  return deskItem({ id: `${at.slice(0, 10)}-executor_halted-${key}`, kind: "executor_halted", severity: "high", coin: "", at, text: `Propr executor: ${reason}`, detail: { reason } });
}

const APPROVE = "Approve or reject it on the Today page; it expires then, and approving re-checks it at the live price.";

/** What the owner hears about a run, as signal-queue items (src/watch/queue.ts): a proposal waiting for approval and
 * a failed order high, a sent order medium, a halt high (haltItem). A dry run's "would send" and the skips are not
 * events: the Today page and the run summary carry them. `at`: the run's time (the report's, when it has none). */
export function executionItems(e: ExecutionReport, at = e.at): QueuedSignal[] {
  const out: QueuedSignal[] = e.halted ? [haltItem(e.halted, at)] : [];
  for (const d of e.decisions) {
    const kind = d.status === "proposed" ? "order_proposed" : d.status === "failed" ? "order_failed" : d.status === "placed" ? "order_placed" : null;
    if (!kind) continue;
    const text = `Propr ${MODE[e.mode]}: ${line(d).map((l) => l.trim()).join("\n")}${kind === "order_proposed" ? `\n${APPROVE}` : ""}`;
    out.push(deskItem({ id: `${signalId({ t: at, coin: d.coin, kind })}-${d.side}`, kind, severity: kind === "order_placed" ? "medium" : "high", coin: d.coin, at, text, detail: { mode: e.mode, tradeMode: e.tradeMode ?? null, modeReason: e.modeReason, decision: d } }));
  }
  return out;
}
