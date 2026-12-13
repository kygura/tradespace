// Wire shocks: headlines from public RSS and Atom feeds that name a shock to the market (a hack, a halt, sanctions, an
// emergency meeting, a quantum-break-crypto story like Dec 3). Ported from propr-desk's agent/src/rss.ts and retuned
// for crypto: there a shock refreshed the agent's news digest, here it queues one high `wire_shock` item that wakes the
// routine past the floor (wake.ts), so a headline the tape has not priced yet reaches the desk within one watch tick.
// Fixed code, no model: a regex reads titles. Never throws; a feed that fails is skipped and named in the note.
import type { PricedIn, PricedInLookup } from "./priced-in.ts";
import type { QueuedSignal } from "./queue.ts";
import { deskItem } from "./queue.ts";

export const DEFAULT_FEEDS: string[] = [
  "https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=100003114",
  "https://feeds.content.dowjones.io/public/rss/mw_topstories",
  "https://www.coindesk.com/arc/outboundfeeds/rss/",
  "https://news.google.com/rss/search?q=bitcoin+OR+crypto+OR+stablecoin+OR+tether+OR+binance+OR+%22federal+reserve%22+when:6h&hl=en-US&gl=US&ceid=US:en",
  "https://news.google.com/rss/search?q=%22emergency+meeting%22+OR+%22trading+halt%22+OR+sanctions+OR+default+OR+quantum+encryption+when:6h&hl=en-US&gl=US&ceid=US:en",
];

/** RADAR_WIRE_FEEDS (comma separated URLs), or the defaults; "off" turns the wire off. */
export function feedsFromEnv(v: string | undefined): string[] {
  if (v?.trim().toLowerCase() === "off") return [];
  return v?.trim() ? v.split(",").map((s) => s.trim()).filter(Boolean) : DEFAULT_FEEDS;
}

export interface FeedItem { title: string; source: string; at: number; link?: string }

// Market-wide shocks, plus the crypto ones (an exchange hack, a depeg, a halted chain). Words that headline every day
// ("crash", "plunges", "tariffs") are left out: on their own they are noise the tape already shows.
const SHOCK = /\b(hack(ed)?|exploit(ed)?|drained|depeg(ged|s)?|insolven\w*|bankrupt\w*|withdrawals? (halted|paused|suspended)|trading halt|halts? trading|circuit breaker|emergency (meeting|rate|cut)|default(s|ed)? on|sanctions? on|invasion|missile strike|blockade|embargo|delist(s|ed|ing)?|seized|frozen funds|outage)\b/i;
// Quantum and cryptography count only together: a quantum research headline alone is not a market shock.
const QUANTUM = /\bquantum\b.*\b(encryption|rsa|cryptograph\w*|elliptic|bitcoin|crack\w*|break\w*|post-quantum)\b|\b(encryption|rsa|cryptograph\w*|bitcoin)\b.*\bquantum\b/i;

export const isShock = (title: string) => SHOCK.test(title) || QUANTUM.test(title);

/** Strips CDATA and decodes entities (&amp; first, so "&amp;#x2019;" ends as an apostrophe). */
function clean(raw: string): string {
  const code = (n: number) => (Number.isInteger(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : "");
  return raw
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, h: string) => code(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d: string) => code(parseInt(d, 10)))
    .replace(/<[^>]+>/g, "")
    .replace(/\s+/g, " ").trim();
}

const tag = (block: string, name: string) => block.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, "i"))?.[1];

/** An item's link: RSS <link>text</link> or Atom <link href="...">; only http(s), else none. */
function linkOf(block: string): string | undefined {
  const raw = clean(tag(block, "link") ?? "") || block.match(/<link\b[^>]*\bhref=["']([^"']+)["']/i)?.[1]?.replace(/&amp;/g, "&") || "";
  return /^https?:\/\//i.test(raw) ? raw.slice(0, 500) : undefined;
}

/** RSS <item> and Atom <entry>: title, date and link. An item with no title or an unreadable date is dropped. */
export function parseFeed(xml: string, source: string): FeedItem[] {
  const out: FeedItem[] = [];
  for (const [, block] of xml.matchAll(/<(?:item|entry)(?:\s[^>]*)?>([\s\S]*?)<\/(?:item|entry)>/gi)) {
    const title = clean(tag(block!, "title") ?? "").slice(0, 300);
    const at = Date.parse(clean(tag(block!, "pubDate") ?? tag(block!, "updated") ?? tag(block!, "published") ?? tag(block!, "dc:date") ?? ""));
    const link = linkOf(block!);
    if (title && Number.isFinite(at)) out.push(link ? { title, source, at, link } : { title, source, at });
  }
  return out;
}

