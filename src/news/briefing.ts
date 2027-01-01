// The macro and news briefing: one keyless read the hourly trading brief takes first, so it does not fetch every feed
// itself. Three parts, all public data:
//   headlines  RSS and Atom feeds of the Fed, BLS, Treasury, CNBC, MarketWatch, Yahoo Finance, Investing.com, FT, WSJ,
//              investingLive (ex ForexLive), Reuters and Bloomberg through Google News, CoinDesk, The Block,
//              Cointelegraph and Decrypt. Each feed is read in parallel (8 s each); a feed that fails is named in
//              `feeds`, never an error. Titles are deduped, newest first, each tagged with its group and, when it names
//              a shock (src/watch/wire.ts's isShock), `shock`.
//   macro      the macro block (src/macro.ts, getMacro): its text lines, risk-off tells and failed sources.
//   calendar   the release calendar (src/intel/events.ts: FOMC, CPI, NFP and radar/events.json), from 24 h back to 7 days on.
// GET /api/public/briefing serves it without a key (src/journal/app.ts): JSON, or plain text with ?format=text.
// The feeds and the calendar are read once for everyone and kept NEWS.cacheMs, whatever window is asked for; the macro
// block keeps its own 30-minute cache.
// Nothing here reaches the desk's store, the signal queue or any account.
import { fetchFeeds, isShock, type FeedItem } from "../watch/wire.ts";
import { getMacro, type MacroGap, type Tell } from "../macro.ts";
import { loadEvents, type CalEvent } from "../intel/events.ts";
import { kept } from "../sources/hl-tape.ts";

export type NewsGroup = "policy" | "markets" | "crypto";

export type NewsFeed = { id: string; name: string; group: NewsGroup; url: string };

const gnews = (q: string) => `https://news.google.com/rss/search?q=${encodeURIComponent(q)}&hl=en-US&gl=US&ceid=US:en`;

/** The briefing's feeds. NEWS_FEEDS (id|group|url, comma separated) replaces them; "off" turns headlines off. */
export const NEWS_FEEDS: NewsFeed[] = [
  { id: "fed-press", name: "Federal Reserve", group: "policy", url: "https://www.federalreserve.gov/feeds/press_all.xml" },
  { id: "fed-speeches", name: "Fed speeches", group: "policy", url: "https://www.federalreserve.gov/feeds/speeches.xml" },
  { id: "bls", name: "BLS", group: "policy", url: "https://www.bls.gov/feed/bls_latest.rss" },
  { id: "treasury", name: "US Treasury", group: "policy", url: gnews("site:home.treasury.gov when:2d") },
  { id: "cnbc-top", name: "CNBC", group: "markets", url: "https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=100003114" },
  { id: "cnbc-economy", name: "CNBC economy", group: "markets", url: "https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=20910258" },
  { id: "marketwatch", name: "MarketWatch", group: "markets", url: "https://feeds.content.dowjones.io/public/rss/mw_topstories" },
  { id: "marketwatch-pulse", name: "MarketWatch pulse", group: "markets", url: "https://feeds.content.dowjones.io/public/rss/mw_marketpulse" },
  { id: "yahoo", name: "Yahoo Finance", group: "markets", url: "https://finance.yahoo.com/news/rssindex" },
  { id: "investing-economy", name: "Investing.com economy", group: "markets", url: "https://www.investing.com/rss/news_14.rss" },
  { id: "investing-markets", name: "Investing.com markets", group: "markets", url: "https://www.investing.com/rss/news_25.rss" },
  { id: "ft-markets", name: "FT markets", group: "markets", url: "https://www.ft.com/markets?format=rss" },
  { id: "wsj-markets", name: "WSJ markets", group: "markets", url: "https://feeds.a.dj.com/rss/RSSMarketsMain.xml" },
  { id: "investinglive", name: "investingLive (ForexLive)", group: "markets", url: "https://investinglive.com/feed/news" },
  { id: "reuters", name: "Reuters", group: "markets", url: gnews("site:reuters.com (markets OR economy OR fed OR crypto) when:1d") },
  { id: "bloomberg", name: "Bloomberg", group: "markets", url: gnews("site:bloomberg.com (markets OR economy OR fed OR crypto) when:1d") },
  { id: "coindesk", name: "CoinDesk", group: "crypto", url: "https://www.coindesk.com/arc/outboundfeeds/rss/" },
  { id: "theblock", name: "The Block", group: "crypto", url: "https://www.theblock.co/rss.xml" },
  { id: "cointelegraph", name: "Cointelegraph", group: "crypto", url: "https://cointelegraph.com/rss" },
  { id: "decrypt", name: "Decrypt", group: "crypto", url: "https://decrypt.co/feed" },
];

