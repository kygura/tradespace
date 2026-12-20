// The CEX feed: Binance and Bybit read on a host they answer (Fly, Frankfurt), written to the shared store as one
// document, and read by the radar watch wherever it runs (Ample's US address gets 451 and 403 from both). Every value
// carries the venue and the time it was fetched; the watch uses a value only while it is fresher than
// RADAR_FEED_MAX_AGE ("15m" by default) and stamps it "<venue> via feed" (docs/radar-watch.md "Sources").
//
//   RADAR_ROLE=cexfeed bun run watch    (Fly's command, after the cutover) loops every RADAR_INTERVAL_SEC
import { pool, settle, type Fetch } from "../http.ts";
import { binanceFunding, binanceLongShort, binanceOiHistory, binanceTakerFlow } from "../sources/binance.ts";
import { bybitFunding, bybitLongShort, bybitOiHistory } from "../sources/bybit.ts";
import { binanceSymbol, bybitSymbol } from "../sources/symbols.ts";
import { parseTimeframe } from "../timeframe.ts";
import type { OiPoint } from "../types.ts";

export const CEX_FEED_KEY = "watch:cexfeed";
/** The hourly OI series, apart from the 5m document: it changes once an hour and is most of the bytes, so the writer
 * sends it only when it changed and the reader fetches it only when the document's `oi1hAt` moved. */
export const CEX_FEED_1H_KEY = "watch:cexfeed:1h";

const isOn = (v: string | undefined) => /^(1|true|on|yes)$/i.test(v?.trim() ?? "");
/** RADAR_CEX_FEED=1 on the watch that reads the feed (Ample): off by default, so relying on Fly is always opt-in. */
export const cexFeedReadOn = (env: Record<string, string | undefined>) => isOn(env.RADAR_CEX_FEED) || !!cexFeedUrl(env);
/** RADAR_CEX_FEED_URL: read the feed over HTTP (api/cexfeed.ts, a Vercel Function in Frankfurt) instead of the store.
 * Set on Ample since the store moved there and Fly, which wrote the store copy, was stopped. */
export const cexFeedUrl = (env: Record<string, string | undefined>): string | null => env.RADAR_CEX_FEED_URL?.trim() || null;

/** One read of the feed from RADAR_CEX_FEED_URL: the document with its hourly series inline, or null when the answer is
 * not a feed. Throws on a network or HTTP error, like a store read. */
export async function fetchFeedUrl(url: string, f: Fetch = fetch): Promise<CexFeed | null> {
  const res = await f(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(45_000) });
  if (!res.ok) throw new Error(`cexfeed ${res.status}`);
  const v = (await res.json()) as unknown;
  return isCexFeed(v) ? v : null;
}
/** RADAR_STANDBY_FEED=1 on a watch that writes the feed while it stands down for the server's lease (Fly): off by
 * default. RADAR_ROLE=cexfeed is the other, feed-only way to write it. */
export const standbyFeedOn = (env: Record<string, string | undefined>) => isOn(env.RADAR_STANDBY_FEED);

type Stamped<T> = T & { at: string };
export type CexFeedCoin = {
  funding?: { binance?: Stamped<{ apr: number }>; bybit?: Stamped<{ apr: number }> };
  /** OI in coins at 15m, 25h (Binance, else Bybit). */
  oi15m?: Stamped<{ venue: "binance" | "bybit"; points: OiPoint[] }>;
  /** OI in coins hourly, 7 days (Binance, else Bybit); refetched once an hour. */
  oi1h?: Stamped<{ venue: "binance" | "bybit"; points: OiPoint[] }>;
  longShort?: Stamped<{ binanceAccounts: number | null; binanceTop: number | null; bybitAccounts: number | null }>;
  /** Binance taker buy and sell (coins) per 5m, the last 4h. */
  taker?: Stamped<{ venue: "binance"; rows: Array<{ t: number; buy: number; sell: number }> }>;
};
/** `oi1hAt`: set when the hourly series sit under CEX_FEED_1H_KEY instead of on each coin (the newest series' time). */
export type CexFeed = { v: 1; at: string; coins: Record<string, CexFeedCoin>; venues: Record<string, string>; oi1hAt?: string };
export type CexFeedHourly = { at: string; coins: Record<string, NonNullable<CexFeedCoin["oi1h"]>> };

