// The collectors: everything the thesis reads before the model searches the web on its own. Each one is keyless and
// optional; a failure is a note, never a failed run.
//   glassnode   the newest "Week On-chain" report and other posts from the last 8 days, full text (RSS, then the
//               Ghost sitemap, then this and last ISO week's URL guessed from the slug)
//   feeds       INTEL_FEEDS: more RSS/Atom feeds, comma-separated (recent items, summary only)
//   notion      the Weekly Tape page, when NOTION_TOKEN and INTEL_NOTION_PAGE_ID are set (his notes, counted lightly)
//   market      one data snapshot per source, for the metrics Glassnode's reports lean on, from free sources and the
//               desk's own clients (src/sources/, src/cycle/sources.ts) where it already has them:
//                 on-chain    STH/LTH realized price, STH-SOPR, NUPL, spot ETF flows (bitcoin-data.com, as the cycle
//                             model reads it); realized price, MVRV, realized cap change, exchange flows (CoinMetrics
//                             community; exchange flows only if the tier serves them)
//                 derivatives funding on Hyperliquid, Binance, Bybit and OKX, OI change, OKX liquidations (the scan's
//                             clients); Deribit DVOL, option OI, put/call and 30-day skew
//                 book        BTC bid and ask depth near the mid on Coinbase and Hyperliquid
//                 macro       Treasury 2y and 10y and the broad dollar (FRED, keyless CSV), the week's US calendar
//                 sentiment   Fear & Greed, DefiLlama stablecoin supply, CoinGecko dominance, Coinbase vs OKX spot
//               plus the desk's regime read (structure and cycle overlay)
import { getJson, postJson, settle, type Fetch } from "../http.ts";
import { fetchBitcoinData } from "../cycle/sources.ts";
import { oiChange } from "../features.ts";
import { fetchFred } from "../macro.ts";
import { loadEvents } from "./events.ts";
import { windowsNow } from "./windows.ts";
import { binanceFunding, binanceOiHistory } from "../sources/binance.ts";
import { bybitFunding, bybitOiHistory } from "../sources/bybit.ts";
import { hlContexts, hlUrl } from "../sources/hyperliquid.ts";
import { closeAtOrBefore, okxBars1h, okxFunding, okxLiquidations } from "../sources/okx.ts";
import { relayDesk, relayFunding, relayOiCoins } from "../sources/relay.ts";
import { okxSpotInst } from "../sources/symbols.ts";
import { tapeSnapshot } from "../tape/index.ts";
import { binanceSymbol, bybitSymbol } from "../sources/symbols.ts";
import type { FundingQuote, OiPoint, Venue } from "../types.ts";
import { ONCHAIN_METRICS, bookDepth, cmValuation, depthLine, exchangeFlowRead, onchainRead, optionSkew, valuationRead, type Level, type OptionSummary, type Row } from "./core/metrics.ts";
import type { HlCtx } from "../types.ts";
import { CORE } from "../config.ts";
import { regimeRow } from "../feed.ts";
import type { Report } from "../types.ts";
import { urlKey } from "./core/build.ts";
import { sourceFor, hostOf } from "./core/sources.ts";
import { articleText, cleanUrl, pageTitle, parseFeed, sitemapUrls, weekOnchainSlug, type FeedItem } from "./core/text.ts";
import type { Evidence } from "./core/types.ts";

type Env = Record<string, string | undefined>;
const DAY = 86_400_000;
const UA = { "user-agent": "tradespace-intel/1.0 (+https://github.com)", accept: "text/html,application/xml,application/rss+xml,*/*" };
const TIMEOUT_MS = 20_000;
const r2 = (x: number) => Math.round(x * 100) / 100;

export const GLASSNODE_BASE = "https://research.glassnode.com";