const GROUPS: NewsGroup[] = ["policy", "markets", "crypto"];

export function newsFeedsFromEnv(v: string | undefined): NewsFeed[] {
  const s = v?.trim();
  if (!s) return NEWS_FEEDS;
  if (s.toLowerCase() === "off") return [];
  const out: NewsFeed[] = [];
  for (const part of s.split(",")) {
    const [id, group, url] = part.split("|").map((x) => x.trim());
    if (!id || !url || !/^https:\/\//i.test(url) || !GROUPS.includes(group as NewsGroup)) continue;
    out.push({ id, name: NEWS_FEEDS.find((x) => x.id === id)?.name ?? id, group: group as NewsGroup, url });
  }
  return out;
}

export const NEWS = {
  /** Headlines this old at most. */
  hours: 24,
  maxHours: 48,
  /** At most this many items per feed, then this many in all (newest first). */
  perFeed: 20,
  max: 150,
  /** In-process cache for the headlines. */
  cacheMs: 5 * 60_000,
  calendarBackH: 24,
  calendarDays: 7,
};

export type Headline = { at: string; title: string; source: string; feed: string; group: NewsGroup; link?: string; shock?: true };
export type FeedStatus = { id: string; name: string; ok: boolean; items: number };
export type CalendarLine = { at: string; name: string; kind: string; impact: string; approx?: true; note?: string };

export type Briefing = {
  generatedAt: string;
  /** Headlines from the last `hours`, newest first. */
  hours: number;
  headlines: Headline[];
  feeds: FeedStatus[];
  macro: { asOf: string | null; lines: string[]; tells: { on: number; of: number; items: Tell[] } | null; gaps: MacroGap[]; error?: string };
  calendar: { note: string; events: CalendarLine[] };
};

const norm = (t: string) => t.toLowerCase().replace(/[^a-z0-9 ]+/g, "").replace(/\s+/g, " ").trim();

type FeedRead = { feed: NewsFeed; ok: boolean; items: FeedItem[] };
/** Reads every feed, one fetch each, in parallel. Never throws. */
const readFeeds = (feeds: NewsFeed[], f: typeof fetch): Promise<FeedRead[]> =>
  Promise.all(feeds.map(async (feed) => {
    const r = await fetchFeeds([feed.url], f).catch(() => ({ items: [] as FeedItem[], failed: [feed.url] }));
    return { feed, ok: r.failed.length === 0, items: r.items };
  }));

/** Reads every feed and keeps what was published in the last `hours`. */
export const collectHeadlines = async (feeds: NewsFeed[], now: number, hours: number, f: typeof fetch = fetch) => headlinesOf(await readFeeds(feeds, f), now, hours);

function headlinesOf(per: FeedRead[], now: number, hours: number): { headlines: Headline[]; feeds: FeedStatus[] } {
  const from = now - hours * 3_600_000;
  const best = new Map<string, Headline & { t: number }>();
  const status: FeedStatus[] = [];
  for (const { feed, ok, items } of per) {
    const fresh = items.filter((x) => x.at >= from && x.at <= now + 5 * 60_000).slice(0, NEWS.perFeed);
    status.push({ id: feed.id, name: feed.name, ok, items: fresh.length });
    for (const it of fresh) {
      const k = norm(it.title);
      const prev = best.get(k);
      if (prev && prev.t >= it.at) continue;
      const h: Headline & { t: number } = { t: it.at, at: new Date(it.at).toISOString(), title: it.title, source: feed.name, feed: feed.id, group: feed.group };
      if (it.link) h.link = it.link;
      if (isShock(it.title)) h.shock = true;
      best.set(k, h);
    }
  }
  const headlines = [...best.values()].sort((a, b) => b.t - a.t).slice(0, NEWS.max).map(({ t: _t, ...h }) => h);
  return { headlines, feeds: status };
}

/** The upstream reads. They do not depend on the window asked for, so no caller can add to them. */
const newsReads = (env: Record<string, string | undefined>, f: typeof fetch) => ({
  feeds: kept(NEWS.cacheMs, () => readFeeds(newsFeedsFromEnv(env.NEWS_FEEDS), f), (per) => !per.some((x) => x.ok)),
  // getMacro keeps its answer itself: this only has callers at the same moment share one read.
  macro: kept(MACRO_SHARE_MS, (now) => getMacro(f, new Date(now))),
  events: kept(NEWS.cacheMs, () => loadEvents(env, f)),
});
const MACRO_SHARE_MS = 60_000;
let cache: { key: string; reads: ReturnType<typeof newsReads> } | null = null;
export const resetNewsCache = () => {
  cache = null;
};

export type BriefingDeps = { env?: Record<string, string | undefined>; fetch?: typeof fetch; now?: number; hours?: number };

/** The whole briefing. Each part fails alone: a dead part is an empty list with a note, never an error. */
export async function getBriefing(d: BriefingDeps = {}): Promise<Briefing> {
  const env = d.env ?? {};
  const f = d.fetch ?? fetch;
  const now = d.now ?? Date.now();
  const hours = Math.min(NEWS.maxHours, Math.max(1, Math.round(d.hours ?? NEWS.hours)));
  const key = env.NEWS_FEEDS ?? "";
  if (cache?.key !== key) cache = { key, reads: newsReads(env, f) };
  const reads = cache.reads;

  const news = reads.feeds(now).then(({ v }) => headlinesOf(v, now, hours));
  const macro = reads.macro(now).then(
    ({ v: m }) => ({ asOf: m.asOf, lines: m.lines, tells: m.tells, gaps: m.gaps }),
    (e: unknown) => ({ asOf: null, lines: [], tells: null, gaps: [], error: e instanceof Error ? e.message : String(e) }),
  );
  const cal = reads.events(now).then(({ v: c }) => {
    const lo = now - NEWS.calendarBackH * 3_600_000;
    const hi = now + NEWS.calendarDays * 86_400_000;
    return { note: c.note, events: c.events.filter((e) => e.t >= lo && e.t <= hi).map(calLine) };
  }, (e: unknown) => ({ note: `failed: ${e instanceof Error ? e.message : String(e)}`, events: [] as CalendarLine[] }));

  const [n, m, c] = await Promise.all([news, macro, cal]);
  return { generatedAt: new Date(now).toISOString(), hours, headlines: n.headlines, feeds: n.feeds, macro: m, calendar: c };
}

function calLine(e: CalEvent): CalendarLine {
  const out: CalendarLine = { at: new Date(e.t).toISOString(), name: e.name, kind: e.kind, impact: e.impact };
  if (e.approx) out.approx = true;
  if (e.note) out.note = e.note;
  return out;
}

const hhmm = (iso: string) => `${iso.slice(5, 10)} ${iso.slice(11, 16)}Z`;

/** The briefing as plain text, one item a line, for a reader that wants lines and not JSON. */
export function briefingText(b: Briefing): string {
  const out: string[] = [`Tradespace macro and news briefing, generated ${b.generatedAt}`, ""];
  const failed = b.feeds.filter((x) => !x.ok).map((x) => x.name);
  out.push(`HEADLINES (last ${b.hours}h, newest first; ${b.feeds.length - failed.length} of ${b.feeds.length} feeds read${failed.length ? `; failed: ${failed.join(", ")}` : ""})`);
  if (!b.headlines.length) out.push("none");
  for (const h of b.headlines) out.push(`${hhmm(h.at)} | ${h.group} | ${h.source} | ${h.shock ? "SHOCK | " : ""}${h.title}${h.link ? ` | ${h.link}` : ""}`);
  out.push("", `MACRO (as of ${b.macro.asOf ?? "n/a"}${b.macro.tells ? `; risk-off tells ${b.macro.tells.on} of ${b.macro.tells.of}` : ""})`);
  if (b.macro.error) out.push(`failed: ${b.macro.error}`);
  out.push(...b.macro.lines);
  out.push("", `CALENDAR (24h back to 7 days on, UTC; ${b.calendar.note})`);
  if (!b.calendar.events.length) out.push("none");
  for (const e of b.calendar.events) out.push(`${hhmm(e.at)} | ${e.impact} | ${e.name}${e.approx ? " (time approx)" : ""}${e.note ? ` | ${e.note}` : ""}`);
  return out.join("\n");
}
