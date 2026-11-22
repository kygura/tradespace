// Between the hourly routine runs, an urgent event wakes the interpretation layer at once: one POST to a Claude
// routine's API trigger (the same endpoint src/routine.ts fires), and optionally an ntfy push with the bare facts.
// Never during quiet hours (the hourly routine picks the events up from the feed when they end), never more than once
// per RADAR_WAKE_MIN_GAP_MIN, never retried (a retry starts a second session). Off until the URL and token are set.
import type { Fetch } from "../http.ts";
import { notify } from "../notify.ts";
import { MAX_TEXT, ROUTINE_BETA } from "../routine.ts";
import type { WakeOverride } from "./config.ts";
import type { CoinSnapshot, RadarEvent, Severity } from "./types.ts";

type Env = Record<string, string | undefined>;

export type WakeConfig = { minSeverity: Severity; quiet: { from: number; to: number } | null; tz: string; minGapMs: number };

const RANK: Record<Severity, number> = { low: 0, medium: 1, high: 2 };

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
  const at = events.filter((e) => RANK[e.severity] >= RANK[cfg.minSeverity]);
  if (!at.length) return { wake: [], reason: `nothing at ${cfg.minSeverity} or above` };
  const due = at.filter((e) => !e.blockedBy?.length);
  if (!due.length) return { wake: [], reason: "coin cooling down after a stop-out" };
  if (isQuiet(now, cfg)) return { wake: [], reason: "quiet hours" };
  if (lastWake != null && now - lastWake < cfg.minGapMs) return { wake: [], reason: "woke less than the minimum gap ago" };
  return { wake: due, reason: "due" };
}

export function wakeText(events: RadarEvent[], coins: Record<string, CoinSnapshot>, generatedAt: string): string {
  const head = `radar ${generatedAt}: ${events.map((e) => `${e.severity} ${e.kind} ${e.coin}`).join(", ")}`;
  const body = { generatedAt, feed: "radar-data:radar/latest.json", events, coins: Object.fromEntries([...new Set(events.map((e) => e.coin))].map((c) => [c, coins[c]])) };
  for (const b of [body, { ...body, coins: {} }]) {
    const t = `${head}\n\n${JSON.stringify(b)}`;
    if (t.length <= MAX_TEXT) return t;
  }
  return head.slice(0, MAX_TEXT);
}

export async function wake(events: RadarEvent[], coins: Record<string, CoinSnapshot>, generatedAt: string, env: Env, f: Fetch = fetch): Promise<{ routine: string; ntfy: string }> {
  const url = env.RADAR_ROUTINE_URL?.trim();
  const token = env.RADAR_ROUTINE_TOKEN?.trim();
  let routine = "skipped (RADAR_ROUTINE_URL or RADAR_ROUTINE_TOKEN not set)";
  if (url && token) {
    try {
      const r = await f(url, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "anthropic-beta": ROUTINE_BETA, "anthropic-version": "2023-06-01", "content-type": "application/json" },
        body: JSON.stringify({ text: wakeText(events, coins, generatedAt) }),
        signal: AbortSignal.timeout(15_000),
      });
      routine = r.ok ? "sent" : `failed (${r.status})`;
    } catch (e) {
      routine = `failed (${e instanceof Error ? e.message : String(e)})`;
    }
  }
  // One soft notice per wake (calm-desk spec §4): default priority, no tags, facts only.
  const ntfy = await notify(`Radar: ${events.map((e) => `${e.coin} ${e.kind}`).join(", ")}`, events.map((e) => e.text).join("\n"), env, f, { priority: "3", tags: "" });
  return { routine, ntfy };
}
