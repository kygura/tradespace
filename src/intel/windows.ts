// Volatility windows: one vocabulary for the three things that make crypto move out of turn.
//   session  an open or close of a major market (src/intel/sessions.ts), from 15m before to 60m after
//   event    a scheduled release (src/intel/events.ts): a heightened window per impact, a blackout for the high ones
//   outlier  what the watch already measures (src/watch/triggers.ts): a move of several sigma (move_2sigma, the robust
//            z of the last 15m or 1h return), a one-sided liquidation flush (liq_burst) or an OI collapse (oi_drop);
//            a window opens when the signal fires and runs OUTLIER_AFTER_MIN after it
// The watch's wake, the desk's prompt and risk gate, the research context and the agent API all read this one shape.
// Pure: the caller hands in the calendar and the recent signals.
import { eventState, type CalEvent, type EventState, type EventWindowCfg, type Impact } from "./events.ts";
import { clockLines, rel, sessionClock, type SessionClock, type WindowCfg } from "./sessions.ts";

const MIN = 60_000;

/** The watch's signal kinds that count as outliers, and what each stands for. */
export const OUTLIER_KINDS = { move_2sigma: "sigma move", liq_burst: "liquidation flush", oi_drop: "OI shock" } as const;
export type OutlierKind = keyof typeof OUTLIER_KINDS;
export const isOutlierKind = (k: string): k is OutlierKind => k in OUTLIER_KINDS;
/** How long an outlier keeps its window open. */
export const OUTLIER_AFTER_MIN = 60;

export type VolWindowKind = "session" | "event" | "outlier";
export type VolWindow = {
  kind: VolWindowKind;
  /** Stable for one occurrence: "nyse-open|2026-12-03T14:30Z", "cpi-2026-12-10", "BTC|move_2sigma|2026-12-03T05:20Z". */
  key: string;
  label: string;
  /** The edge, the release or the signal, UTC ms. */
  at: number;
  from: number;
  to: number;
  phase: "pre" | "post";
  impact?: Impact;
  coin?: string;
  severity?: string;
  /** Inside a high-impact event's blackout on new manual entries. */
  blackout?: boolean;
  text: string;
};

/** The fields of a watch signal (RadarEvent or queue item) this reads. */
export type OutlierInput = { kind: string; coin: string; t?: string; ts?: string; severity: string; text: string };

export function outlierWindows(signals: OutlierInput[], now: number, afterMin = OUTLIER_AFTER_MIN): VolWindow[] {
  const out: VolWindow[] = [];
  for (const s of signals) {
    if (!isOutlierKind(s.kind)) continue;
    const at = Date.parse(s.t ?? s.ts ?? "");
    if (!Number.isFinite(at) || now < at || now >= at + afterMin * MIN) continue;
    out.push({ kind: "outlier", key: `${s.coin}|${s.kind}|${new Date(at).toISOString().slice(0, 16)}Z`, label: `${s.coin} ${OUTLIER_KINDS[s.kind]}`, at, from: at, to: at + afterMin * MIN, phase: "post", coin: s.coin, severity: s.severity, text: `${s.coin} ${OUTLIER_KINDS[s.kind]} ${rel(at, now)} (${s.severity}): ${s.text}` });
  }
  return out.sort((a, b) => b.at - a.at);
}

export type WindowsNow = {
  now: string;
  /** "event" when a scheduled event's window is open, else "outlier", else "session", else "quiet". */
  state: "event" | "outlier" | "session" | "quiet";
  active: VolWindow[];
  /** The next session edges and events, soonest first. */
  next: VolWindow[];
  /** The high-impact release whose blackout covers now: no new manual-entry tickets until `until`. */
  blackout: { name: string; at: string; until: string; text: string } | null;
  open: string[];
  weekend: boolean;
  lines: string[];
};

export type WindowsInput = {
  events?: CalEvent[];
  signals?: OutlierInput[];
  window?: WindowCfg;
  eventWindows?: Record<Impact, EventWindowCfg>;
  next?: number;
};

const iso = (t: number) => new Date(t).toISOString().slice(0, 16) + "Z";

/** Every window open at `now` and what comes next. */
export function windowsNow(now: number, input: WindowsInput = {}): WindowsNow {
  const n = input.next ?? 5;
  const clock: SessionClock = sessionClock(now, { window: input.window, next: n });
  const ev: EventState = eventState(now, input.events ?? [], { windows: input.eventWindows, next: n });
  const sessions: VolWindow[] = clock.active.map((e) => ({ kind: "session", key: e.key, label: e.label, at: e.t, from: e.from, to: e.to, phase: e.phase, text: e.text }));
  const events: VolWindow[] = ev.active.map((e) => ({ kind: "event", key: e.id, label: e.name, at: e.t, from: e.from, to: e.to, phase: e.phase, impact: e.impact, ...(e.blackout ? { blackout: true } : {}), text: `${e.text}${e.blackout ? " [blackout]" : ""}` }));
  const outliers = outlierWindows(input.signals ?? [], now);
  const nextAll: VolWindow[] = [
    ...clock.next.map((e): VolWindow => ({ kind: "session", key: e.key, label: e.label, at: e.t, from: e.t - clock.window.beforeMin * MIN, to: e.t + clock.window.afterMin * MIN, phase: "pre", text: e.text })),
    ...ev.next.map((e): VolWindow => ({ kind: "event", key: e.id, label: e.name, at: e.t, from: e.t, to: e.t, phase: "pre", impact: e.impact, text: e.text })),
  ].sort((a, b) => a.at - b.at).slice(0, n);
  const active = [...events, ...outliers, ...sessions];
  const state = events.length ? "event" : outliers.length ? "outlier" : sessions.length ? "session" : "quiet";
  const b = ev.blackout;
  const blackout = b ? { name: b.name, at: iso(b.t), until: iso(b.until), text: `no new manual entries: ${b.name} ${rel(b.t, now)}, blackout until ${iso(b.until)}` } : null;
  const lines = [
    `volatility window: ${state}${active.length ? ` (${active.map((w) => w.text).join("; ")})` : ""}`,
    ...(blackout ? [blackout.text] : []),
    ...clockLines(clock).slice(1),
    ...(ev.next.length ? [`events: ${ev.next.map((e) => e.text).join("; ")}`] : ["events: none in 72h"]),
  ];
  return { now: new Date(now).toISOString(), state, active, next: nextAll, blackout, open: clock.open, weekend: clock.weekend, lines };
}

/** The block for a prompt: where we are, then what comes next. */
export const windowsBlock = (w: WindowsNow) => ["## Volatility windows (UTC)", ...w.lines.map((l) => `- ${l}`)].join("\n");
