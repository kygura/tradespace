// The Glassnode read. Its one home is a page in Notion that one weekly routine writes; TradeSpace only reads it. The "tradespace
// execution" routine opens the page with its Notion connector and sends the text as it stands (PUT /api/v1/frames/glassnode); this
// file reads the week, the date, the call and the levels out of it, so no model works out a number. Stored by frames.ts.
//
// The page's shape: a callout "Week N, Title, date: call"; "## The newest report" with a link to it; "## Levels", a table of
// Level, Price, Week, Date; "## What has held" and "## What changed" as lists. Anything after those is for people.
import { InputError } from "../core/risk.ts";

/** The page's id, or a link that ends in it. A setting and never in the repo, which is public. */
export const PAGE_ENV = "GLASSNODE_NOTION_PAGE";
/** Opened again at most this often: the page changes about once a week. */
export const LOOK_EVERY_MIN = 4 * 60;
/** A weekly report older than this, by its own date, reads as old: the next one is due. */
export const SOURCE_STALE_MIN = 8 * 24 * 60;
/** Glassnode publishes the report on its research site and its insights newsletter. */
const HOSTS = ["research.glassnode.com", "insights.glassnode.com"];
const PAGE_MAX = 20_000, PART_MAX = 3000, CALL_MAX = 400, MAX_LEVELS = 20;
const DAY = 86_400_000;

export interface SourceLevel {
  label: string;
  /** The price, or the low of a zone. */
  price: number;
  hi?: number;
  /** The report week that last stated it, and that report's date. */
  week: number;
  date: string;
}

export interface GlassnodePage {
  /** "Week 52, 2026" */
  week: string;
  title: string;
  url: string;
  /** The newest report's date (ISO). Its age counts from here. */
  dataAsOf: string;
  /** What the page says the report comes down to. */
  call: string;
  levels: SourceLevel[];
  /** The newest report, what has held over the reports, and what changed, each as the page has it. */
  read: string;
  held: string;
  changed: string;
  /** Levels the page has that didn't read, named. */
  skipped: string[];
}

/** The page id in the setting: 32 hex digits, with or without dashes, or a Notion link that has them. Null when there is none. */
export function pageId(env: Record<string, string | undefined>): string | null {
  const m = /([0-9a-f]{32})(?![0-9a-f])/i.exec((env[PAGE_ENV] ?? "").split("?")[0]!.replace(/-/g, ""));
  return m ? m[1]!.toLowerCase() : null;
}

/** Notion's text as plain markdown: a date tag becomes its date, other tags go, escapes are undone. */
const plain = (s: string) =>
  s.replace(/\r/g, "").replace(/<date\s+start="(\d{4}-\d{2}-\d{2})"[^>]*>/g, "$1").replace(/<br\s*\/?>/g, " ").replace(/<\/?[a-z][^>]*>/gi, "").replace(/\*\*/g, "").replace(/\\([$~*_[\]|<>])/g, "$1");

