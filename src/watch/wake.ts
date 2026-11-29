// The interpretation layer's wake: one POST to the "tradespace events" routine's API trigger (the same routine and token
// the scan fires, src/routine.ts), and an ntfy push with the bare facts only when that wake did not go (the routine's summary is the push). Every fired signal waits in the
// queue (src/watch/queue.ts) until the routine acks it; a wake carries the whole unreviewed batch. queueWake (pure)
// decides each tick: a new high signal once the minimum gap has passed, a signal left waiting RADAR_DRAIN_MAX_AGE_MIN
// (doubled per wake that already carried it, three carries at most), what quiet hours held, or no wake for
// RADAR_IDLE_WAKE_H with anything to review. In quiet hours only a new high signal wakes (the routine's final message is
// the phone push, and he places orders overnight with stops set); the rest waits for the first tick after. Never
// retried inside a tick (a retry starts a second session): the next tick decides again from the queue. Off until
// CLAUDE_ROUTINE_TOKEN is set (the old RADAR_ROUTINE_TOKEN is still read as a fallback until Fly's secrets are renamed).
import type { Fetch } from "../http.ts";
import { notify } from "../notify.ts";
import { MAX_TEXT, ROUTINE_BETA } from "../routine.ts";
import type { WakeOverride } from "./config.ts";
import type { QueuedSignal } from "./queue.ts";
import type { RadarEvent, Severity } from "./types.ts";

type Env = Record<string, string | undefined>;

/** `minSeverity`: the lowest severity queued (and so reviewed); `high` signals wake as soon as the gap allows. */
export type WakeConfig = { minSeverity: Severity; quiet: { from: number; to: number } | null; tz: string; minGapMs: number; drainMaxAgeMs: number; idleMs: number };

const RANK: Record<Severity, number> = { low: 0, medium: 1, high: 2 };

/** The "tradespace events" routine (docs/routine.md). CLAUDE_ROUTINE_URL overrides it. */
export const DEFAULT_ROUTINE_URL = "https://api.anthropic.com/v1/claude_code/routines/trig_01XYmgZ4MZWToa4JgpNrBtFn/fire";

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

/** Wakes that may carry one unacked signal before it is left to the idle wake. */
export const MAX_CARRIES = 3;

/**
 * Whether this tick wakes the routine, from the queue alone. Pure. `items` is the queue (newest first); the batch is
 * every unreviewed item, highest severity first. Blocked items (a coin cooling down after a stop-out) and `low` ones (the
 * breadth sweep's, src/watch/breadth.ts) ride along but never trigger, not even the idle wake.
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
  if (gapOk && live.some((x) => x.severity === "high" && !carries(x) && Date.parse(x.ts) > since)) return yes("high signal");
  if (quiet) return no(batch.length || openTheses ? "quiet hours: only a new high signal wakes" : "nothing to review");
  const from = (x: QueuedSignal) => (x.wokeAt ? Date.parse(x.wokeAt) : Date.parse(x.ts));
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

/** One summary line per signal, ids included, then the flags and ids as JSON. The routine reads the full items from
 * GET /api/v1/signals?unreviewed=1; past MAX_TEXT the oldest lines are left out and counted. */
export function wakeText(call: Pick<WakeCall, "batch" | "quiet" | "idle" | "reason">, generatedAt: string): string {
  const tag = (x: QueuedSignal) => {
    const a = x.payload?.event?.alignment;
    return `${a && a !== "none" ? ` (${a} narrative)` : ""}${x.blocked ? " (cooling down)" : ""}`;
  };
  const head = `radar ${generatedAt}: ${call.batch.length} unreviewed signal(s)${call.quiet ? ", quiet hours" : ""}${call.idle ? ", idle check" : ""} (${call.reason})`;
  const json = JSON.stringify({ generatedAt, quiet: call.quiet, idle: call.idle, reason: call.reason, ids: call.batch.map((x) => x.id) });
  const lines = call.batch.map((x) => `${x.id} · ${x.severity} ${x.kind} ${x.coin}${tag(x)} · ${x.text}`);
  for (let n = lines.length; n >= 0; n--) {
    const more = lines.length - n;
    const t = `${head}\n${lines.slice(0, n).join("\n")}${more ? `\n+${more} more in GET /api/v1/signals?unreviewed=1` : ""}\n\n${json}`;
    if (t.length <= MAX_TEXT) return t;
  }
  return head.slice(0, MAX_TEXT);
}

/** POSTs text to the routine's fire endpoint, once (never retried). Returns "sent", "timed out (...)" (no answer in
 * 15 s: it may well have started a session), "failed (...)" (refused, or never reached) or "skipped (...)". */
export async function postRoutine(text: string, env: Env, f: Fetch = fetch): Promise<string> {
  const { url, token } = routineTarget(env);
  if (!token) return "skipped (CLAUDE_ROUTINE_TOKEN not set)";
  try {
    const r = await f(url, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "anthropic-beta": ROUTINE_BETA, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({ text: text.slice(0, MAX_TEXT) }),
      signal: AbortSignal.timeout(15_000),
    });
    if (r.ok) return "sent";
    return `failed (${r.status} ${(await r.text().catch(() => "")).slice(0, 200)})`.replace(/ \)$/, ")");
  } catch (e) {
    if (e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError")) return `timed out (${e.message})`;
    return `failed (${e instanceof Error ? e.message : String(e)})`;
  }
}

/** Whether a routine call may have started a session: sent, or timed out waiting for the answer. A wake is counted
 * (and kept on the queue) unless it definitely did not go. */
export const routineWent = (result: string) => result === "sent" || result.startsWith("timed out");

export async function wake(call: WakeCall, generatedAt: string, env: Env, f: Fetch = fetch): Promise<{ routine: string; ntfy: string }> {
  const routine = await postRoutine(wakeText(call, generatedAt), env, f);
  // The routine's summary is the phone push for a wake it took. ntfy is only the fallback when the wake did not go: one
  // soft notice (calm-desk spec §4), default priority, no tags, facts only, none in quiet hours.
  const top = call.batch.slice(0, 6);
  const ntfy = routineWent(routine)
    ? "skipped (the routine's summary is the push)"
    : call.quiet || !call.batch.length
    ? "skipped (quiet hours or idle check)"
    : await notify(`Radar: ${top.map((x) => `${x.coin} ${x.kind}`).join(", ")}${call.batch.length > top.length ? ` +${call.batch.length - top.length}` : ""}`, top.map((x) => x.text).join("\n"), env, f, { priority: "3", tags: "" });
  return { routine, ntfy };
}
