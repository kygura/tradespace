// The event calendar: scheduled releases that move crypto, each with a heightened-volatility window and, for the
// high-impact ones, a blackout on new manual entries (orders are typed by hand, with latency: a ticket sent at T-2m
// can fill at T+30s on the print). FOMC, CPI and NFP come from macro.ts's release dates (MACRO_DATES, RELEASE_ET, the
// same table the macro block prints); everything else (ECB, BoJ, PCE, big earnings such as NVDA, one-offs) is in
// radar/events.json, read like the narratives: from GitHub with RADAR_GITHUB_TOKEN or RADAR_PUBLIC_READ=1, else the
// deployed copy. A narrative whose expectedBy falls on an event's UTC date is linked to it. Pure except loadEvents,
// which never throws.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Fetch } from "../http.ts";
import { MACRO_DATES, MACRO_LISTED, RELEASE_ET, easternToUtc, type MacroKind } from "../macro-dates.ts";
import { ghReadConfig, ghReadLabel, readFile } from "../watch/publish.ts";
import type { Narrative } from "../watch/narratives.ts";
import { rel } from "./sessions.ts";

const MIN = 60_000;

export type Impact = "high" | "medium" | "low";
export const IMPACTS: readonly Impact[] = ["high", "medium", "low"];

export type CalEvent = {
  id: string;
  name: string;
  /** fomc, cpi, nfp, pce, ecb, boj, earnings, hearing, other. */
  kind: string;
  /** UTC ms. */
  t: number;
  impact: Impact;
  source: "macro" | "events.json";
  /** The time is a best guess (BoJ has no fixed release time; earnings land after the close). */
  approx?: boolean;
  note?: string;
  /** The coin it is about, for an `unlock` or a coin's own `expiry` (src/watch/forced.ts); absent for market-wide ones. */
  coin?: string;
};

/** Minutes around an event. `heightened`: the volatility window, before and after. `blackout`: no new manual-entry
 * tickets from `before` minutes before to `after` minutes after (0/0 = none). Starting values; docs/sessions.md has
 * what the release bars measured. */
export type EventWindowCfg = { heightened: { before: number; after: number }; blackout: { before: number; after: number } };
export const EVENT_WINDOWS: Record<Impact, EventWindowCfg> = {
  high: { heightened: { before: 60, after: 120 }, blackout: { before: 30, after: 15 } },
  medium: { heightened: { before: 30, after: 60 }, blackout: { before: 0, after: 0 } },
  low: { heightened: { before: 15, after: 30 }, blackout: { before: 0, after: 0 } },
};

const MACRO_NAME: Record<MacroKind, string> = { fomc: "FOMC decision", cpi: "US CPI", nfp: "US payrolls (NFP)" };

/** FOMC, CPI and NFP from macro.ts, all high impact. */
export function macroEvents(): CalEvent[] {
  return (Object.keys(MACRO_DATES) as MacroKind[]).flatMap((kind) =>
    MACRO_DATES[kind].map((date): CalEvent => ({ id: `${kind}-${date}`, name: MACRO_NAME[kind], kind, t: Date.parse(easternToUtc(date, ...RELEASE_ET[kind])), impact: "high", source: "macro" })),
  );
}

const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** radar/events.json: `{ "events": [{ id, name, kind, at (ISO UTC), impact, approx?, note? }] }`. Never throws; an entry
 * that does not parse is named in `dropped`. */
export function parseEventsFile(text: string): { events: CalEvent[]; dropped: string[] } {
  const dropped: string[] = [];
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    return { events: [], dropped: [`file: ${e instanceof Error ? e.message : String(e)}`] };
  }
  const list = raw && typeof raw === "object" && Array.isArray((raw as { events?: unknown }).events) ? ((raw as { events: unknown[] }).events) : null;
  if (!list) return { events: [], dropped: ["file: no events array"] };
  const events: CalEvent[] = [];
  list.forEach((x, i) => {
    const r = (x && typeof x === "object" ? x : {}) as Record<string, unknown>;
    const id = typeof r.id === "string" && SLUG.test(r.id) ? r.id : null;
    const name = typeof r.name === "string" && r.name.trim() ? r.name.trim().slice(0, 80) : null;
    const t = typeof r.at === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?(\.\d+)?Z$/.test(r.at) ? Date.parse(r.at) : NaN;
    const impact = IMPACTS.includes(r.impact as Impact) ? (r.impact as Impact) : null;
    if (!id || !name || !Number.isFinite(t) || !impact) {
      dropped.push(`events[${i}]${id ? ` ${id}` : ""}: needs id (slug), name, at (ISO UTC with Z) and impact (high|medium|low)`);
      return;
    }
    const kind = typeof r.kind === "string" && /^[a-z]{2,16}$/.test(r.kind) ? r.kind : "other";
    const coin = typeof r.coin === "string" && /^[A-Za-z0-9:]{1,20}$/.test(r.coin) ? { coin: r.coin.toUpperCase() } : {};
    events.push({ id, name, kind, t, impact, source: "events.json", ...(r.approx === true ? { approx: true } : {}), ...(typeof r.note === "string" && r.note.trim() ? { note: r.note.trim().slice(0, 200) } : {}), ...coin });
  });
  return { events, dropped };
}