export async function getText(url: string, fetchFn: Fetch = fetch, init: RequestInit = {}): Promise<string> {
  const r = await fetchFn(url, { ...init, headers: { ...UA, ...(init.headers as Record<string, string> | undefined) }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!r.ok) throw new Error(`${hostOf(url) ?? url} ${r.status}`);
  return r.text();
}

export const evidenceId = (source: string, url: string | null, at: string) => (url ? `${source}:${urlKey(url)}` : `${source}:${at.slice(0, 10)}`);

export type CollectResult = { evidence: Evidence[]; notes: string[] };
export type CollectDeps = {
  env: Env;
  now: number;
  fetchFn?: Fetch;
  hlContextsFn?: (f?: Fetch) => Promise<HlCtx[]>;
  /** The desk's stored regime read (journal meta), if any. */
  regime?: Report["regime"] | null;
};

// ---- Glassnode ---------------------------------------------------------------------------------------------------

const isWeekly = (u: string) => /\/the-week-onchain-week-\d+-\d{4}\/?$/i.test(u);

async function glassnodeCandidates(fetchFn: Fetch, now: number, notes: string[]): Promise<FeedItem[]> {
  try {
    const items = parseFeed(await getText(`${GLASSNODE_BASE}/rss/`, fetchFn));
    if (items.length) return items;
    notes.push("Glassnode RSS was empty.");
  } catch (e) {
    notes.push(`Glassnode RSS failed (${e instanceof Error ? e.message : String(e)}).`);
  }
  try {
    const urls = sitemapUrls(await getText(`${GLASSNODE_BASE}/sitemap-posts.xml`, fetchFn)).filter(isWeekly);
    if (urls.length) return urls.slice(0, 3).map((url) => ({ title: "", url, published: null, summary: "" }));
    notes.push("Glassnode sitemap had no weekly reports.");
  } catch (e) {
    notes.push(`Glassnode sitemap failed (${e instanceof Error ? e.message : String(e)}).`);
  }
  // Last resort: guess the slug. Glassnode's number trails the ISO week it is published in by one (Week 46 came out on
  // Tuesday Nov 17, 2026, ISO week 47), so last week's number first, then this week's.
  return [now - 7 * DAY, now].map((t) => ({ title: "", url: `${GLASSNODE_BASE}/${weekOnchainSlug(t)}/`, published: null, summary: "" }));
}

export async function collectGlassnode(deps: CollectDeps): Promise<CollectResult> {
  const fetchFn = deps.fetchFn ?? fetch;
  const notes: string[] = [];
  const collected = new Date(deps.now).toISOString();
  const all = await glassnodeCandidates(fetchFn, deps.now, notes);
  // The newest weekly report, plus other posts from the last 8 days (at most 3 pages in all).
  const recent = (i: FeedItem) => !i.published || deps.now - Date.parse(i.published) < 8 * DAY;
  const weekly = all.filter((i) => isWeekly(i.url));
  const picks = [...weekly.slice(0, 1), ...all.filter((i) => !isWeekly(i.url) && recent(i)).slice(0, 2)];
  if (!weekly.length) notes.push("No Glassnode weekly report found.");
  const evidence: Evidence[] = [];
  for (const it of picks) {
    const r = await settle(getText(it.url, fetchFn));
    if (!r.ok) {
      notes.push(`Glassnode ${it.url} failed (${r.error}).`);
      continue;
    }
    const text = articleText(r.value);
    if (text.length < 400) {
      notes.push(`Glassnode ${it.url} had too little text to read.`);
      continue;
    }
    const url = cleanUrl(it.url);
    evidence.push({
      id: evidenceId("glassnode", url, collected),
      source: "glassnode",
      kind: "onchain_research",
      title: it.title || pageTitle(r.value) || "Glassnode report",
      url,
      published: it.published,
      collected,
      text,
    });
  }
  return { evidence, notes };
}

// ---- Other feeds -------------------------------------------------------------------------------------------------

export const feedList = (env: Env) =>
  (env.INTEL_FEEDS ?? "")
    .split(/[,\s]+/)
    .map((s) => s.trim())
    .filter((s) => /^https:\/\//i.test(s))
    .slice(0, 12);

export async function collectFeeds(deps: CollectDeps): Promise<CollectResult> {
  const fetchFn = deps.fetchFn ?? fetch;
  const notes: string[] = [];
  const evidence: Evidence[] = [];
  const collected = new Date(deps.now).toISOString();
  for (const feed of feedList(deps.env)) {
    const r = await settle(getText(feed, fetchFn));
    if (!r.ok) {
      notes.push(`Feed ${hostOf(feed)} failed (${r.error}).`);
      continue;
    }
    const items = parseFeed(r.value).filter((i) => !i.published || deps.now - Date.parse(i.published) < 8 * DAY).slice(0, 3);
    for (const it of items) {
      const url = cleanUrl(it.url);
      const def = sourceFor("", url);
      const source = def?.id ?? `web:${hostOf(url)}`;
      evidence.push({ id: evidenceId(source, url, collected), source, kind: def?.kind ?? "analyst", title: it.title, url, published: it.published, collected, text: it.summary || it.title });
    }
  }
  return { evidence, notes };
}

// ---- The Weekly Tape in Notion -----------------------------------------------------------------------------------

type NotionBlock = { id: string; type: string; has_children?: boolean; [k: string]: unknown };
const richText = (rt: unknown): string => (Array.isArray(rt) ? rt.map((t) => (t && typeof t === "object" ? String((t as { plain_text?: string }).plain_text ?? "") : "")).join("") : "");

function blockLine(b: NotionBlock): string {
  const body = b[b.type] as Record<string, unknown> | undefined;
  if (!body) return "";
  if (b.type === "table_row") return `| ${(Array.isArray(body.cells) ? body.cells : []).map(richText).join(" | ")} |`;
  const t = richText(body.rich_text);
  if (!t) return "";
  if (b.type.startsWith("heading_")) return `\n${"#".repeat(Number(b.type.slice(-1)) + 1)} ${t}`;
  if (b.type === "bulleted_list_item" || b.type === "numbered_list_item" || b.type === "to_do") return `- ${t}`;
  return t;
}

export async function notionText(token: string, pageId: string, fetchFn: Fetch = fetch, maxChars = 30_000): Promise<string> {
  const headers = { authorization: `Bearer ${token}`, "notion-version": "2022-06-28" };
  const lines: string[] = [];
  let size = 0;
  const walk = async (id: string, depth: number) => {
    let cursor: string | undefined;
    do {
      const q = new URLSearchParams({ page_size: "100", ...(cursor ? { start_cursor: cursor } : {}) });
      const page = await getJson<{ results: NotionBlock[]; has_more: boolean; next_cursor: string | null }>(`https://api.notion.com/v1/blocks/${id}/children?${q}`, { headers }, fetchFn);
      for (const b of page.results) {
        const l = blockLine(b);
        if (l) {
          lines.push(l);
          size += l.length;
        }
        if (size > maxChars) return;
        if (b.has_children && depth < 3 && b.type !== "child_page" && b.type !== "child_database") await walk(b.id, depth + 1);
      }
      cursor = page.has_more ? page.next_cursor ?? undefined : undefined;
    } while (cursor && size <= maxChars);
  };
  await walk(pageId.replace(/-/g, ""), 0);
  return lines.join("\n").trim().slice(0, maxChars);
}

/** A short stable hash so an edited page reads as new evidence and an unchanged one does not. */
export function hash(s: string): string {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return (h >>> 0).toString(36);
}

export async function collectNotion(deps: CollectDeps): Promise<CollectResult> {
  const token = deps.env.NOTION_TOKEN?.trim();
  const page = deps.env.INTEL_NOTION_PAGE_ID?.trim();
  if (!token || !page) return { evidence: [], notes: [] };
  const r = await settle(notionText(token, page, deps.fetchFn ?? fetch));
  if (!r.ok) return { evidence: [], notes: [`Weekly Tape (Notion) failed (${r.error}).`] };
  if (!r.value) return { evidence: [], notes: ["Weekly Tape (Notion) was empty or not shared with the integration."] };
  const collected = new Date(deps.now).toISOString();
  return {
    evidence: [{ id: `weekly-tape:${hash(r.value)}`, source: "weekly-tape", kind: "own_notes", title: "The Weekly Tape (his notes)", url: null, published: null, collected, text: r.value }],
    notes: [],
  };
}

// ---- Market snapshot ---------------------------------------------------------------------------------------------

type Snap = Omit<Evidence, "id" | "collected" | "published">;

async function deribit(fetchFn: Fetch, now: number): Promise<Snap> {
  const base = "https://www.deribit.com/api/v2/public";
  const [dvol, book] = await Promise.all([
    getJson<{ result: { data: [number, number, number, number, number][] } }>(`${base}/get_volatility_index_data?currency=BTC&start_timestamp=${now - 9 * DAY}&end_timestamp=${now}&resolution=86400`, {}, fetchFn),
    getJson<{ result: (OptionSummary & { open_interest: number })[] }>(`${base}/get_book_summary_by_currency?currency=BTC&kind=option`, {}, fetchFn),
  ]);
  const d = dvol.result.data;
  const last = d.at(-1)?.[4] ?? null;
  const weekAgo = d.length > 7 ? d.at(-8)![4] : d[0]?.[4] ?? null;
  let puts = 0;
  let calls = 0;
  const byStrike = new Map<string, number>();
  for (const o of book.result) {
    const m = /^BTC-([0-9A-Z]+)-(\d+)-([CP])$/.exec(o.instrument_name);
    if (!m) continue;
    if (m[3] === "P") puts += o.open_interest;
    else calls += o.open_interest;
    const k = `${m[2]}${m[3]}`;
    byStrike.set(k, (byStrike.get(k) ?? 0) + o.open_interest);
  }
  const top = [...byStrike.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([k, v]) => `${Number(k.slice(0, -1)) / 1000}K ${k.endsWith("P") ? "puts" : "calls"} ${Math.round(v).toLocaleString("en-US")} BTC`);
  const pc = calls > 0 ? r2(puts / calls) : null;
  const skew = optionSkew(book.result, now);
  return {
    source: "deribit",
    kind: "derivatives",
    title: "Deribit BTC options: DVOL, open interest and skew",
    url: null,
    text: `BTC DVOL ${last ?? "n/a"}${weekAgo != null && last != null ? ` (a week ago ${weekAgo})` : ""}. Option open interest, as of 8 hours before this read: put/call ${pc ?? "n/a"} (${Math.round(puts).toLocaleString("en-US")} BTC puts, ${Math.round(calls).toLocaleString("en-US")} BTC calls). Largest strikes: ${top.join("; ") || "n/a"}.${skew ? ` Skew: ${skew.text}` : ""}`,
    data: { dvol: last, dvol_week_ago: weekAgo, put_call_oi: pc, put_oi_btc: Math.round(puts), call_oi_btc: Math.round(calls), ...(skew?.data ?? {}) },
  };
}

async function fearGreed(fetchFn: Fetch): Promise<Snap> {
  const j = await getJson<{ data: { value: string; value_classification: string; timestamp: string }[] }>("https://api.alternative.me/fng/?limit=8", {}, fetchFn);
  const [now, , , , , , , wk] = j.data;
  return {
    source: "fear-greed",
    kind: "sentiment",
    title: "Crypto Fear & Greed Index",
    url: null,
    text: `Fear & Greed ${now?.value ?? "n/a"} (${now?.value_classification ?? "n/a"})${wk ? `, a week ago ${wk.value} (${wk.value_classification})` : ""}.`,
    data: { value: now ? Number(now.value) : null, week_ago: wk ? Number(wk.value) : null },
  };
}

async function stablecoins(fetchFn: Fetch): Promise<Snap> {
  const rows = await getJson<{ date: string; totalCirculatingUSD?: { peggedUSD?: number } }[]>("https://stablecoins.llama.fi/stablecoincharts/all", {}, fetchFn);
  const v = (i: number) => rows.at(i)?.totalCirculatingUSD?.peggedUSD ?? null;
  const now = v(-1);
  const pct = (then: number | null) => (now && then ? r2((now / then - 1) * 100) : null);
  const d7 = pct(v(-8));
  const d30 = pct(v(-31));
  const d90 = pct(v(-91));
  const date = rows.at(-1) ? new Date(Number(rows.at(-1)!.date) * 1000).toISOString().slice(0, 10) : null;
  return {
    source: "defillama",
    kind: "flows",
    title: "Stablecoin supply (DefiLlama)",
    url: null,
    text: `USD stablecoin supply $${now ? r2(now / 1e9) : "n/a"}B on ${date ?? "n/a"}: ${d7 ?? "n/a"}% over 7 days, ${d30 ?? "n/a"}% over 30, ${d90 ?? "n/a"}% over 90.`,
    data: { supply_usd_bn: now ? r2(now / 1e9) : null, change_7d_pct: d7, change_30d_pct: d30, change_90d_pct: d90, as_of: date },
  };
}

async function coingecko(fetchFn: Fetch): Promise<Snap> {
  const j = await getJson<{ data: { market_cap_percentage: Record<string, number>; total_market_cap: Record<string, number>; market_cap_change_percentage_24h_usd: number } }>("https://api.coingecko.com/api/v3/global", {}, fetchFn);
  const btc = j.data.market_cap_percentage.btc ?? null;
  const eth = j.data.market_cap_percentage.eth ?? null;
  const cap = j.data.total_market_cap.usd ?? null;
  return {
    source: "coingecko",
    kind: "sentiment",
    title: "Crypto market cap and dominance (CoinGecko)",
    url: null,
    text: `Total crypto market cap $${cap ? r2(cap / 1e12) : "n/a"}T (${r2(j.data.market_cap_change_percentage_24h_usd ?? 0)}% in 24 h). BTC dominance ${btc != null ? r2(btc) : "n/a"}%, ETH ${eth != null ? r2(eth) : "n/a"}%.`,
    data: { total_cap_usd_tn: cap ? r2(cap / 1e12) : null, btc_dominance_pct: btc != null ? r2(btc) : null, eth_dominance_pct: eth != null ? r2(eth) : null },
  };
}

// Coinbase spot against OKX spot: spot against spot, so the perp's basis is not in it (the Perps Tape's premium).
async function coinbasePremium(fetchFn: Fetch): Promise<Snap> {
  const [t, okx] = await Promise.all([getJson<{ price: string }>("https://api.exchange.coinbase.com/products/BTC-USD/ticker", {}, fetchFn), okxBars1h(okxSpotInst("BTC"), 2, fetchFn)]);
  const cb = Number(t.price);
  const spot = okx.at(-1)?.c ?? null;
  const prem = spot && cb ? Math.round((cb / spot - 1) * 10_000) / 100 : null;
  return {
    source: "coinbase-premium",
    kind: "sentiment",
    title: "Coinbase BTC-USD vs OKX BTC-USDT spot",
    url: null,
    text: `Coinbase BTC-USD ${cb || "n/a"} vs OKX BTC-USDT spot ${spot ?? "n/a"}: ${prem ?? "n/a"}% (Coinbase premium, spot against spot).`,
    data: { coinbase: cb || null, okx_spot: spot, premium_pct: prem },
  };
}

// The Perps Tape read for BTC and ETH (src/tape/): price vs OI by 4h/1D/1W, 30-day OI percentile, OI-weighted funding
// and combined OI across OKX, Binance and Bybit, estimated liquidation levels, options levels and DVOL, movers.
async function perpsTape(fetchFn: Fetch, env: Env, now: number): Promise<Snap> {
  const t = await tapeSnapshot({ fetch: fetchFn, now, env, fresh: true });
  if (!Object.keys(t.reads).length) throw new Error(Object.values(t.gaps)[0]?.[0] ?? "no read");
  const data: Record<string, number | string | null> = {};
  for (const [c, r] of Object.entries(t.reads)) {
    const lc = c.toLowerCase();
    data[`${lc}_oi_pct_30d`] = r.setup.oiPct30d;
    data[`${lc}_funding_apr_oi_weighted`] = r.funding?.apr ?? null;
    data[`${lc}_oi_usd_combined`] = r.funding?.oiUsd ?? null;
    data[`${lc}_max_pain`] = r.options?.pain ?? null;
    data[`${lc}_skew_25d`] = r.options?.skew25d ?? null;
    data[`${lc}_dvol`] = r.dvol?.now ?? null;
    data[`${lc}_cb_premium_pct`] = r.cbPremiumPct;
  }
  return { source: "perps-tape", kind: "derivatives", title: "Perps Tape: tape by timeframe, OI context, venue funding, liquidation estimate, options levels, movers", url: null, text: `${t.lines.join(". ")}.`, data };
}

// The cost-basis metrics Glassnode's reports quote, from bitcoin-data.com (the cycle model's source and client).
// Keyless quota is about 15 calls a day, shared with the cycle refresh; BGEOMETRICS_TOKEN lifts it.
async function onchain(fetchFn: Fetch, env: Env, price: number | null): Promise<{ snap: Snap | null; notes: string[] }> {
  const r = await fetchBitcoinData(fetchFn, env.BGEOMETRICS_TOKEN?.trim() || undefined, ONCHAIN_METRICS);
  const read = onchainRead(r.series as Record<string, Row[]>, price);
  const notes = r.errors.map((e) => `bitcoin-data: ${e}`);
  if (!read.text) return { snap: null, notes: notes.length ? notes : ["bitcoin-data returned nothing."] };
  return { snap: { source: "bitcoin-data", kind: "onchain_research", title: "On-chain cost basis: STH/LTH realized price, STH-SOPR, NUPL, ETF flows", url: null, text: read.text, data: read.data }, notes };
}

const CM = "https://community-api.coinmetrics.io/v4/timeseries/asset-metrics?assets=btc&frequency=1d&page_size=45&paging_from=end";

// Realized price, MVRV and realized cap from CoinMetrics' community API (the cycle model's source), and exchange
// flows when the tier serves them (a separate call, so a refusal costs only that line).
async function coinmetrics(fetchFn: Fetch): Promise<{ snap: Snap | null; notes: string[] }> {
  const notes: string[] = [];
  const [val, flow] = await Promise.all([
    settle(getJson<unknown>(`${CM}&metrics=PriceUSD,CapMrktCurUSD,CapMVRVCur`, {}, fetchFn)),
    settle(getJson<unknown>(`${CM}&metrics=FlowInExNtv,FlowOutExNtv`, {}, fetchFn)),
  ]);
  const v = val.ok ? valuationRead(cmValuation(val.value).rows) : null;
  if (!val.ok) notes.push(`CoinMetrics valuation failed (${val.error}).`);
  const f = flow.ok ? exchangeFlowRead(flow.value) : null;
  if (!f) notes.push(`CoinMetrics exchange flows unavailable${flow.ok ? "" : ` (${flow.error})`}; exchange flows come from web search only.`);
  if (!v && !f) return { snap: null, notes };
  return {
    snap: { source: "coinmetrics", kind: "onchain_research", title: "Realized price, MVRV and exchange flows (CoinMetrics community)", url: null, text: [v?.text, f?.text].filter(Boolean).join(" "), data: { ...(v?.data ?? {}), ...(f?.data ?? {}) } },
    notes,
  };
}

const POSITIONING_COINS = ["BTC", "ETH"] as const;

// Funding across venues, OI change and liquidations for BTC and ETH, with the scan's own venue clients.
async function positioning(fetchFn: Fetch, ctxs: HlCtx[], now: number, env: Env = {}): Promise<Snap> {
  const [bin, byb] = await Promise.all([settle(binanceFunding(fetchFn)), settle(bybitFunding(fetchFn))]);
  const lines: string[] = [];
  const data: Record<string, number | string | null> = {};
  for (const coin of POSITIONING_COINS) {
    const ctx = ctxs.find((c) => c.coin === coin);
    const quotes: FundingQuote[] = ctx ? [{ venue: "hyperliquid", rate: ctx.funding, intervalH: 1, apr: ctx.funding * 24 * 365 * 100 }] : [];
    if (bin.ok) quotes.push(...[bin.value.get(binanceSymbol(coin))].filter((q): q is FundingQuote => !!q));
    if (byb.ok) quotes.push(...[byb.value.get(bybitSymbol(coin))].filter((q): q is FundingQuote => !!q));
    const [okf, liq, bars] = await Promise.all([settle(okxFunding(coin, fetchFn)), ctx ? settle(okxLiquidations(coin, ctx.mark, fetchFn, now)) : Promise.resolve(null), settle(okxBars1h(`${coin}-USDT-SWAP`, 200, fetchFn))]);
    const okxBars = bars.ok ? bars.value.map((b) => ({ t: b.t, o: b.o, h: b.h, l: b.l, c: b.c, v: b.usd })) : [];
    if (okf.ok) quotes.push(okf.value);
    // From GitHub's US runners Binance and Bybit refuse: perps-relay (Frankfurt) brings their funding and Binance's OI.
    const rel = !bin.ok || !byb.ok ? await settle(relayDesk(coin, fetchFn, env)) : null;
    if (rel?.ok) for (const q of relayFunding(rel.value)) if ((q.venue === "binance" && !bin.ok) || (q.venue === "bybit" && !byb.ok)) quotes.push(q);
    let oi: { venue: Venue; points: OiPoint[] } | null = null;
    for (const [venue, get] of [
      ["binance", () => binanceOiHistory(coin, 170, fetchFn)],
      ["bybit", () => bybitOiHistory(coin, 170, fetchFn)],
      // The relay's series is in USD: in coins at each hour's OKX close.
      ["binance", async () => (rel?.ok ? relayOiCoins(rel.value, (t) => closeAtOrBefore(okxBars, t)) : [])],
    ] as Array<[Venue, () => Promise<OiPoint[]>]>) {
      const r = await settle(get());
      if (r.ok && r.value.length >= 6) {
        oi = { venue, points: r.value };
        break;
      }
    }
    const d1 = oi ? oiChange(oi.points, 24) : null;
    const d7 = oi ? oiChange(oi.points, 7 * 24 - 2) : null;
    const pct = (x: number | null) => (x == null ? "n/a" : `${r2(x * 100)}%`);
    const parts = [`funding ${quotes.map((q) => `${q.venue} ${r2(q.apr)}%`).join(", ") || "n/a"} APR`];
    if (oi) parts.push(`OI ${pct(d1)} over 24 h, ${pct(d7)} over 7 days (${oi.venue})`);
    if (liq && liq.ok) parts.push(`OKX liquidations ${Math.round(liq.value.windowMin / 60)} h: longs $${r2(liq.value.longUsd / 1e6)}M, shorts $${r2(liq.value.shortUsd / 1e6)}M`);
    lines.push(`${coin}: ${parts.join("; ")}`);
    const lc = coin.toLowerCase();
    const aprs = quotes.map((q) => q.apr);
    data[`${lc}_funding_apr_mean`] = aprs.length ? r2(aprs.reduce((a, b) => a + b, 0) / aprs.length) : null;
    data[`${lc}_oi_chg_24h_pct`] = d1 != null ? r2(d1 * 100) : null;
    data[`${lc}_oi_chg_7d_pct`] = d7 != null ? r2(d7 * 100) : null;
    data[`${lc}_liq_long_usd_m`] = liq && liq.ok ? r2(liq.value.longUsd / 1e6) : null;
    data[`${lc}_liq_short_usd_m`] = liq && liq.ok ? r2(liq.value.shortUsd / 1e6) : null;
  }
  return { source: "perp-positioning", kind: "derivatives", title: "Perp positioning: funding by venue, OI change, liquidations", url: null, text: `${lines.join(". ")}.`, data };
}

// Bid and ask depth near the mid: where the resting bid sits that Glassnode's reports call out on Binance and others.
async function orderBooks(fetchFn: Fetch): Promise<Snap> {
  const [cb, hl] = await Promise.all([
    settle(getJson<{ bids: [string, string, number][]; asks: [string, string, number][] }>("https://api.exchange.coinbase.com/products/BTC-USD/book?level=2", {}, fetchFn)),
    settle(postJson<{ levels: [{ px: string; sz: string }[], { px: string; sz: string }[]] }>(hlUrl(), { type: "l2Book", coin: "BTC", nSigFigs: 3 }, fetchFn)),
  ]);
  const lv = (rows: Array<[string, string, ...unknown[]]>): Level[] => rows.map((r) => [Number(r[0]), Number(r[1])] as Level).filter(([p, q]) => p > 0 && q > 0);
  const parts: string[] = [];
  const data: Record<string, number | string | null> = {};
  if (cb.ok) {
    const d = bookDepth(lv(cb.value.bids), lv(cb.value.asks));
    if (d) {
      parts.push(depthLine("Coinbase BTC-USD", d));
      for (const b of d.bands) data[`coinbase_bid_share_${b.pct}pct`] = b.bidShare;
      data.coinbase_bids_2pct_usd_m = r2(d.bands[1]!.bidUsd / 1e6);
    }
  }
  if (hl.ok) {
    const side = (x: { px: string; sz: string }[]): Level[] => x.map((l) => [Number(l.px), Number(l.sz)] as Level);
    const d = bookDepth(side(hl.value.levels[0]), side(hl.value.levels[1]), [0.01, 0.02]);
    if (d) {
      parts.push(depthLine("Hyperliquid BTC perp (20 levels, $100 buckets)", d));
      data.hl_bid_share_2pct = d.bands[1]!.bidShare;
    }
  }
  if (!parts.length) throw new Error(`no book (${[cb, hl].map((r) => (r.ok ? "empty" : r.error)).join("; ")})`);
  return { source: "orderbook", kind: "flows", title: "BTC order book depth near the mid (Coinbase, Hyperliquid)", url: null, text: `${parts.join(". ")}.`, data };
}

const FRED_SERIES = [
  ["DGS2", "2y Treasury", "%"],
  ["DGS10", "10y Treasury", "%"],
  ["DTWEXBGS", "Broad dollar index", ""],
] as const;

/** The last value of each series and the values a week and a month before, over src/macro.ts's FRED fetch. */
async function fred(fetchFn: Fetch, now: number): Promise<Snap> {
  // One request per series; a missing series costs only its line.
  const rows = await Promise.all(FRED_SERIES.map(([id]) => settle(fetchFred(fetchFn, id, new Date(now), 45))));
  const parts: string[] = [];
  const data: Record<string, number | string | null> = {};
  FRED_SERIES.forEach(([id, label, unit], i) => {
    const got = rows[i]!;
    const r = got.ok ? got.value : [];
    const last = r.at(-1);
    if (!last) return;
    const lastT = Date.parse(`${last.date}T00:00:00Z`);
    const before = (days: number) => r.filter((x) => Date.parse(`${x.date}T00:00:00Z`) <= lastT - days * DAY).at(-1);
    const wk = before(7);
    const mo = before(28);
    parts.push(`${label} ${last.value}${unit} on ${last.date}${wk ? ` (${wk.value}${unit} a week before` : ""}${mo ? `, ${mo.value}${unit} a month before)` : wk ? ")" : ""}`);
    data[id.toLowerCase()] = last.value;
  });
  if (!parts.length) throw new Error(`no FRED rows (${rows.map((x) => (x.ok ? "empty" : x.error)).join("; ")})`);
  return { source: "fred", kind: "macro", title: "Treasury yields and the dollar (FRED)", url: null, text: `${parts.join("; ")}.`, data };
}

// The week's US economic calendar (high and medium impact), from the free weekly JSON behind ForexFactory's calendar.
async function macroCalendar(fetchFn: Fetch, now: number): Promise<Snap> {
  const rows = await getJson<Array<{ title: string; country: string; date: string; impact: string; forecast?: string; previous?: string }>>("https://nfs.faireconomy.media/ff_calendar_thisweek.json", {}, fetchFn);
  const us = rows
    .filter((r) => r.country === "USD" && (r.impact === "High" || r.impact === "Medium"))
    .map((r) => ({ ...r, t: Date.parse(r.date) }))
    .filter((r) => Number.isFinite(r.t))
    .sort((a, b) => a.t - b.t);
  if (!us.length) throw new Error("no US events this week");
  const line = (r: (typeof us)[number]) => `${new Date(r.t).toISOString().slice(0, 16).replace("T", " ")} UTC ${r.title} (${r.impact}${r.forecast ? `, forecast ${r.forecast}` : ""}${r.previous ? `, previous ${r.previous}` : ""})${r.t < now ? " [out]" : ""}`;
  return { source: "macro-calendar", kind: "macro", title: "This week's US economic calendar", url: null, text: `${us.slice(0, 14).map(line).join("; ")}.`, data: { events: us.length, next: us.find((r) => r.t >= now)?.title ?? null } };
}

// The session clock and the event calendar (src/intel/windows.ts): which volatility window the market is in and what
// comes next. Pure code, no fetch beyond radar/events.json.
async function volWindows(env: Record<string, string | undefined>, fetchFn: Fetch, now: number): Promise<Snap> {
  const { events } = await loadEvents(env, fetchFn);
  const w = windowsNow(now, { events, next: 6 });
  return { source: "vol-windows", kind: "macro", title: "Session and event windows (UTC)", url: null, text: w.lines.join("; ") + ".", data: { state: w.state, blackout: w.blackout?.name ?? null } };
}

function hyperliquid(ctxs: HlCtx[]): Snap {
  const want = new Set<string>(CORE);
  const lines = ctxs
    .filter((c) => want.has(c.coin))
    .map((c) => {
      const move = c.prevDayPx > 0 ? r2((c.mark / c.prevDayPx - 1) * 100) : null;
      return `${c.coin} ${c.mark} (${move ?? "n/a"}% 24 h), funding ${r2(c.funding * 24 * 365 * 100)}% APR, OI $${r2((c.oi * c.mark) / 1e6)}M`;
    });
  return { source: "hyperliquid", kind: "derivatives", title: "Hyperliquid perps: price, funding, open interest", url: null, text: lines.join("; ") + "." };
}

function deskRegime(m: NonNullable<Report["regime"]>): Snap {
  const row = regimeRow({ regime: m } as Report);
  return {
    source: "desk-regime",
    kind: "derivatives",
    title: "The desk's regime read (structure and cycle overlay)",
    url: null,
    text: `${row?.headline ?? m.label}. ${JSON.stringify({ label: row?.label, zone: row?.zone, stance: row?.stance, changeRisk: row?.changeRisk, cycle: row?.cycle })}`.slice(0, 3000),
  };
}

export async function collectMarket(deps: CollectDeps): Promise<CollectResult> {
  const fetchFn = deps.fetchFn ?? fetch;
  const collected = new Date(deps.now).toISOString();
  const notes: string[] = [];
  const hl = await settle((deps.hlContextsFn ?? hlContexts)(fetchFn));
  const hlBtc = hl.ok ? hl.value.find((c) => c.coin === "BTC")?.mark ?? null : null;
  const jobs: [string, Promise<Snap>][] = [
    ["Deribit", deribit(fetchFn, deps.now)],
    ["Fear & Greed", fearGreed(fetchFn)],
    ["DefiLlama", stablecoins(fetchFn)],
    ["CoinGecko", coingecko(fetchFn)],
    ["Coinbase", coinbasePremium(fetchFn)],
    ["Perps Tape", perpsTape(fetchFn, deps.env ?? {}, deps.now)],
    ["Order books", orderBooks(fetchFn)],
    ["FRED", fred(fetchFn, deps.now)],
    ["Macro calendar", macroCalendar(fetchFn, deps.now)],
    ["Volatility windows", volWindows(deps.env ?? {}, fetchFn, deps.now)],
  ];
  if (hl.ok) jobs.push(["Perp positioning", positioning(fetchFn, hl.value, deps.now, deps.env ?? {})]);
  // Settle every job now so none rejects unobserved while the on-chain calls run.
  const settled = jobs.map(([name, p]) => [name, settle(p)] as const);
  const [oc, cm] = await Promise.all([onchain(fetchFn, deps.env, hlBtc), coinmetrics(fetchFn)]);
  const snaps: Snap[] = [];
  if (hl.ok) snaps.push(hyperliquid(hl.value));
  else notes.push(`Hyperliquid failed (${hl.error}).`);
  for (const x of [oc, cm]) {
    if (x.snap) snaps.push(x.snap);
    notes.push(...x.notes);
  }
  for (const [name, p] of settled) {
    const r = await p;
    if (r.ok) snaps.push(r.value);
    else notes.push(`${name} failed (${r.error}).`);
  }
  if (deps.regime) snaps.push(deskRegime(deps.regime));
  return { evidence: snaps.map((s) => ({ ...s, id: evidenceId(s.source, null, collected), published: collected, collected })), notes };
}

/** Every collector, side by side. */
export async function collectAll(deps: CollectDeps): Promise<CollectResult> {
  const parts = await Promise.all([collectGlassnode(deps), collectFeeds(deps), collectNotion(deps), collectMarket(deps)]);
  return { evidence: parts.flatMap((p) => p.evidence), notes: parts.flatMap((p) => p.notes) };
}
