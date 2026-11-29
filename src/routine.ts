// Claude routine: the scan's part, and the desk's Ask button.
//
// The scan never wakes the routine itself. After each run, scanItems() turns what the owner should hear into signal
// queue items by fixed rules (src/watch/queue.ts, DESK_KINDS): a fresh idea at or above ROUTINE_MIN_SCORE (high), a
// fresh idea below it (low: it rides with the next wake, never wakes alone), and the executor's orders, approvals and
// halts (src/exec/format.ts, executionItems). The watch's wake policy (src/watch/wake.ts) then wakes the "tradespace
// events" routine with the whole unreviewed batch: one wake path, and the routine's summary is the one phone push.
//
// fireRoutine() stays for the desk's Ask button (POST /api/routine): one idea the owner asked about, fired at once.
// Off unless CLAUDE_ROUTINE_URL and CLAUDE_ROUTINE_TOKEN are both set. No filesystem access, so it runs anywhere.
import type { Fetch } from "./http.ts";
import { executionItems } from "./exec/format.ts";
import { ideaAlert } from "./format.ts";
import type { Idea, Report } from "./types.ts";
import { deskItem, type QueuedSignal } from "./watch/queue.ts";

type Env = Record<string, string | undefined>;

/** An idea asked about from the desk's button: score and repeat were not checked. */
export type RoutineEvent = { kind: "idea"; coin: string; side: Idea["side"]; setup: Idea["setup"]; score: number; rr: number; idea: Idea; asked?: true };

export type RoutineConfig = {
  /** A fresh idea at or above this score is a high `idea` item; below it, a low `idea_below_bar` item. */
  minScore: number;
};

export const DEFAULT_ROUTINE: RoutineConfig = { minScore: 4 };

/** Beta header the routine fire endpoint requires. */
export const ROUTINE_BETA = "experimental-cc-routine-2026-04-01";
/** The trigger's text field is capped; stay well under it. */
export const MAX_TEXT = 60_000;

export function routineConfigFromEnv(env: Env): RoutineConfig {
  const n = Number(env.ROUTINE_MIN_SCORE);
  return { minScore: env.ROUTINE_MIN_SCORE?.trim() && Number.isFinite(n) && n >= 0 ? n : DEFAULT_ROUTINE.minScore };
}

/** What the routine needs from a run: a full Report, or the slimmer row the desk's feed keeps. */
export type RoutineReport = Pick<Report, "generatedAt" | "ideas"> & { features: Record<string, unknown>; execution?: Report["execution"] | null; regime?: unknown };

/** The run's queue items, by fixed rules only. Same report in, same items out. Repeats (`repeat`: sent in the last
 * 12h at a similar entry) are left out. Each idea carries its coin's features, the regime and the executor's decision
 * on it (a dry run's "would send" included). */
export function scanItems(report: RoutineReport, cfg: RoutineConfig = DEFAULT_ROUTINE): QueuedSignal[] {
  const at = report.generatedAt;
  const ex = report.execution;
  const out: QueuedSignal[] = ex ? executionItems(ex, ex.at || at) : [];
  for (const i of report.ideas.filter((x) => !x.repeat).sort((a, b) => b.score - a.score)) {
    const above = i.score >= cfg.minScore;
    const decision = ex?.decisions.find((d) => d.coin === i.coin && d.side === i.side) ?? null;
    out.push(
      deskItem({
        id: `${at.replace(/[-:]/g, "").slice(0, 15)}-${i.coin.replace(/[^A-Za-z0-9]/g, "")}-${above ? "idea" : "idea_below_bar"}-${i.side}`,
        kind: above ? "idea" : "idea_below_bar",
        severity: above ? "high" : "low",
        coin: i.coin,
        at,
        text: ideaAlert(i),
        detail: { idea: i, features: report.features[i.coin] ?? null, regime: report.regime ?? null, decision },
      }),
    );
  }
  return out;
}

/** The text the routine receives: a one-line header it can route on, then the events and their context as JSON. */
export function routineText(report: RoutineReport, events: RoutineEvent[]): string {
  const head = `tradespace ${report.generatedAt}: ${events.map(label).join(", ")}`;
  const coins = [...new Set(events.map((e) => e.coin))];
  const body = {
    generatedAt: report.generatedAt,
    events,
    regime: report.regime ?? null,
    features: Object.fromEntries(coins.filter((c) => report.features[c]).map((c) => [c, report.features[c]])),
    execution: report.execution ? { mode: report.execution.mode, modeReason: report.execution.modeReason, account: report.execution.account ?? null } : null,
  };
  // Too big: drop the context, then the event bodies. The header alone always fits and is still valid to act on.
  for (const b of [body, { ...body, features: {}, regime: null }]) {
    const text = `${head}\n\n${JSON.stringify(b)}`;
    if (text.length <= MAX_TEXT) return text;
  }
  return head.slice(0, MAX_TEXT);
}

const label = (e: RoutineEvent) => `${e.asked ? "asked" : "idea"} ${e.coin} ${e.side} score ${e.score.toFixed(1)}`;

export type FireResult = { status: "skipped" | "sent" | "failed"; detail: string; sessionUrl?: string };

/** One idea, asked about from the desk: the rules' score and repeat checks don't apply. */
export function askedEvent(idea: Idea): RoutineEvent {
  return { kind: "idea", coin: idea.coin, side: idea.side, setup: idea.setup, score: idea.score, rr: idea.rr, idea, asked: true };
}

export const routineEnabled = (env: Env) => !!(env.CLAUDE_ROUTINE_URL?.trim() && env.CLAUDE_ROUTINE_TOKEN?.trim());

/** POST the events to the routine's API trigger. Never throws. */
export async function fireRoutine(report: RoutineReport, env: Env, fetchFn: Fetch, events: RoutineEvent[]): Promise<FireResult> {
  const url = env.CLAUDE_ROUTINE_URL?.trim();
  const token = env.CLAUDE_ROUTINE_TOKEN?.trim();
  if (!url || !token) return { status: "skipped", detail: "CLAUDE_ROUTINE_URL or CLAUDE_ROUTINE_TOKEN not set" };
  if (!events.length) return { status: "skipped", detail: "no event this run" };
  try {
    const r = await fetchFn(url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "anthropic-beta": ROUTINE_BETA,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
      },
      body: JSON.stringify({ text: routineText(report, events) }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!r.ok) return { status: "failed", detail: `${r.status} ${(await r.text().catch(() => "")).slice(0, 200)}` };
    const j = (await r.json().catch(() => ({}))) as { claude_code_session_url?: string };
    return { status: "sent", detail: `${events.length} event(s): ${events.map(label).join(", ")}`, sessionUrl: j.claude_code_session_url };
  } catch (e) {
    return { status: "failed", detail: e instanceof Error ? e.message : String(e) };
  }
}