const norm = (t: string) => t.toLowerCase().replace(/[^a-z0-9 ]+/g, "").replace(/\s+/g, " ").trim();

/** Every feed in parallel (8 s each), titles deduped, newest first. Never throws. */
export async function fetchFeeds(urls: string[], fetchImpl: typeof fetch = fetch): Promise<{ items: FeedItem[]; failed: string[] }> {
  const res = await Promise.allSettled(urls.map(async (url) => {
    const r = await fetchImpl(url, { signal: AbortSignal.timeout(8000), headers: { "User-Agent": "Mozilla/5.0 (compatible; tradespace-watch)" } });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return parseFeed(await r.text(), new URL(url).hostname);
  }));
  const best = new Map<string, FeedItem>();
  const failed: string[] = [];
  res.forEach((x, i) => {
    if (x.status === "rejected") return void failed.push(new URL(urls[i]!).hostname);
    for (const it of x.value) {
      const k = norm(it.title), seen = best.get(k);
      if (!seen || it.at > seen.at) best.set(k, it);
    }
  });
  return { items: [...best.values()].sort((a, b) => b.at - a.at), failed };
}

/** A shock is queued only this fresh: an old headline the feeds still carry is not news. */
export const WIRE_MAX_AGE_MS = 45 * 60_000;
/** At most one wire item per this gap, against a burst of rewrites of the same story. */
export const WIRE_GAP_MS = 30 * 60_000;
/** The feeds are read this often (the watch ticks every 5 min). */
export const WIRE_TTL_MS = 5 * 60_000;

export interface WireState { lastAt: number | null; seen: string[] }
export const emptyWire = (): WireState => ({ lastAt: null, seen: [] });

/** The one wire_shock item this tick queues, or none. Pure. New shock titles inside WIRE_MAX_AGE_MS, not seen before;
 * the newest leads and the others ride in its detail. The first read after a restart only learns (`seen` empty):
 * headlines already out when the process started are not news to queue. */
/** Watched coins a headline names by symbol (whole word, as written, three letters or more), at most WIRE_MAX_COINS. */
export const WIRE_MAX_COINS = 4;
export function namedCoins(title: string, coins: string[]): string[] {
  return coins.filter((c) => c.length >= 3 && new RegExp(`(^|[^A-Za-z0-9])${c.replace(/[^A-Za-z0-9]/g, "\\$&")}([^A-Za-z0-9]|$)`).test(title)).slice(0, WIRE_MAX_COINS);
}

/** Priced-in per headline: on the market (BTC, every headline) and on each watched coin it names, since the headline's
 * own time (src/watch/priced-in.ts). A coin the watch does not hold is left out; one it holds without bars that far back
 * is null. */
export type WirePricing = { lookup: PricedInLookup; coins: string[]; market: string };
function pricing(title: string, at: number, p: WirePricing): Record<string, PricedIn | null> {
  const coins = [...new Set([p.market, ...namedCoins(title, p.coins)])].filter((c) => p.coins.includes(c));
  return Object.fromEntries(coins.map((c) => [c, p.lookup(c, at)]));
}

export function wireItems(items: FeedItem[], s: WireState, now: number, priced?: WirePricing): { items: QueuedSignal[]; state: WireState } {
  const shocks = items.filter((x) => now - x.at <= WIRE_MAX_AGE_MS && x.at <= now + 5 * 60_000 && isShock(x.title));
  const keys = shocks.map((x) => norm(x.title));
  const fresh = shocks.filter((_, i) => !s.seen.includes(keys[i]!));
  const seen = [...new Set([...keys, ...s.seen])].slice(0, 200);
  const learning = s.lastAt === null && s.seen.length === 0;
  if (learning) return { items: [], state: { lastAt: now - WIRE_GAP_MS, seen } };
  if (!fresh.length || (s.lastAt !== null && now - s.lastAt < WIRE_GAP_MS)) return { items: [], state: { ...s, seen: fresh.length ? s.seen : seen } };
  const lead = fresh[0]!;
  const at = new Date(now).toISOString();
  const item = deskItem({
    id: `wire|${norm(lead.title).slice(0, 80)}`,
    kind: "wire_shock",
    severity: "high",
    coin: "",
    at,
    text: `wire: ${lead.source} ${new Date(lead.at).toISOString().slice(11, 16)}Z: ${lead.title}`,
    detail: { headlines: fresh.slice(0, 8).map((x) => ({ source: x.source, at: new Date(x.at).toISOString(), title: x.title, ...(priced ? { pricedIn: pricing(x.title, x.at, priced) } : {}) })) },
  });
  return { items: [item], state: { lastAt: now, seen } };
}
