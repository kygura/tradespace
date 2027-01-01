// The interpretation layer's wake: one POST to the "tradespace events" routine's API trigger (the same routine and token
// the desk's Ask button fires, src/routine.ts). The routine's final summary is the phone push, and the routine is the
// one channel to the owner: watch signals and desk events (the scan's ideas, the executor's orders and approvals,
// thesis breaks; src/watch/queue.ts, DESK_KINDS) all wait in the queue until the routine acks them; a wake carries the
// whole unreviewed batch. A wake that did not go has no second channel: its items stay unreviewed and the next tick
// decides again. queueWake (pure) decides each tick: a new high item once the minimum gap has passed, an item left
// waiting RADAR_DRAIN_MAX_AGE_MIN (doubled per wake that already carried it, three carries at most), what quiet hours
// held, or no wake for RADAR_IDLE_WAKE_H with anything to review. In quiet hours only a new high item wakes (the
// routine's final message is the phone push, and he places orders overnight with stops set); the rest waits for the
// first tick after. Never retried inside a tick (a retry starts a second session): the next tick decides again from the
// queue. Off until CLAUDE_ROUTINE_TOKEN is set (the old RADAR_ROUTINE_TOKEN is still read as a fallback until Fly's
// secrets are renamed).
import type { Fetch } from "../http.ts";
import type { Kv } from "../journal/store.ts";
import { MAX_TEXT, ROUTINE_BETA } from "../routine.ts";
import type { WakeOverride } from "./config.ts";
import { ATTENTION_CAP, foldByCoin, hydrate, type CoinRow, type QueuedSignal } from "./queue.ts";
import type { RadarEvent, Severity } from "./types.ts";

type Env = Record<string, string | undefined>;

/** `minSeverity`: the lowest severity queued (and so reviewed); `high` signals wake as soon as the gap allows.
 * `attentionCap`: the coin rows the wake text lists before it only counts the rest (foldByCoin). */
export type WakeConfig = { minSeverity: Severity; quiet: { from: number; to: number } | null; tz: string; minGapMs: number; drainMaxAgeMs: number; idleMs: number; attentionCap: number };

const RANK: Record<Severity, number> = { low: 0, medium: 1, high: 2 };

/** The "tradespace execution" routine (docs/routine.md). CLAUDE_ROUTINE_URL overrides it. */
export const DEFAULT_ROUTINE_URL = "https://api.anthropic.com/v1/claude_code/routines/trig_01J6McQ4byakKC4gqy8p5QmP/fire";

/** The events at or above a severity: the ones that count as fired signals. */
export const atOrAbove = (events: RadarEvent[], min: Severity) => events.filter((e) => RANK[e.severity] >= RANK[min]);

export function routineTarget(env: Env): { url: string; token: string | null } {
  return {
    url: env.CLAUDE_ROUTINE_URL?.trim() || env.RADAR_ROUTINE_URL?.trim() || DEFAULT_ROUTINE_URL,
    token: env.CLAUDE_ROUTINE_TOKEN?.trim() || env.RADAR_ROUTINE_TOKEN?.trim() || null,
  };
}

/** Env first, then radar/config.json's `wake` over it (so it can change without a deploy). */
export function wakeConfig(env: Env, over: WakeOverride = {}): WakeConfig {
  const sev = (over.minSeverity ?? env.RADAR_WAKE_SEVERITY?.trim()) as Severity | undefined;
  const quietText = over.quiet === null ? "" : (over.quiet ?? env.RADAR_QUIET?.trim() ?? "23:00-09:00");
  const m = /^(\d{1,2}):(\d{2})-(\d{1,2}):(\d{2})$/.exec(quietText);
  const gap = over.minGapMin ?? Number(env.RADAR_WAKE_MIN_GAP_MIN ?? 60);
  const num = (v: string | undefined, d: number) => (v?.trim() && Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
  return {
    minSeverity: sev && sev in RANK ? sev : "medium",
    quiet: m ? { from: +m[1]! * 60 + +m[2]!, to: +m[3]! * 60 + +m[4]! } : null,
    tz: env.RADAR_TZ?.trim() || "Atlantic/Canary",
    minGapMs: Math.max(0, gap || 0) * 60_000,
    drainMaxAgeMs: num(env.RADAR_DRAIN_MAX_AGE_MIN, 60) * 60_000,
    idleMs: num(env.RADAR_IDLE_WAKE_H, 6) * 3_600_000,
    attentionCap: Math.floor(over.attentionCap ?? num(env.RADAR_ATTENTION_CAP, ATTENTION_CAP)),
  };
}

/** Minutes after local midnight in `tz`. */
export function localMinutes(now: number, tz: string): number {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(now));
  const h = Number(parts.find((p) => p.type === "hour")?.value);
  const m = Number(parts.find((p) => p.type === "minute")?.value);
  return h * 60 + m;
}