/** The document as stored and the hourly series apart (null when no coin has one). Pure. */
export function splitFeed(doc: CexFeed): { main: CexFeed; hourly: CexFeedHourly | null } {
  const hourly: CexFeedHourly["coins"] = {};
  const coins: Record<string, CexFeedCoin> = {};
  for (const [coin, c] of Object.entries(doc.coins)) {
    const { oi1h, ...rest } = c;
    if (oi1h) hourly[coin] = oi1h;
    coins[coin] = rest;
  }
  const ats = Object.values(hourly).map((x) => x.at).sort();
  if (!ats.length) return { main: { ...doc, coins }, hourly: null };
  const at = ats[ats.length - 1]!;
  return { main: { ...doc, coins, oi1hAt: at }, hourly: { at, coins: hourly } };
}

/** The hourly series put back on the document's coins (a document that still carries them inline is returned as it is). Pure. */
export function mergeFeed(main: CexFeed, hourly: CexFeedHourly | null): CexFeed {
  if (!main.oi1hAt || !hourly) return main;
  const coins = Object.fromEntries(Object.entries(main.coins).map(([coin, c]) => [coin, hourly.coins[coin] ? { ...c, oi1h: hourly.coins[coin] } : c]));
  return { ...main, coins };
}

export const isCexFeedHourly = (x: unknown): x is CexFeedHourly => !!x && typeof x === "object" && typeof (x as CexFeedHourly).at === "string" && typeof (x as CexFeedHourly).coins === "object";

export const isCexFeed = (x: unknown): x is CexFeed => !!x && typeof x === "object" && (x as CexFeed).v === 1 && typeof (x as CexFeed).coins === "object";

/** One pass over the coins with CEX perps. Keeps the previous hourly OI while it is from this UTC hour. */
export async function fetchCexFeed(coins: string[], f: Fetch, now: number, prev: CexFeed | null): Promise<CexFeed> {
  const at = new Date(now).toISOString();
  const venues: Record<string, string> = {};
  const note = (k: string, r: { ok: boolean; error?: string }) => {
    if (!r.ok) venues[k] ??= `failed: ${r.error}`;
    else venues[k] ??= "ok";
  };
  const [bn, bb] = await Promise.all([settle(binanceFunding(f)), settle(bybitFunding(f))]);
  note("binance:funding", bn);
  note("bybit:funding", bb);
  const hour = Math.floor(now / 3_600_000);
  const out: Record<string, CexFeedCoin> = {};
  await pool(coins, 3, async (coin) => {
    const was = prev?.coins[coin];
    const hourFresh = was?.oi1h && Math.floor(Date.parse(was.oi1h.at) / 3_600_000) === hour;
    const [oi15, ls, lsBb, taker, oi1h] = await Promise.all([
      settle(binanceOiHistory(coin, 100, f, "15m").catch(() => bybitOiHistory(coin, 100, f, "15min").then((p) => ({ bybit: p })))),
      settle(binanceLongShort(coin, f)),
      settle(bybitLongShort(coin, f)),
      settle(binanceTakerFlow(coin, 48, f)),
      hourFresh ? Promise.resolve({ ok: true as const, value: null }) : settle(binanceOiHistory(coin, 168, f, "1h").catch(() => bybitOiHistory(coin, 168, f, "1h").then((p) => ({ bybit: p })))),
    ]);
    for (const [k, r] of [["oi:15m", oi15], ["binance:ls", ls], ["bybit:ls", lsBb], ["binance:taker", taker], ["oi:1h", oi1h]] as const) note(k, r);
    const c: CexFeedCoin = {};
    const bf = bn.ok ? bn.value.get(binanceSymbol(coin)) : undefined;
    const yf = bb.ok ? bb.value.get(bybitSymbol(coin)) : undefined;
    if (bf || yf) c.funding = { ...(bf ? { binance: { apr: bf.apr, at } } : {}), ...(yf ? { bybit: { apr: yf.apr, at } } : {}) };
    const series = (v: OiPoint[] | { bybit: OiPoint[] }) => (Array.isArray(v) ? { venue: "binance" as const, points: v } : { venue: "bybit" as const, points: v.bybit });
    if (oi15.ok && series(oi15.value).points.length) c.oi15m = { ...series(oi15.value), at };
    if (oi1h.ok && oi1h.value && series(oi1h.value).points.length) c.oi1h = { ...series(oi1h.value), at };
    else if (was?.oi1h && (hourFresh || !oi1h.ok)) c.oi1h = was.oi1h;
    if (ls.ok || lsBb.ok) c.longShort = { binanceAccounts: ls.ok ? ls.value.accounts : null, binanceTop: ls.ok ? ls.value.topPositions : null, bybitAccounts: lsBb.ok ? lsBb.value : null, at };
    if (taker.ok && taker.value.length) c.taker = { venue: "binance", rows: taker.value, at };
    out[coin] = c;
  });
  return { v: 1, at, coins: out, venues };
}