function part(md: string, heading: string): string {
  const lines = md.split("\n"), at = lines.findIndex((l) => l.trim().toLowerCase() === `## ${heading.toLowerCase()}`);
  if (at < 0) return "";
  const rest = lines.slice(at + 1), end = rest.findIndex((l) => /^##?\s/.test(l.trim()));
  return (end < 0 ? rest : rest.slice(0, end)).map((l) => l.trim()).filter(Boolean).join("\n");
}

/** A day that exists, as ISO, or null. */
const day = (s: string) => {
  const t = /^\d{4}-\d{2}-\d{2}$/.test(s) ? Date.parse(`${s}T00:00:00Z`) : NaN;
  return Number.isFinite(t) && new Date(t).toISOString().startsWith(s) ? new Date(t).toISOString() : null;
};
const price = (s: string) => {
  const m = /^\$?(\d[\d,]*(?:\.\d+)?)\s*([km])?$/i.exec(s.trim());
  return m ? Math.round(Number(m[1]!.replace(/,/g, "")) * ({ k: 1e3, m: 1e6 }[m[2]?.toLowerCase() ?? ""] ?? 1) * 100) / 100 : NaN;
};

/** One row of the levels table, or null when any cell of it doesn't read. */
function level(cells: string[], newest: number): SourceLevel | null {
  const [label = "", px = "", week = "", date = ""] = cells;
  const ends = px.split(/\s+to\s+|\s*[–-]\s*/i);
  const [lo, hi] = ends.map(price) as [number, number | undefined];
  const at = day(date), wk = Number(week);
  if (!label || label.length > 80 || ends.length > 2 || !(lo > 0) || (hi !== undefined && !(hi > lo)) || !at || Date.parse(at) > newest || !Number.isInteger(wk) || wk < 1 || wk > 53) return null;
  return { label, price: lo, ...(hi !== undefined ? { hi } : {}), week: wk, date: at.slice(0, 10) };
}

/** Read the page's text. Throws InputError naming the first part that doesn't read. */
export function parsePage(text: unknown, now: number): GlassnodePage {
  if (typeof text !== "string" || !text.trim()) throw new InputError("page is required: the page's text, from its callout to the end of What changed");
  if (text.length > PAGE_MAX) throw new InputError(`page must be under ${PAGE_MAX} characters: leave out the table of every report`);
  const md = plain(text);
  const top = /^\W*Week (\d{1,2}), (.{1,200}?), (\d{4}-\d{2}-\d{2}):\s*(.+)$/m.exec(md);
  if (!top) throw new InputError('the callout must read "Week N, Title, YYYY-MM-DD: call"');
  const [, n, title, date, call] = top as unknown as [string, string, string, string, string];
  const at = day(date), wk = Number(n);
  if (wk < 1 || wk > 53) throw new InputError(`Week ${n} is not a week`);
  if (!at) throw new InputError(`${date} is not a date`);
  if (Date.parse(at) > now + DAY) throw new InputError(`the newest report's date, ${date}, is in the future`);
  if (call.trim().length > CALL_MAX) throw new InputError(`the callout's call must be under ${CALL_MAX} characters`);
  const body = part(md, "The newest report");
  if (!body) throw new InputError('the page needs "## The newest report"');
  const link = [...body.matchAll(/\]\((https?:\/\/[^)\s]+)\)/g)].map((m) => URL.parse(m[1]!)).find((u) => u?.protocol === "https:" && HOSTS.includes(u.hostname));
  if (!link) throw new InputError(`The newest report must link to it, an https page on ${HOSTS.join(" or ")}`);
  const slug = /week-(\d{1,2})-(\d{4})/.exec(link.pathname);
  if (slug && Number(slug[1]) !== wk) throw new InputError(`the callout says week ${wk} and the link is week ${slug[1]}`);
  const rows = part(md, "Levels").split("\n").filter((l) => l.startsWith("|") && !/^\|[\s|:-]+$/.test(l)).map((l) => l.replace(/^\||\|$/g, "").split("|").map((c) => c.trim()));
  if (rows[0]?.slice(0, 4).join(" ").toLowerCase() !== "level price week date") throw new InputError('"## Levels" must be a table of Level, Price, Week, Date');
  if (rows.length - 1 > MAX_LEVELS) throw new InputError(`at most ${MAX_LEVELS} levels`);
  const levels: SourceLevel[] = [], skipped: string[] = [];
  for (const r of rows.slice(1)) {
    const l = level(r, Date.parse(at));
    if (l) levels.push(l);
    else skipped.push(r.join(" | ").slice(0, 120));
  }
  if (!levels.length) throw new InputError("none of the levels read");
  const own = (heading: string, s = part(md, heading)) => {
    if (s.length > PART_MAX) throw new InputError(`"${heading}" must be under ${PART_MAX} characters`);
    return s;
  };
  return { week: `Week ${wk}, ${slug?.[2] ?? date.slice(0, 4)}`, title: title.trim(), url: link.toString(), dataAsOf: at, call: call.trim(), levels, read: own("The newest report", body.split("\n").filter((l) => !/^\[[^\]]*\]\([^)]*\)$/.test(l)).join("\n")), held: own("What has held"), changed: own("What changed"), skipped };
}
