// Alert channels and the phone texts for manual order tickets. One channel to the owner (docs/radar-watch.md, "One
// push per event"): every ticket and breach is a desk item on the signal queue; the watch wakes the routine with it and
// the routine's summary is the phone push. The console sink is the local log. Texts carry prices, sizes and ticket ids
// only: never keys or account credentials.
import { appendItems, deskItem, type DeskKind } from "../watch/queue.ts";
import type { Kv } from "../journal/store.ts";
import { deskStore } from "./store.ts";
import type { AlertSink, DeskAccount, Intent, OpenPosition, Room, Ticket } from "./types.ts";

type Alert = Parameters<AlertSink["send"]>[0];
type Env = Record<string, string | undefined>;

/** Always-on sink: prints to the terminal. */
export const consoleSink: AlertSink = {
  name: "console",
  async send(a) {
    console.log(`[${a.priority}] ${a.title}\n${a.body}${a.actions?.length ? `\n${a.actions.map((x) => `> ${x.label}: ${x.url}`).join("\n")}` : ""}`);
    return true;
  },
};

/** Queue kind for an alert: given, else a breach for urgent warnings, else a manual order. */
export const alertKind = (a: Alert): DeskKind => (a.kind as DeskKind | undefined) ?? (a.tags?.includes("warning") ? "limit_breach" : "manual_order");
const severity = (p: Alert["priority"]) => (p === "urgent" || p === "high" ? "high" : p === "default" ? "medium" : "low");

/** The signal queue: one desk item per alert, id stable per ticket so a resend is kept once. */
export function queueSink(kv: Kv, now: () => number = Date.now): AlertSink {
  return {
    name: "queue",
    async send(a) {
      try {
        const at = new Date(now()).toISOString();
        const kind = alertKind(a);
        const id = a.id ? `desk-${kind}-${a.id}` : undefined;
        await appendItems(kv, [deskItem({ id, kind, severity: severity(a.priority), coin: a.coin ?? "", at, text: `${a.title}\n${a.body}`, detail: { title: a.title, body: a.body, ...((a.detail as object) ?? {}) } })], at);
        return true;
      } catch {
        return false;
      }
    },
  };
}

/** Console always; the signal queue on the desk's store: `kv` when given (the server's, whatever its kind; null for
 * none), else the env's configured store (src/desk/store.ts: Upstash, KV_SQLITE or JOURNAL_DATA). */
export function sinksFromEnv(env: Env = process.env, kv?: Kv | null): AlertSink[] {
  const out: AlertSink[] = [consoleSink];
  const store = kv !== undefined ? kv : deskStore(env);
  if (store) out.push(queueSink(store));
  return out;
}

/** Send to every sink; true when at least one delivered. Never throws. */
export async function sendAll(sinks: AlertSink[], a: Alert): Promise<boolean> {
  const r = await Promise.all(sinks.map((s) => s.send(a).catch(() => false)));
  return r.some(Boolean);
}

const num = (x: number, d?: number) => x.toLocaleString("en-US", { maximumFractionDigits: d ?? (Math.abs(x) >= 1000 ? 1 : Math.abs(x) >= 1 ? 3 : 6) });
const usd = (x: number) => `$${x.toLocaleString("en-US", { maximumFractionDigits: 0 })}`;
const kLabel = (n: number) => (n >= 1000 ? `${n / 1000}K` : String(n));
/** "BREAKOUT 25K". */
export const acctTag = (a: DeskAccount) => `${a.platform.toUpperCase()} ${kLabel(a.size)}`;
const roomLine = (r?: Room) => (r ? `Room: daily ${usd(r.dailyUsd)} | floor ${usd(r.floorUsd)}${r.toTargetUsd != null ? ` | to target ${usd(r.toTargetUsd)}` : ""}` : "");
const lines = (...x: (string | false | undefined)[]) => x.filter(Boolean).join("\n");

export interface Text {
  title: string;
  body: string;
  priority: Alert["priority"];
  tags: string[];
}

