// Text for the run summary, the ntfy push and the chat relay: what the executor did or would do.
import type { Decision, ExecutionReport } from "./types.ts";

const px = (x: number) => (x >= 1000 ? x.toFixed(0) : x >= 100 ? x.toFixed(1) : x >= 1 ? x.toFixed(3) : x.toPrecision(4));
const usd = (x: number) => `$${Math.round(x).toLocaleString("en-US")}`;

const MODE: Record<ExecutionReport["mode"], string> = { dry_run: "DRY RUN", live: "LIVE", killed: "KILLED" };

function line(d: Decision): string[] {
  const head = `${d.coin} ${d.side.toUpperCase()} (${d.setup.replace(/_/g, " ")})`;
  const p = d.plan;
  const order = p
    ? `${p.side === "long" ? "buy" : "sell"} ${p.qty} ${p.coin} at market (~${usd(p.notionalUsd)}, ${p.leverage}x), stop ${px(p.stop)}, target ${px(p.target)}, R:R ${p.rr}, risk ${usd(p.riskUsd)} (worst ${usd(p.worstLossUsd)})`
    : "";
  switch (d.status) {
    case "placed":
      return [`  SENT ${head}: ${order}`, ...d.reasons.map((r) => `    ! ${r}`), ...(d.result ?? []).map((r) => `    ${r.type}: ${r.status ?? "?"}${r.orderId ? ` ${r.orderId}` : ""}`)];
    case "would_place":
      return [`  WOULD SEND ${head}: ${order}`];
    case "failed":
      return [`  FAILED ${head}: ${d.reasons.join("; ")}`];
    default:
      return [`  skipped ${head}: ${d.reasons.join("; ")}`];
  }
}

export function renderExecution(e: ExecutionReport): string {
  const out = [`PROPR · ${MODE[e.mode]} · ${e.modeReason}`];
  const a = e.account;
  if (a)
    out.push(
      `  account (${a.source}): equity ${usd(a.equity)}, day start ${usd(a.dayStartBalance)}, daily floor ${usd(a.dailyFloor)}, drawdown floor ${usd(a.drawdownFloor)}, ${a.openPositions} open, ${a.entriesToday} entries today`,
    );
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
  const title = `Propr ${MODE[e.mode]}: ${hits.map((d) => `${d.status === "placed" ? "sent" : d.status === "would_place" ? "would send" : "FAILED"} ${d.coin} ${d.side}`).join(", ")}`;
  return { title, body: hits.flatMap(line).map((l) => l.trim()).join("\n") };
}
