// The session clock: the opens and closes of the world's major markets, in UTC, with each region's daylight saving
// taken from its own IANA time zone through Intl (never a hard-coded offset), so "US open" is 13:30 UTC in summer and
// 14:30 UTC in winter by itself. Crypto trades 24/7; these edges matter because flows from the cash markets arrive at
// them (docs/sessions.md has the measured effect). Pure: no I/O, `now` is always an argument.
//
// Each open and close carries a window, by default from 15 minutes before to 60 minutes after the edge (WINDOW). The
// clock answers which windows `now` is in, which venues are open and what comes next, as labels such as
// "US open (NYSE) in 25m" or "Asia close (Tokyo) 10m ago".
//
// Holidays: NYSE, LSE and Xetra full-day closures for 2026-2027 and NYSE early closes; Tokyo and Hong Kong only their
// longest closures (year end, Lunar New Year, Golden Week, National Day); Shanghai the same for 2026 and every weekday
// closure for 2027. Each list says how far it runs (`listed`), and test/sessions.test.ts fails 60 days before it ends:
// add the next year from the exchange's own calendar, with its address and date. CME crypto futures are modelled as the Sunday 17:00 CT weekly open and Friday 16:00 CT weekly close
// only (the daily 16:00-17:00 CT halt sits inside the US close window anyway); CME holiday hours are not modelled.

const MIN = 60_000;
const DAY = 86_400_000;

export type Region = "asia" | "europe" | "us";
export type EdgeKind = "open" | "close";

export type Venue = {
  id: string;
  /** Short venue name: "Tokyo", "NYSE", "CME". */
  name: string;
  region: Region;
  /** IANA time zone the times below are local to. */
  tz: string;
  /** Local wall-clock open and close, HH:MM. */
  open: string;
  close: string;
  /** Local weekdays (0 Sunday .. 6 Saturday) the open and the close happen on; Monday to Friday when absent. */
  openDays?: number[];
  closeDays?: number[];
  /** Local dates (YYYY-MM-DD) with no session at all. */
  holidays?: string[];
  /** The last day the closures above cover, and where they came from: the exchange's page and the date of its notice. */
  listed?: { through: string; source?: string; dated?: string };
  /** Local dates that close early, and the local close time. */
  earlyClose?: Record<string, string>;
  /** Overrides the edge label ("weekly open" for CME). */
  edgeLabel?: Partial<Record<EdgeKind, string>>;
};

export const REGION_LABEL: Record<Region, string> = { asia: "Asia", europe: "Europe", us: "US" };
const WEEKDAYS = [1, 2, 3, 4, 5];

/** The venues, in one place. */
export const VENUES: Venue[] = [
  {
    id: "tokyo",
    name: "Tokyo",
    region: "asia",
    tz: "Asia/Tokyo",
    open: "09:00",
    close: "15:30", // TSE since 2024-11-05
    // prettier-ignore
    holidays: ["2026-01-01", "2026-01-02", "2026-01-12", "2026-02-11", "2026-02-23", "2026-03-20", "2026-04-29", "2026-05-04", "2026-05-05", "2026-05-06", "2026-07-20", "2026-08-11", "2026-09-21", "2026-09-22", "2026-09-23", "2026-10-12", "2026-11-03", "2026-11-23", "2026-12-31", "2027-01-01", "2027-01-11", "2027-02-11", "2027-02-23", "2027-03-22", "2027-04-29", "2027-05-03", "2027-05-04", "2027-05-05", "2027-07-19", "2027-08-11", "2027-09-20", "2027-09-23", "2027-10-11", "2027-11-03", "2027-11-23", "2027-12-31"],
    listed: { through: "2027-12-31" },
  },
  {
    id: "hongkong",
    name: "Hong Kong",
    region: "asia",
    tz: "Asia/Hong_Kong",
    open: "09:30",
    close: "16:00",
    holidays: ["2026-01-01", "2026-02-17", "2026-02-18", "2026-02-19", "2026-04-03", "2026-04-06", "2026-12-25", "2027-01-01", "2027-02-08", "2027-02-09", "2027-03-26", "2027-03-29", "2027-12-27"],
    listed: { through: "2027-12-31" },
  },
  {
    id: "shanghai",
    name: "Shanghai",
    region: "asia",
    tz: "Asia/Shanghai",
    open: "09:30",
    close: "15:00",
    // prettier-ignore
    holidays: ["2026-01-01", "2026-01-02", "2026-02-16", "2026-02-17", "2026-02-18", "2026-02-19", "2026-02-20", "2026-10-01", "2026-10-02", "2026-10-05", "2026-10-06", "2026-10-07", "2027-01-01", "2027-02-05", "2027-02-08", "2027-02-09", "2027-02-10", "2027-02-11", "2027-02-12", "2027-04-05", "2027-05-03", "2027-05-04", "2027-05-05", "2027-06-09", "2027-09-15", "2027-10-01", "2027-10-04", "2027-10-05", "2027-10-06", "2027-10-07"],
    listed: { through: "2027-12-31", source: "https://www.sse.com.cn/disclosure/announcement/general/c/c_20261223_10841920.shtml", dated: "2026-12-23" },
  },
  {
    id: "frankfurt",
    name: "Frankfurt",
    region: "europe",
    tz: "Europe/Berlin",
    open: "09:00",
    close: "17:30", // Xetra
    holidays: ["2026-01-01", "2026-04-03", "2026-04-06", "2026-05-01", "2026-12-24", "2026-12-25", "2026-12-31", "2027-01-01", "2027-03-26", "2027-03-29", "2027-12-24", "2027-12-31"],
    listed: { through: "2027-12-31" },
  },
  {
    id: "london",
    name: "London",
    region: "europe",
    tz: "Europe/London",
    open: "08:00",
    close: "16:30",
    holidays: ["2026-01-01", "2026-04-03", "2026-04-06", "2026-05-04", "2026-05-25", "2026-08-31", "2026-12-25", "2026-12-28", "2027-01-01", "2027-03-26", "2027-03-29", "2027-05-03", "2027-05-31", "2027-08-30", "2027-12-27", "2027-12-28"],
    listed: { through: "2027-12-31" },
  },
  {
    id: "nyse",
    name: "NYSE",
    region: "us",
    tz: "America/New_York",
    open: "09:30",
    close: "16:00",
    // prettier-ignore
    holidays: ["2026-01-01", "2026-01-19", "2026-02-16", "2026-04-03", "2026-05-25", "2026-06-19", "2026-07-03", "2026-09-07", "2026-11-26", "2026-12-25", "2027-01-01", "2027-01-18", "2027-02-15", "2027-03-26", "2027-05-31", "2027-06-18", "2027-07-05", "2027-09-06", "2027-11-25", "2027-12-24"],
    listed: { through: "2027-12-31" },
    earlyClose: { "2026-11-27": "13:00", "2026-12-24": "13:00", "2027-11-26": "13:00" },
  },
  {
    id: "cme",
    name: "CME",
    region: "us",
    tz: "America/Chicago",
    open: "17:00",
    close: "16:00",
    openDays: [0],
    closeDays: [5],
    edgeLabel: { open: "weekly open", close: "weekly close" },
  },
];