/** The manual order ticket for an "open" intent: everything Breakout's order form asks for, plus how to confirm. */
export function ticketText(t: Ticket, a: DeskAccount, room?: Room, now = Date.now()): Text {
  const i = t.intent;
  if (i.kind !== "open") return intentText(t, a, undefined, room);
  const side = i.side.toUpperCase();
  const title = `${acctTag(a)} · ${side} ${i.coin} · ${i.orderType} ${i.orderType === "limit" ? num(i.entry) : "now"}`;
  const mins = Math.max(0, Math.round((Date.parse(t.expiresAt) - now) / 60_000));
  const body = lines(
    `Qty ${num(t.qty ?? 0)} ${i.coin} = ${usd(t.notionalUsd ?? 0)} notional${t.leverage ? ` @ ${t.leverage}x` + (a.rules.leverage.mode === "fixed" ? " (fixed)" : "") : ""}`,
    `Stop ${num(i.stop)} | TP ${i.targets.map((x) => num(x)).join(" / ")}`,
    `Risk ${usd(t.riskUsd ?? 0)} (${t.riskPct ?? 0}% of balance) | R:R ${t.rr ?? "?"}`,
    roomLine(room),
    (i.ladder?.length ?? 0) > 0 && `Ladder: ${(i.ladder ?? []).map((l) => `${num(l.price)} x${Math.round(l.qtyFrac * 100)}%`).join(", ")}`,
    t.warnings.length > 0 && `Note: ${t.warnings.join("; ")}`,
    `Why: ${i.reason}`,
    `Ticket ${t.id}, expires in ${mins}m`,
    `Filled: bun run desk fill ${t.id} --price ${+i.entry.toPrecision(8)}`,
    `Not taken: bun run desk skip ${t.id}`,
  );
  return { title, body, priority: "high", tags: [i.side === "long" ? "chart_with_upwards_trend" : "chart_with_downwards_trend", "bell"] };
}

/** Texts for move_stop / reduce / close / cancel tickets. `p` is the position they act on, when known. */
export function intentText(t: Ticket, a: DeskAccount, p?: OpenPosition, room?: Room): Text {
  const i: Intent = t.intent;
  const what = (x?: OpenPosition) => (x ? `${x.side.toUpperCase()} ${x.coin}` : "position");
  const tag = acctTag(a);
  switch (i.kind) {
    case "move_stop":
      return { title: `${tag} · MOVE STOP ${what(p)} to ${num(i.stop)}`, body: lines(p?.stop != null && `Was ${num(p.stop)}`, `Why: ${i.reason}`, roomLine(room), `Ticket ${t.id}. Done: bun run desk ack ${t.id}`), priority: "high", tags: ["shield"] };
    case "reduce":
      return { title: `${tag} · REDUCE ${what(p)} by ${Math.round(i.qtyFrac * 100)}%`, body: lines(p && `Sell ${num(p.qty * i.qtyFrac)} ${p.coin} of ${num(p.qty)}`, `Why: ${i.reason}`, `Ticket ${t.id}. Done: bun run desk ack ${t.id} --price <fill>`), priority: "high", tags: ["scissors"] };
    case "close":
      return { title: `${tag} · CLOSE ${what(p)} now`, body: lines(p && `Close ${num(p.qty)} ${p.coin} at market`, `Why: ${i.reason}`, roomLine(room), `Ticket ${t.id}. Done: bun run desk close ${i.positionId} --price <fill>`), priority: "urgent", tags: ["rotating_light"] };
    case "cancel":
      return { title: `${tag} · CANCEL order ${i.ticketId}`, body: lines(`Delete the resting order if you placed it.`, `Why: ${i.reason}`, `Ticket ${t.id}`), priority: "default", tags: ["x"] };
    case "open":
      return ticketText(t, a, room);
  }
}

/** Urgent text for a breached or nearly breached limit. */
export function breachText(a: DeskAccount, kind: "daily" | "floor" | "target", room: Room): Text {
  const head = kind === "target" ? "TARGET REACHED" : `${kind.toUpperCase()} LIMIT ${room[kind === "daily" ? "dailyUsd" : "floorUsd"] <= 0 ? "BREACHED" : "CLOSE"}`;
  const todo = kind === "target" ? "Close everything and confirm the pass on the dashboard." : "Close positions and stop trading for the day; check the dashboard.";
  return { title: `${acctTag(a)} · ${head}`, body: lines(roomLine(room), todo), priority: "urgent", tags: ["rotating_light", "warning"] };
}