export function isQuiet(now: number, cfg: WakeConfig): boolean {
  if (!cfg.quiet) return false;
  const t = localMinutes(now, cfg.tz);
  const { from, to } = cfg.quiet;
  return from <= to ? t >= from && t < to : t >= from || t < to;
}

export type WakeCall = { wake: boolean; reason: string; quiet: boolean; idle: boolean; batch: QueuedSignal[] };

/** Rare, time-sensitive desk events (a proposal expires in 4 h): they wake past RADAR_WAKE_MIN_GAP_MIN, at most one
 * such wake per URGENT_FLOOR_MS against loops. */
export const URGENT_KINDS: ReadonlySet<string> = new Set(["thesis_break", "order_proposed", "order_failed", "executor_halted", "manual_order", "limit_breach", "guard_upkeep", "server_loop"]);
export const URGENT_FLOOR_MS = 10 * 60_000;

/** Wakes that may carry one unacked signal before it is left to the idle wake. */
export const MAX_CARRIES = 3;

/**
 * Whether this tick wakes the routine, from the queue alone. Pure. `items` is the queue (newest first); the batch is
 * every unreviewed item, highest severity first. Blocked items (a coin cooling down after a stop-out) and `low` ones (the
 * breadth sweep's, src/watch/breadth.ts) ride along but never trigger, not even the idle wake.
 *  0. an urgent desk event (URGENT_KINDS: a thesis break, an order awaiting approval or failed, a halted executor) no
 *     wake has carried yet, newer than the last wake, once URGENT_FLOOR_MS has passed, the gap bypassed (quiet hours
 *     too); once carried and left unacked it backs off like any item (b, d);
 *  0c. a high desk_wake (the desk loop's own, about open risk) or wire_shock (a shock headline, src/watch/wire.ts) no
 *     wake has carried yet, once URGENT_FLOOR_MS has passed, the gap bypassed, quiet hours too;
 *  0b. a volatility window item (kind "window": a session window or a scheduled release about to start or just past)
 *     no wake has carried yet, once URGENT_FLOOR_MS has passed, the gap bypassed; in quiet hours only a high one;
 *  a. an unreviewed `high` signal no wake has carried yet, once RADAR_WAKE_MIN_GAP_MIN has passed (also in quiet hours,
 *     flagged `quiet`);
 *  then, outside quiet hours only, and once the gap has passed:
 *  b. an unreviewed signal that has waited RADAR_DRAIN_MAX_AGE_MIN × 2^carries, from when it fired or from the last
 *     wake that carried it (60, 120, 240 min); after MAX_CARRIES carries only the idle wake takes it again;
 *  c. a signal that fired in quiet hours and no wake carried: the first tick after them drains it;
 *  d. no wake for RADAR_IDLE_WAKE_H while anything above `low` is unreviewed or a thesis is open (`idle: true`).
 */