/** macro.ts's releases and the file's events, one per id (the file wins), sorted by time. */
export function calendar(extra: CalEvent[] = []): CalEvent[] {
  const by = new Map<string, CalEvent>();
  for (const e of [...macroEvents(), ...extra]) by.set(e.id, e);
  return [...by.values()].sort((a, b) => a.t - b.t || a.id.localeCompare(b.id));
}

type Env = Record<string, string | undefined>;

/** The calendar with radar/events.json: GitHub with RADAR_GITHUB_TOKEN (or without a token with RADAR_PUBLIC_READ=1),
 * else, or when GitHub fails, RADAR_CONTROL_DIR or radar/ next to the code. Never throws: without the file the calendar
 * is macro.ts's releases, and the note says so. The note also names the last day the releases are listed for. */
export async function loadEvents(env: Env = {}, f: Fetch = fetch): Promise<{ events: CalEvent[]; note: string }> {
  let text: string | null = null;
  let from = "";
  const gh = ghReadConfig(env);
  if (gh) {
    try {
      text = await readFile(gh, gh.branch, "radar/events.json", f);
      from = ghReadLabel(gh);
    } catch {
      text = null;
    }
  }
  if (text == null) {
    try {
      text = readFileSync(join(env.RADAR_CONTROL_DIR?.trim() || join(process.cwd(), "radar"), "events.json"), "utf8");
      from = "deployed copy";
    } catch {
      return { events: calendar(), note: `macro releases to ${MACRO_LISTED.through} only (no radar/events.json)` };
    }
  }
  const p = parseEventsFile(text);
  return { events: calendar(p.events), note: `macro releases to ${MACRO_LISTED.through} + ${p.events.length} from radar/events.json (${from})${p.dropped.length ? `; dropped ${p.dropped.join("; ")}` : ""}` };
}

/** The event calendar for the entry gate and the prompt, read at most every 30 minutes (a failed read keeps the last
 * good list; macro FOMC/CPI/NFP always come from the built-in table, so the blackout never depends on the network). */
export function cachedEvents(env: Env, now: () => number = Date.now, load: typeof loadEvents = loadEvents): () => Promise<CalEvent[]> {
  let at = 0;
  let list: CalEvent[] = calendar();
  let inflight: Promise<CalEvent[]> | null = null;
  return () => {
    if (now() - at < 30 * 60_000) return Promise.resolve(list);
    if (inflight) return inflight;
    inflight = load(env).then((r) => { list = r.events; at = now(); return list; }).catch(() => { at = now(); return list; }).finally(() => { inflight = null; });
    return inflight;
  };
}

export type ActiveEvent = CalEvent & { phase: "pre" | "post"; from: number; to: number; blackout: boolean; text: string };

export type EventState = {
  /** Events whose heightened window holds `now`. */
  active: ActiveEvent[];
  /** The event whose blackout holds `now` (the nearest when several), or null. */
  blackout: (ActiveEvent & { until: number }) | null;
  /** The next events after `now` within `horizonH` hours, soonest first. */
  next: Array<CalEvent & { text: string }>;
};

/** One line: "US CPI (high) in 25m" / "FOMC decision (high) 10m ago, blackout until 14:15Z". */
export function eventText(e: CalEvent, now: number): string {
  return `${e.name} (${e.impact}${e.approx ? ", time approx" : ""}) ${rel(e.t, now)}`;
}

/** Where `now` stands against the calendar. */
export function eventState(now: number, events: CalEvent[], opts: { windows?: Record<Impact, EventWindowCfg>; horizonH?: number; next?: number } = {}): EventState {
  const W = opts.windows ?? EVENT_WINDOWS;
  const active: ActiveEvent[] = [];
  for (const e of events) {
    const w = W[e.impact];
    const from = e.t - w.heightened.before * MIN;
    const to = e.t + w.heightened.after * MIN;
    if (now < from || now >= to) continue;
    const b = w.blackout;
    const blackout = (b.before > 0 || b.after > 0) && now >= e.t - b.before * MIN && now < e.t + b.after * MIN;
    active.push({ ...e, phase: now < e.t ? "pre" : "post", from, to, blackout, text: eventText(e, now) });
  }
  const black = active.filter((e) => e.blackout).sort((a, b) => Math.abs(a.t - now) - Math.abs(b.t - now))[0];
  const horizon = now + (opts.horizonH ?? 72) * 3_600_000;
  const next = events.filter((e) => e.t > now && e.t <= horizon).slice(0, opts.next ?? 5).map((e) => ({ ...e, text: eventText(e, now) }));
  return { active, blackout: black ? { ...black, until: black.t + W[black.impact].blackout.after * MIN } : null, next };
}

/** Open narratives whose expectedBy is the event's UTC date: what the desk already expects from it. */
export function narrativesFor(e: CalEvent, narratives: Narrative[]): Narrative[] {
  const date = new Date(e.t).toISOString().slice(0, 10);
  return narratives.filter((n) => n.status === "open" && n.expectedBy?.slice(0, 10) === date);
}
