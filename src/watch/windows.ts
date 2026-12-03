// The watch's volatility-window items: a desk event of kind "window" queued when a session window or a scheduled
// release is about to start or has just passed, so the routine wakes to review before the move rather than after it
// (src/intel/windows.ts holds the vocabulary, docs/sessions.md the measured effect behind the defaults). Pure: the
// watch tick hands in the time, the calendar and which items it already sent.
//
//   session edge  one item at the start of its window (T-15m by default), for the edges in `sessions`
//   event         one item at the start of its heightened window (T-60m for a high release) and one when its blackout
//                 ends (T+15m), for the impacts in `events`
//
// Session items are medium and are not queued in quiet hours (nobody acts on a session open at 01:00 Canary); release
// items are high and wake in quiet hours too. queueWake (wake.ts) wakes on a fresh window item past URGENT_FLOOR_MS,
// without waiting out RADAR_WAKE_MIN_GAP_MIN: a window is time-bound.
import { EVENT_WINDOWS, eventText, IMPACTS, type CalEvent, type Impact } from "../intel/events.ts";
import { rel, sessionEdges, WINDOW, type WindowCfg } from "../intel/sessions.ts";
import { windowsNow, type OutlierInput } from "../intel/windows.ts";
import { deskItem, type QueuedSignal } from "./queue.ts";

const MIN = 60_000;

export type WindowWake = {
  /** Session edge ids ("nyse-open") whose window start queues an item. [] turns session items off. */
  sessions: string[];
  /** Release impacts that queue items. [] turns them off. */
  events: Impact[];
  /** An item is queued only while its moment is less than this old (a tick that missed it does not queue it late). */
  graceMin: number;
};

/** The edges the 2026-05..12 measurement put clearly above weekday off-window hours on range and volume (US cash
 * open, the London/Frankfurt close, CME's Sunday open) and high-impact releases. docs/sessions.md. */
export const DEFAULT_WINDOW_WAKE: WindowWake = { sessions: ["nyse-open", "london-close", "cme-open"], events: ["high"], graceMin: 10 };

export function parseWindowWake(raw: unknown, dropped: string[] = []): Partial<WindowWake> {
  const r = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
  if (!r) return {};
  const out: Partial<WindowWake> = {};
  if ("sessions" in r) {
    if (Array.isArray(r.sessions) && r.sessions.every((x) => typeof x === "string" && /^[a-z]+-(open|close)$/.test(x))) out.sessions = r.sessions as string[];
    else dropped.push("wake.windows.sessions");
  }
  if ("events" in r) {
    if (Array.isArray(r.events) && r.events.every((x) => IMPACTS.includes(x as Impact))) out.events = r.events as Impact[];
    else dropped.push("wake.windows.events");
  }
  if ("graceMin" in r) {
    if (typeof r.graceMin === "number" && r.graceMin >= 1 && r.graceMin <= 60) out.graceMin = r.graceMin;
    else dropped.push("wake.windows.graceMin");
  }
  return out;
}

export type WindowMoment = { key: string; at: number; severity: "medium" | "high"; text: string };

/** The window moments due at `now`: at or before it, within the grace. */
export function dueWindows(now: number, events: CalEvent[], cfg: WindowWake = DEFAULT_WINDOW_WAKE, w: WindowCfg = WINDOW): WindowMoment[] {
  const grace = cfg.graceMin * MIN;
  const due = (at: number) => at <= now && now - at < grace;
  const out: WindowMoment[] = [];
  const ids = new Set(cfg.sessions);
  for (const e of sessionEdges(now - grace - 2 * 60 * MIN, now + 2 * 60 * MIN)) {
    const at = e.t - w.beforeMin * MIN;
    if (!ids.has(e.id) || !due(at)) continue;
    out.push({ key: `${e.key}|pre`, at, severity: "medium", text: `session window: ${e.label} ${rel(e.t, now)} (window to ${new Date(e.t + w.afterMin * MIN).toISOString().slice(11, 16)}Z)` });
  }
  for (const e of events) {
    if (!cfg.events.includes(e.impact)) continue;
    const W = EVENT_WINDOWS[e.impact];
    const pre = e.t - W.heightened.before * MIN;
    const blackout = W.blackout.before > 0 || W.blackout.after > 0;
    if (due(pre)) out.push({ key: `${e.id}|pre`, at: pre, severity: e.impact === "high" ? "high" : "medium", text: `event window: ${eventText(e, now)}${blackout ? `; manual-entry blackout ${W.blackout.before}m before to ${W.blackout.after}m after` : ""}` });
    const post = e.t + (blackout ? W.blackout.after : 10) * MIN;
    if (due(post)) out.push({ key: `${e.id}|post`, at: post, severity: e.impact === "high" ? "high" : "medium", text: `event window: ${eventText(e, now)}, ${blackout ? "blackout over" : "react"}: review the print's move` });
  }
  return out;
}

/** The queue items for this tick's due moments, skipping keys in `sent` (the caller adds the returned keys). Session
 * items are dropped in quiet hours. The detail carries the full windows read (what comes next included). */
export function windowItems(now: number, events: CalEvent[], opts: { cfg?: WindowWake; quiet?: boolean; sent?: ReadonlySet<string>; signals?: OutlierInput[] } = {}): { items: QueuedSignal[]; keys: string[] } {
  const moments = dueWindows(now, events, opts.cfg).filter((m) => !opts.sent?.has(m.key) && !(opts.quiet && m.severity !== "high"));
  if (!moments.length) return { items: [], keys: [] };
  const at = new Date(now).toISOString();
  const detail = windowsNow(now, { events, signals: opts.signals });
  const items = moments.map((m) => deskItem({ kind: "window", severity: m.severity, coin: "", text: m.text, at, detail: { key: m.key, lines: detail.lines, state: detail.state, blackout: detail.blackout }, id: `window|${m.key}` }));
  return { items, keys: moments.map((m) => m.key) };
}
