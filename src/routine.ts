// Claude routine trigger: the scan decides when, the routine decides what it means.
//
// Code is the trigger. After each run, routineEvents() picks out the moments worth a model's attention by fixed rules
// (a fresh idea above a score, an order sent or failed, the executor halted) and fireRoutine() posts them to a Claude
// routine's API trigger. The routine (its prompt lives on claude.ai) does the judgment work: reads the news around the
// coin, checks the idea against the thesis and the desk note, writes back. Nothing fires when nothing qualifies, so a
// quiet market costs no runs.
//
// Off unless CLAUDE_ROUTINE_URL and CLAUDE_ROUTINE_TOKEN are both set. No filesystem access, so it runs anywhere the
// scan does.
import type { Fetch } from "./http.ts";
import type { Decision } from "./exec/types.ts";
import type { Idea, Report } from "./types.ts";

type Env = Record<string, string | undefined>;

export type RoutineEvent =
  /** `asked`: sent from the desk's button, not by the rules, so score and repeat were not checked. */
  | { kind: "idea"; coin: string; side: Idea["side"]; setup: Idea["setup"]; score: number; rr: number; idea: Idea; asked?: true }
  | { kind: "order_placed" | "order_failed" | "order_proposed"; coin: string; side: Decision["side"]; setup: string; decision: Decision }
  | { kind: "executor_halted"; reason: string };

export type RoutineConfig = {
  /** A fresh idea fires the routine at or above this score. */
  minScore: number;
  /** At most this many events per run, highest priority first. */
  maxEvents: number;
};

export const DEFAULT_ROUTINE: RoutineConfig = { minScore: 4, maxEvents: 5 };

/** Beta header the routine fire endpoint requires. */
export const ROUTINE_BETA = "experimental-cc-routine-2026-04-01";
/** The trigger's text field is capped; stay well under it. */
export const MAX_TEXT = 60_000;

export function routineConfigFromEnv(env: Env): RoutineConfig {
  const num = (v: string | undefined, d: number) => {
    const n = Number(v);
    return v?.trim() && Number.isFinite(n) && n >= 0 ? n : d;
  };
  return {
    minScore: num(env.ROUTINE_MIN_SCORE, DEFAULT_ROUTINE.minScore),
    maxEvents: Math.max(1, Math.floor(num(env.ROUTINE_MAX_EVENTS, DEFAULT_ROUTINE.maxEvents))),
  };
}

/** What the routine needs from a run: a full Report, or the slimmer row the desk's feed keeps. */
export type RoutineReport = Pick<Report, "generatedAt" | "ideas"> & { features: Record<string, unknown>; execution?: Report["execution"] | null; regime?: unknown };

/** The run's events, by fixed rules only. Same report in, same events out. Executor events (an order sent, failed or
 * waiting for approval, a halt) are pushed by ntfy (src/exec/format.ts, executionAlert), so they only ride along when
 * a fresh idea wakes the routine: a wake for them alone would be a second phone push for the same event. */
export function routineEvents(report: RoutineReport, cfg: RoutineConfig = DEFAULT_ROUTINE): RoutineEvent[] {
  const out: RoutineEvent[] = [];
  const ex = report.execution;
  // Fresh ideas over the bar. `repeat` already holds back anything sent in the last 12h at a similar entry.
  const ideas = report.ideas.filter((i) => !i.repeat && i.score >= cfg.minScore).sort((a, b) => b.score - a.score);
  if (!ideas.length) return out;
  // Money moved or should have: these come first.
  if (ex?.halted) out.push({ kind: "executor_halted", reason: ex.halted });
  for (const d of ex?.decisions ?? []) {
    if (d.status === "placed" || d.status === "failed" || d.status === "proposed")
      out.push({ kind: d.status === "placed" ? "order_placed" : d.status === "proposed" ? "order_proposed" : "order_failed", coin: d.coin, side: d.side, setup: d.setup, decision: d });
  }
  for (const i of ideas) out.push({ kind: "idea", coin: i.coin, side: i.side, setup: i.setup, score: i.score, rr: i.rr, idea: i });
  return out.slice(0, cfg.maxEvents);
}

/** The text the routine receives: a one-line header it can route on, then the events and their context as JSON. */
export function routineText(report: RoutineReport, events: RoutineEvent[]): string {
  const head = `tradespace ${report.generatedAt}: ${events.map(label).join(", ")}`;
  const coins = [...new Set(events.flatMap((e) => ("coin" in e ? [e.coin] : [])))];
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

function label(e: RoutineEvent): string {
  switch (e.kind) {
    case "idea":
      return `${e.asked ? "asked" : "idea"} ${e.coin} ${e.side} score ${e.score.toFixed(1)}`;
    case "order_placed":
      return `placed ${e.coin} ${e.side}`;
    case "order_failed":
      return `FAILED ${e.coin} ${e.side}`;
    case "order_proposed":
      return `awaiting approval ${e.coin} ${e.side}`;
    case "executor_halted":
      return "executor halted";
  }
}

export type FireResult = { status: "skipped" | "sent" | "failed"; detail: string; sessionUrl?: string };

/** One idea, asked about from the desk: the rules' score and repeat checks don't apply. */
export function askedEvent(idea: Idea): RoutineEvent {
  return { kind: "idea", coin: idea.coin, side: idea.side, setup: idea.setup, score: idea.score, rr: idea.rr, idea, asked: true };
}

export const routineEnabled = (env: Env) => !!(env.CLAUDE_ROUTINE_URL?.trim() && env.CLAUDE_ROUTINE_TOKEN?.trim());

/** POST the events to the routine's API trigger. Never throws: the scan's own output matters more than the relay.
 * `events` defaults to the run's events by the fixed rules. */
export async function fireRoutine(report: RoutineReport, env: Env, fetchFn: Fetch = fetch, events = routineEvents(report, routineConfigFromEnv(env))): Promise<FireResult> {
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

/** The ideas a sent routine wake carried: its summary is their phone push, so ntfy leaves them out (src/format.ts,
 * alertText). Nothing is covered unless the fire was sent; ntfy is then the fallback for every fresh idea. */
export function routineCovered(report: RoutineReport, env: Env, res: FireResult): Set<Idea> {
  if (res.status !== "sent") return new Set();
  return new Set(routineEvents(report, routineConfigFromEnv(env)).flatMap((e) => (e.kind === "idea" ? [e.idea] : [])));
}