/** The feed's values for one coin that are fresh enough to use, by reading. */
export function freshFrom(feed: CexFeed | null, coin: string, now: number, maxAgeMs: number): CexFeedCoin {
  const c = feed?.coins[coin];
  if (!c) return {};
  const ok = <T extends { at: string }>(x: T | undefined): T | undefined => (x && now - Date.parse(x.at) <= maxAgeMs ? x : undefined);
  // The hourly series is refetched once an hour: it stays good for the hour after it was read.
  const ok1h = <T extends { at: string }>(x: T | undefined): T | undefined => (x && now - Date.parse(x.at) <= Math.max(maxAgeMs, 75 * 60_000) ? x : undefined);
  const funding = c.funding ? { binance: ok(c.funding.binance), bybit: ok(c.funding.bybit) } : undefined;
  return { funding, oi15m: ok(c.oi15m), oi1h: ok1h(c.oi1h), longShort: ok(c.longShort), taker: ok(c.taker) };
}

export const feedMaxAgeMs = (env: Record<string, string | undefined>): number => (parseTimeframe(env.RADAR_FEED_MAX_AGE?.trim() || "15m") ?? 15) * 60_000;

/** A read-only reader of the feed for hosts that are not the watch (the scan on Vercel and in the desk): the document at
 * most once per RADAR_FEED_MAX_AGE, the hourly series only when the document's `oi1hAt` moved since the last read.
 * Null when the store has none or cannot be read. Never throws. */
export function createCexFeedReader(kv: { get(key: string): Promise<unknown> } | null, env: Record<string, string | undefined> = {}, f: Fetch = fetch): (now: number) => Promise<CexFeed | null> {
  const every = feedMaxAgeMs(env);
  const url = cexFeedUrl(env);
  let doc: CexFeed | null = null;
  let docAt = 0;
  let hourly: CexFeedHourly | null = null;
  return async (now: number) => {
    if (doc && now - docAt < every && now >= docAt) return mergeFeed(doc, hourly);
    if (url) {
      try {
        const v = await fetchFeedUrl(url, f);
        if (v) {
          doc = v;
          docAt = now;
          hourly = null;
        }
      } catch {
        /* the last good copy below */
      }
      return doc ? mergeFeed(doc, hourly) : null;
    }
    if (!kv) return null;
    try {
      const v = await kv.get(CEX_FEED_KEY);
      if (!isCexFeed(v)) return null;
      if (v.oi1hAt && hourly?.at !== v.oi1hAt) {
        const h = await kv.get(CEX_FEED_1H_KEY).catch(() => null);
        if (isCexFeedHourly(h)) hourly = h;
      }
      doc = v;
      docAt = now;
      return mergeFeed(v, hourly);
    } catch {
      return doc ? mergeFeed(doc, hourly) : null;
    }
  };
}
