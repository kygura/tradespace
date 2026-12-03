// Alert channels (ntfy, Telegram, console) and the phone texts for manual order tickets. Texts carry prices, sizes and
// ticket ids only: never keys or account credentials.
import type { AlertSink, DeskAccount, Intent, OpenPosition, Room, Ticket } from "./types.ts";

type Alert = Parameters<AlertSink["send"]>[0];
type Env = Record<string, string | undefined>;
const NTFY_PRIO = { min: "1", low: "2", default: "3", high: "4", urgent: "5" } as const;

/** HTTP header values must be Latin-1: anything else goes out RFC 2047 base64 (ntfy decodes it). */
const hdr = (s: string) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s, "utf8").toString("base64")}?=`);

/** Always-on sink: prints to the terminal. */
export const consoleSink: AlertSink = {
  name: "console",
  async send(a) {
    console.log(`[${a.priority}] ${a.title}\n${a.body}${a.actions?.length ? `\n${a.actions.map((x) => `> ${x.label}: ${x.url}`).join("\n")}` : ""}`);
    return true;
  },
};

/** ntfy: POST to {url}/{topic}; action buttons go in the Actions header as "view, label, url". */
export function ntfySink(topic: string, url = "https://ntfy.sh", f: typeof fetch = fetch): AlertSink {
  return {
    name: "ntfy",
    async send(a) {
      try {
        const h: Record<string, string> = { Title: hdr(a.title), Priority: NTFY_PRIO[a.priority] };
        if (a.tags?.length) h.Tags = a.tags.join(",");
        if (a.actions?.length) h.Actions = a.actions.map((x) => `view, ${x.label.replace(/[,;]/g, " ")}, ${x.url}`).join("; ");
        const r = await f(`${url.replace(/\/+$/, "")}/${encodeURIComponent(topic)}`, { method: "POST", headers: h, body: a.body, signal: AbortSignal.timeout(5_000) });
        return r.ok;
      } catch {
        return false;
      }
    },
  };
}

/** Telegram bot message (plain text). */
export function telegramSink(token: string, chatId: string, f: typeof fetch = fetch): AlertSink {
  return {
    name: "telegram",
    async send(a) {
      try {
        const text = `${a.priority === "urgent" ? "URGENT " : ""}${a.title}\n${a.body}${a.actions?.length ? `\n${a.actions.map((x) => `${x.label}: ${x.url}`).join("\n")}` : ""}`;
        const r = await f(`https://api.telegram.org/bot${token}/sendMessage`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ chat_id: chatId, text }), signal: AbortSignal.timeout(5_000) });
        return r.ok;
      } catch {
        return false;
      }
    },
  };
}

/** Console always; ntfy when NTFY_TOPIC is set; Telegram when both TELEGRAM_* are set. */
export function sinksFromEnv(env: Env = process.env, f: typeof fetch = fetch): AlertSink[] {
  const out: AlertSink[] = [consoleSink];
  const topic = env.NTFY_TOPIC?.trim();
  if (topic) out.push(ntfySink(topic, env.NTFY_URL?.trim() || "https://ntfy.sh", f));
  const tok = env.TELEGRAM_BOT_TOKEN?.trim(), chat = env.TELEGRAM_CHAT_ID?.trim();
  if (tok && chat) out.push(telegramSink(tok, chat, f));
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
    `Filled: bun run desk fill ${t.id} --price ${num(i.entry)}`,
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