export function queueWake(items: QueuedSignal[], now: number, lastWake: number | undefined, cfg: WakeConfig, openTheses = false): WakeCall {
  const batch = items.filter((x) => x.reviewedAt == null);
  const quiet = isQuiet(now, cfg);
  const no = (reason: string): WakeCall => ({ wake: false, reason, quiet, idle: false, batch: [] });
  // Stable: newest first within a severity, so the wake text and the push lead with what woke it.
  const yes = (reason: string, idle = false): WakeCall => ({ wake: true, reason, quiet, idle, batch: [...batch].sort((a, b) => RANK[b.severity] - RANK[a.severity]) });
  const since = lastWake ?? -Infinity;
  const gapOk = now - since >= cfg.minGapMs;
  const waking = batch.filter((x) => x.severity !== "low");
  const live = waking.filter((x) => !x.blocked);
  const carries = (x: QueuedSignal) => x.wakes ?? 0;
  const fresh = (x: QueuedSignal) => !carries(x) && Date.parse(x.ts) > since;
  if (now - since >= URGENT_FLOOR_MS && live.some((x) => URGENT_KINDS.has(x.kind) && fresh(x))) return yes("urgent desk event");
  // A volatility window (src/watch/windows.ts) is time-bound: it wakes past the floor, not the gap; in quiet hours only
  // a high one (a high-impact release) does.
  if (now - since >= URGENT_FLOOR_MS && live.some((x) => x.kind === "window" && fresh(x) && (!quiet || x.severity === "high"))) return yes("volatility window");
  // The desk's own high wake (open risk: a fill, a stop or a target in reach, a position with no stop) and a wire shock
  // headline are time-bound too: past the floor, quiet hours included.
  if (now - since >= URGENT_FLOOR_MS && live.some((x) => (x.kind === "desk_wake" || x.kind === "wire_shock") && x.severity === "high" && fresh(x))) return yes(live.some((x) => x.kind === "wire_shock" && fresh(x)) ? "wire shock" : "desk wake");
  if (gapOk && live.some((x) => x.severity === "high" && fresh(x))) return yes("high signal");
  if (quiet) return no(batch.length || openTheses ? "quiet hours: only a new high signal wakes" : "nothing to review");
  const from = (x: QueuedSignal) => (x.wokeAt ? Date.parse(x.wokeAt) : Date.parse(x.since ?? x.ts));
  if (gapOk && live.some((x) => carries(x) < MAX_CARRIES && now - from(x) >= cfg.drainMaxAgeMs * 2 ** carries(x))) return yes("drain: a signal waited the maximum age");
  if (gapOk && live.some((x) => !carries(x) && isQuiet(Date.parse(x.ts), cfg))) return yes("quiet hours over: signals held overnight");
  if (now - since >= cfg.idleMs && (waking.length || openTheses)) return yes("idle backstop", true);
  if (!batch.length) return no("nothing to review");
  if (!waking.length) return no("only low signals: they ride with the next wake");
  if (!live.length) return no("only signals on coins cooling down after a stop-out");
  if (!gapOk) return no("woke less than the minimum gap ago");
  if (live.every((x) => carries(x) >= MAX_CARRIES)) return no(`carried ${MAX_CARRIES} times; left to the idle wake`);
  return no("waiting to drain");
}

/** A desk wake's own picture of the book, when the item carries its full payload. */
const deskPicture = (x: QueuedSignal): string | null => {
  const s = x.kind === "desk_wake" ? (x.payload as { detail?: { snapshot?: unknown } | null } | undefined)?.detail?.snapshot : null;
  return typeof s === "string" && s.trim() ? s.trim() : null;
};

/** The batch with the newest desk wakes' full payloads put back, for the snapshot in the wake's text. A store that
 * cannot be read costs the snapshot, never the wake. */
export async function withDeskPicture(kv: Kv, batch: QueuedSignal[]): Promise<QueuedSignal[]> {
  const desk = batch.filter((x) => x.kind === "desk_wake");
  if (!desk.length) return batch;
  const full = new Map((await hydrate(kv, desk).catch(() => desk)).map((x) => [x.id, x]));
  return batch.map((x) => full.get(x.id) ?? x);
}

/** The wake's text: a head line, then one line per item that stands alone (each needs its own answer: orders, thesis
 * breaks, desk events; queue.ts joinsCoinRow) and one per coin row (that coin's signals of the day folded, its kinds
 * named, every id on the line so the routine can ack them), strongest first up to `cap` coin rows; the weaker rows are
 * counted on one line, never the stand-alone items. Then the flags and every id of the batch as JSON (the routine acks
 * what it reviewed, the counted rows included). The routine reads the full items from GET /api/v1/signals?unreviewed=1
 * (byCoin=1 for the same fold). The newest desk wake's snapshot (accounts, positions, stops,
 * orders, prices) goes in whole when the batch carries it (withDeskPicture), so a run that cannot read the API can still
 * review the wake; it is the first thing left out. Past MAX_TEXT the weakest lines are left out and counted. */