/** The window around every edge: from `beforeMin` before it to `afterMin` after. */
export type WindowCfg = { beforeMin: number; afterMin: number };
export const WINDOW: WindowCfg = { beforeMin: 15, afterMin: 60 };

/** One open or close at a UTC instant. `id` is "<venue>-<edge>" (nyse-open); `key` adds the instant. */
export type SessionEdge = { id: string; venue: string; name: string; region: Region; edge: EdgeKind; t: number; label: string; key: string; early?: boolean };

/** One formatter a zone: making one costs far more than using it. */
const clocks = new Map<string, Intl.DateTimeFormat>();

/** How far `tz` is ahead of UTC at the instant `t`, in ms, from the wall clock Intl reports there. */
function offsetAt(t: number, tz: string): number {
  let clock = clocks.get(tz);
  if (!clock) clocks.set(tz, (clock = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" })));
  const parts = clock.formatToParts(new Date(t));
  const p = Object.fromEntries(parts.map((x) => [x.type, Number(x.value)])) as Record<string, number>;
  return Date.UTC(p.year!, p.month! - 1, p.day!, p.hour!, p.minute!, p.second!) - Math.floor(t / 1000) * 1000;
}

/** The UTC instant of a local wall-clock time on a local calendar date in `tz`. Two passes, so a day with a clock
 * change lands right; a wall time skipped by a spring-forward resolves to the instant an hour earlier (no edge sits in one). */
export function zonedToUtc(y: number, m: number, d: number, hh: number, mm: number, tz: string): number {
  const wall = Date.UTC(y, m - 1, d, hh, mm);
  const first = wall - offsetAt(wall, tz);
  return wall - offsetAt(first, tz);
}

/** The local calendar date (YYYY-MM-DD) of instant `t` in `tz`. */
export function localDate(t: number, tz: string): string {
  return new Date(t + offsetAt(t, tz)).toISOString().slice(0, 10);
}

const hm = (s: string): [number, number] => s.split(":").map(Number) as [number, number];
export const edgeLabel = (v: Venue, edge: EdgeKind) => `${REGION_LABEL[v.region]} ${v.edgeLabel?.[edge] ?? edge} (${v.name})`;

/** Every edge of every venue between `from` and `to` (inclusive), sorted by time. Holidays drop the day's open and
 * close; an early close moves the close. */
export function sessionEdges(from: number, to: number, venues: Venue[] = VENUES): SessionEdge[] {
  const out: SessionEdge[] = [];
  // Local dates run up to a day either side of the UTC date: walk one extra day each way.
  for (let day = Math.floor(from / DAY) * DAY - DAY; day <= to + DAY; day += DAY) {
    const date = new Date(day);
    const y = date.getUTCFullYear(), m = date.getUTCMonth() + 1, d = date.getUTCDate();
    const iso = date.toISOString().slice(0, 10);
    const dow = date.getUTCDay(); // a calendar date's weekday is the same in every zone
    for (const v of venues) {
      if (v.holidays?.includes(iso)) continue;
      for (const edge of ["open", "close"] as const) {
        const days = (edge === "open" ? v.openDays : v.closeDays) ?? WEEKDAYS;
        if (!days.includes(dow)) continue;
        const early = edge === "close" ? v.earlyClose?.[iso] : undefined;
        const [hh, mm] = hm(early ?? v[edge]);
        const t = zonedToUtc(y, m, d, hh, mm, v.tz);
        if (t < from || t > to) continue;
        const id = `${v.id}-${edge}`;
        out.push({ id, venue: v.id, name: v.name, region: v.region, edge, t, label: edgeLabel(v, edge), key: `${id}|${new Date(t).toISOString().slice(0, 16)}Z`, ...(early ? { early: true } : {}) });
      }
    }
  }
  return out.sort((a, b) => a.t - b.t || a.id.localeCompare(b.id));
}

/** "25m", "3h05m", "2d4h". */
export function span(ms: number): string {
  const min = Math.round(Math.abs(ms) / MIN);
  if (min < 60) return `${min}m`;
  if (min < 48 * 60) return `${Math.floor(min / 60)}h${String(min % 60).padStart(2, "0")}m`;
  return `${Math.floor(min / 1440)}d${Math.floor((min % 1440) / 60)}h`;
}
/** "in 25m" before `at`, "10m ago" after, "now" within half a minute. */
export const rel = (at: number, now: number) => (Math.abs(at - now) < 30_000 ? "now" : at > now ? `in ${span(at - now)}` : `${span(now - at)} ago`);

export type ActiveEdge = SessionEdge & { phase: "pre" | "post"; from: number; to: number; text: string };

export type SessionClock = {
  now: number;
  /** The edges whose window holds `now`: "pre" before the edge, "post" from it on. */
  active: ActiveEdge[];
  /** The next edges after `now`, soonest first. */
  next: Array<SessionEdge & { text: string }>;
  /** Venues in session at `now` (between an open and its close). */
  open: string[];
  /** No cash venue in session and none opens within 12 hours: a crypto weekend (or a global holiday). */
  weekend: boolean;
  window: WindowCfg;
};

/** Venues in session at `now`: the last edge of each venue before `now` was an open. CME counts as in session from its
 * Sunday open to its Friday close. */
export function openVenues(now: number, venues: Venue[] = VENUES): string[] {
  const back = sessionEdges(now - 8 * DAY, now, venues);
  return venues.filter((v) => back.filter((e) => e.venue === v.id).at(-1)?.edge === "open").map((v) => v.id);
}

/** Which windows `now` is in, which venues are open and the next `n` edges. */
export function sessionClock(now: number, opts: { window?: WindowCfg; venues?: Venue[]; next?: number } = {}): SessionClock {
  const w = opts.window ?? WINDOW;
  const venues = opts.venues ?? VENUES;
  const near = sessionEdges(now - w.afterMin * MIN, now + 4 * DAY, venues);
  const active = near
    .filter((e) => now >= e.t - w.beforeMin * MIN && now < e.t + w.afterMin * MIN)
    .map((e): ActiveEdge => ({ ...e, phase: now < e.t ? "pre" : "post", from: e.t - w.beforeMin * MIN, to: e.t + w.afterMin * MIN, text: `${e.label} ${rel(e.t, now)}` }));
  const next = near.filter((e) => e.t > now).slice(0, opts.next ?? 4).map((e) => ({ ...e, text: `${e.label} ${rel(e.t, now)}` }));
  const open = openVenues(now, venues);
  const cash = open.filter((id) => id !== "cme");
  const weekend = !cash.length && !near.some((e) => e.edge === "open" && e.venue !== "cme" && e.t > now && e.t - now < 12 * 3_600_000);
  return { now, active, next, open, weekend, window: w };
}

/** The clock as lines: where we are, then what comes next. */
export function clockLines(c: SessionClock): string[] {
  const names = (ids: string[]) => ids.map((id) => VENUES.find((v) => v.id === id)?.name ?? id).join(", ");
  const lines = [
    c.active.length ? `in window: ${c.active.map((e) => e.text).join("; ")}` : "in window: none (off-session)",
    `open: ${c.open.length ? names(c.open) : "no venue"}${c.weekend ? " (crypto weekend: cash markets shut)" : ""}`,
  ];
  if (c.next.length) lines.push(`next: ${c.next.map((e) => e.text).join("; ")}`);
  return lines;
}

/** Whether instant `t` lies in the window of any edge (or of one of `ids`). For measurement over history. */
export function inSessionWindow(t: number, edges: SessionEdge[], w: WindowCfg = WINDOW, ids?: ReadonlySet<string>): SessionEdge | null {
  return edges.find((e) => (!ids || ids.has(e.id)) && t >= e.t - w.beforeMin * MIN && t < e.t + w.afterMin * MIN) ?? null;
}
