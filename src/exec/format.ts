// Text for the run summary, the ntfy push and the chat relay: what the executor did or would do.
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

/** Push text when the executor sent, would send or failed something. Null otherwise. */
export function executionAlert(e: ExecutionReport): { title: string; body: string } | null {
  const hits = e.decisions.filter((d) => d.status !== "skipped");
  if (!hits.length && !e.halted) return null;
  if (!hits.length) return { title: `Propr ${MODE[e.mode]}: halted`, body: e.halted! };
  const title = `Propr ${MODE[e.mode]}: ${hits.map((d) => `${d.status === "placed" ? "sent" : d.status === "would_place" ? "would send" : d.status === "proposed" ? "approve" : "FAILED"} ${d.coin} ${d.side}`).join(", ")}`;
  return { title, body: hits.flatMap(line).map((l) => l.trim()).join("\n") };
}