export function wakeText(call: Pick<WakeCall, "batch" | "quiet" | "idle" | "reason">, generatedAt: string, cap: number = ATTENTION_CAP): string {
  const tag = (x: QueuedSignal) => {
    const a = x.payload?.event?.alignment;
    return `${a && a !== "none" ? ` (${a} narrative)` : ""}${x.blocked ? " (cooling down)" : ""}`;
  };
  const head = `radar ${generatedAt}: ${call.batch.length} unreviewed signal(s)${call.quiet ? ", quiet hours" : ""}${call.idle ? ", idle check" : ""} (${call.reason})`;
  const json = JSON.stringify({ generatedAt, quiet: call.quiet, idle: call.idle, reason: call.reason, ids: call.batch.map((x) => x.id) });
  const one = (x: QueuedSignal) => `${x.id} · ${x.severity} ${x.kind}${x.coin ? ` ${x.coin}` : ""}${tag(x)}${x.repeats ? ` (+${x.repeats} earlier)` : ""} · ${x.text}`;
  const row = (r: CoinRow) => {
    if (r.parts.length === 1) return one(r.parts[0]!);
    const lead = r.parts[0]!;
    const earlier = r.parts.reduce((n, x) => n + (x.repeats ?? 0), 0);
    return `${r.parts.map((x) => x.id).join(" ")} · ${r.severity} ${r.coin}${tag(lead)}: ${r.kinds.join(" + ")} (${r.parts.length} signals${earlier ? `, +${earlier} earlier` : ""}) · ${lead.text}`;
  };
  const f = foldByCoin(call.batch, cap);
  // Strongest first: severity, the stand-alone items before a coin row of the same severity, then as folded.
  const entries = [...f.own.map((x) => ({ sev: x.severity, line: one(x) })), ...f.rows.map((r) => ({ sev: r.severity, line: row(r) }))].map((e, i) => ({ ...e, i }));
  const lines = entries.sort((a, b) => RANK[b.sev] - RANK[a.sev] || a.i - b.i).map((e) => e.line);
  const overLine = f.overCap ? `${f.overCap} weaker over cap (${f.over.map((r) => r.coin).join(", ")}): GET /api/v1/signals?unreviewed=1&byCoin=1` : "";
  const pic = call.batch.map((x) => ({ id: x.id, ts: x.ts, text: deskPicture(x) })).filter((x) => x.text).sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts))[0];
  if (pic) {
    const t = `${head}\n${lines.join("\n")}${overLine ? `\n${overLine}` : ""}\n\nDesk snapshot of ${pic.id}:\n${pic.text}\n\n${json}`;
    if (t.length <= MAX_TEXT) return t;
  }
  for (let n = lines.length; n >= 0; n--) {
    const more = lines.length - n;
    const t = `${head}\n${lines.slice(0, n).join("\n")}${more ? `\n+${more} more in GET /api/v1/signals?unreviewed=1` : ""}${overLine ? `\n${overLine}` : ""}\n\n${json}`;
    if (t.length <= MAX_TEXT) return t;
  }
  return head.slice(0, MAX_TEXT);
}

/** POSTs text to the routine's fire endpoint, once (never retried). `result` is "sent", "timed out (...)" (no answer in
 * 15 s: it may well have started a session), "failed (...)" (refused, or never reached) or "skipped (...)". */
export async function fireText(text: string, env: Env, f: Fetch = fetch): Promise<{ result: string; sessionUrl: string | null }> {
  const { url, token } = routineTarget(env);
  const no = (result: string) => ({ result, sessionUrl: null });
  if (!token) return no("skipped (CLAUDE_ROUTINE_TOKEN not set)");
  try {
    const r = await f(url, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "anthropic-beta": ROUTINE_BETA, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({ text: text.slice(0, MAX_TEXT) }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!r.ok) return no(`failed (${r.status} ${(await r.text().catch(() => "")).slice(0, 200)})`.replace(/ \)$/, ")"));
    const j = (await r.json().catch(() => null)) as { claude_code_session_url?: unknown } | null;
    const at = j?.claude_code_session_url;
    return { result: "sent", sessionUrl: typeof at === "string" && at.startsWith("https://claude.ai/") ? at : null };
  } catch (e) {
    if (e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError")) return no(`timed out (${e.message})`);
    return no(`failed (${e instanceof Error ? e.message : String(e)})`);
  }
}
export const postRoutine = async (text: string, env: Env, f: Fetch = fetch): Promise<string> => (await fireText(text, env, f)).result;

/** Whether a routine call may have started a session: sent, or timed out waiting for the answer. A wake is counted
 * (and kept on the queue) unless it definitely did not go. */
export const routineWent = (result: string) => result.startsWith("sent") || result.startsWith("timed out");

/** A refusal that the next tick will get again: the routine is paused, or the token or the routine is gone (401, 403,
 * 404). Retrying it every tick rewrote the whole signal queue twice a tick (the wake recorded, then taken back), which
 * was most of the store's bandwidth while the routine sat paused. A 5xx, a 429 or a timeout is not one of these. */
export function routineRefusedForGood(result: string): string | null {
  const m = /^failed \((\d{3})\b/.exec(result);
  if (!m) return null;
  const status = Number(m[1]);
  if (status === 400 && /routine_paused|routine is paused/i.test(result)) return "paused";
  if (status === 401 || status === 403) return "token refused";
  if (status === 404) return "routine not found";
  return null;
}

/** Sends the wake. No fallback: a wake that did not go leaves its items unreviewed on the queue (the desk rolls the
 * carry back), and the next tick wakes again by the same policy. */
export async function wake(call: WakeCall, generatedAt: string, env: Env, f: Fetch = fetch, cap: number = ATTENTION_CAP): Promise<{ routine: string }> {
  return { routine: await postRoutine(wakeText(call, generatedAt, cap), env, f) };
}
