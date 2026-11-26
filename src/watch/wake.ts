// A fired signal wakes the interpretation layer at once: one POST to the "tradespace events" routine's API trigger
// (the same routine and token the scan fires, src/routine.ts), and optionally an ntfy push with the bare facts.
// Never during quiet hours, never more than once per RADAR_WAKE_MIN_GAP_MIN, never retried (a retry starts a second
// session). Off until CLAUDE_ROUTINE_TOKEN is set (the same name and token as the scan's; the old RADAR_ROUTINE_TOKEN
// is still read as a fallback until Fly's secrets are renamed).
import type { Fetch } from "../http.ts";
import { notify } from "../notify.ts";
import { MAX_TEXT, ROUTINE_BETA } from "../routine.ts";
import type { WakeOverride } from "./config.ts";
import type { CoinSnapshot, RadarEvent, Severity } from "./types.ts";

type Env = Record<string, string | undefined>;

export type WakeConfig = { minSeverity: Severity; quiet: { from: number; to: number } | null; tz: string; minGapMs: number };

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
  const gap = over.minGapMin ?? Number(env.RADAR_WAKE_MIN_GAP_MIN ?? 30);
  return {
    minSeverity: sev && sev in RANK ? sev : "high",
    quiet: m ? { from: +m[1]! * 60 + +m[2]!, to: +m[3]! * 60 + +m[4]! } : null,
    tz: env.RADAR_TZ?.trim() || "Atlantic/Canary",
    minGapMs: Math.max(0, gap || 0) * 60_000,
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

/** The events this tick should wake on, or a reason it won't. Pure. */
export function wakeDecision(events: RadarEvent[], now: number, lastWake: number | undefined, cfg: WakeConfig): { wake: RadarEvent[]; reason: string } {
  const at = atOrAbove(events, cfg.minSeverity);
  if (!at.length) return { wake: [], reason: `nothing at ${cfg.minSeverity} or above` };
  const due = at.filter((e) => !e.blockedBy?.length);
  if (!due.length) return { wake: [], reason: "coin cooling down after a stop-out" };
  if (isQuiet(now, cfg)) return { wake: [], reason: "quiet hours" };
  if (lastWake != null && now - lastWake < cfg.minGapMs) return { wake: [], reason: "woke less than the minimum gap ago" };
  return { wake: due, reason: "due" };
}

export function wakeText(events: RadarEvent[], coins: Record<string, CoinSnapshot>, generatedAt: string, files: string[] = []): string {
  const tag = (e: RadarEvent) => (e.alignment && e.alignment !== "none" ? ` (${e.alignment} narrative)` : "");
  const head = `radar ${generatedAt}: ${events.map((e) => `${e.severity} ${e.kind} ${e.coin}${tag(e)}`).join(", ")}${files.length ? `\nfiles: ${files.join(", ")}` : ""}`;
  const body = { generatedAt, events, coins: Object.fromEntries([...new Set(events.map((e) => e.coin))].map((c) => [c, coins[c]])) };
  for (const b of [body, { ...body, coins: {} }]) {
    const t = `${head}\n\n${JSON.stringify(b)}`;
    if (t.length <= MAX_TEXT) return t;
  }
  return head.slice(0, MAX_TEXT);
}

/** POSTs text to the routine's fire endpoint, once (never retried). Returns "sent", "failed (...)" or "skipped (...)". */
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
    return `failed (${e instanceof Error ? e.message : String(e)})`;
  }
}

export async function wake(events: RadarEvent[], coins: Record<string, CoinSnapshot>, generatedAt: string, env: Env, f: Fetch = fetch, files: string[] = []): Promise<{ routine: string; ntfy: string }> {
  const routine = await postRoutine(wakeText(events, coins, generatedAt, files), env, f);
  // One soft notice per wake (calm-desk spec §4): default priority, no tags, facts only.
  const ntfy = await notify(`Radar: ${events.map((e) => `${e.coin} ${e.kind}`).join(", ")}`, events.map((e) => e.text).join("\n"), env, f, { priority: "3", tags: "" });
  return { routine, ntfy };
}
