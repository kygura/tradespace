// The living regime thesis (docs/intel-spec.md): feed and page parsing, ISO weeks, the weighted consensus, building a
// version from the model's JSON (URLs limited to what was seen), the store, the seed, a full rewrite against a stubbed
// Claude call and stubbed collectors, the collectors against a fake fetch, and GET /api/intel. No network.
import { describe, expect, test } from "bun:test";
import type { BetaMessage, BetaMessageStreamParams } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { readFileSync } from "node:fs";
import { createApp } from "../src/journal/app.ts";
import { Journal, MemoryKv } from "../src/journal/store.ts";
import type { MessagesStream } from "../src/research/claude.ts";
import { buildThesis, urlKey } from "../src/intel/core/build.ts";
import { consensus, labelFor } from "../src/intel/core/consensus.ts";
import { renderThesis } from "../src/intel/core/render.ts";
import { sourceFor, weightFor } from "../src/intel/core/sources.ts";
import { articleText, isoWeek, parseFeed, sitemapUrls, weekOnchainSlug } from "../src/intel/core/text.ts";
import type { Evidence, SourceRead } from "../src/intel/core/types.ts";
import { collectGlassnode, collectMarket, collectNotion } from "../src/intel/collect.ts";
import { bookDepth, optionSkew } from "../src/intel/core/metrics.ts";
import { seedThesis, updateThesis, type SeedFile } from "../src/intel/run.ts";
import { INTEL_KEYS, IntelStore } from "../src/intel/store.ts";

const NOW = Date.UTC(2026, 10, 19, 6, 53);
const iso = new Date(NOW).toISOString();
const SEED = JSON.parse(readFileSync(new URL("../src/intel/seed/weekly-tape-2026-11-18.json", import.meta.url), "utf8")) as SeedFile;

const read = (over: Partial<SourceRead>): SourceRead => ({ source: "x", name: "X", kind: "flows", lean: 0, confidence: 1, claim: "c", url: null, as_of: null, weight: 1, ...over });

// ---------- text ----------

describe("text", () => {
  test("RSS and Atom items, CDATA, entities, tracking-free links", () => {
    const rss = `<rss><channel><item><title><![CDATA[Capitulation &amp; Support]]></title><link>https://research.glassnode.com/the-week-onchain-week-46-2026/</link><pubDate>Tue, 17 Nov 2026 16:00:00 GMT</pubDate><description>&lt;p&gt;Losses at &lt;b&gt;cycle-low&lt;/b&gt; levels&lt;/p&gt;</description></item></channel></rss>`;
    const [it] = parseFeed(rss);
    expect(it).toEqual({ title: "Capitulation & Support", url: "https://research.glassnode.com/the-week-onchain-week-46-2026/", published: "2026-11-17T16:00:00.000Z", summary: "Losses at cycle-low levels" });
    const atom = `<feed><entry><title>Flows</title><link rel="alternate" href="https://k33.com/research/flows"/><updated>2026-11-18T08:00:00Z</updated><summary>ETF outflows slow</summary></entry></feed>`;
    expect(parseFeed(atom)[0]).toMatchObject({ title: "Flows", url: "https://k33.com/research/flows", published: "2026-11-18T08:00:00.000Z" });
    expect(parseFeed("not xml")).toEqual([]);
  });

  test("article text keeps the body and drops scripts and navigation", () => {
    const html = `<html><head><script>x()</script></head><body><nav>Menu</nav><article><h1>Week 46</h1><p>Realized loss hit 2022 levels.</p><ul><li>$62K-$66K block</li></ul></article><footer>f</footer></body></html>`;
    expect(articleText(html)).toBe("Week 46\nRealized loss hit 2022 levels.\n- $62K-$66K block");
    expect(articleText(`<article>${"a".repeat(50)}</article>`, 10)).toContain("[…cut at 10 characters]");
  });

  test("ISO weeks and Glassnode's slug", () => {
    expect(isoWeek(Date.UTC(2026, 10, 17))).toEqual({ year: 2026, week: 47 });
    expect(isoWeek(Date.UTC(2021, 0, 1))).toEqual({ year: 2020, week: 53 });
    expect(isoWeek(Date.UTC(2026, 0, 1))).toEqual({ year: 2026, week: 1 });
    expect(weekOnchainSlug(Date.UTC(2026, 10, 12))).toBe("the-week-onchain-week-46-2026");
    expect(sitemapUrls("<urlset><url><loc> https://a.example/x/ </loc></url></urlset>")).toEqual(["https://a.example/x/"]);
  });
});

// ---------- consensus ----------

describe("consensus", () => {
  test("weighted mean, labels and agreement", () => {
    expect(labelFor(-1.3)).toBe("bearish");
    expect(labelFor(0)).toBe("mixed");
    expect(labelFor(0.5)).toBe("lean bullish");
    expect(consensus([read({ lean: -1 }), read({ lean: -1 })]).agreement).toBe("thin");
    const aligned = consensus([read({ source: "a", lean: -1 }), read({ source: "b", lean: -1 }), read({ source: "c", lean: -2, weight: 0.5 })]);
    expect(aligned).toMatchObject({ agreement: "aligned", label: "lean bearish", n: 3 });
    expect(aligned.score).toBeCloseTo(-1.2, 2);
    const contested = consensus([read({ source: "a", lean: 2 }), read({ source: "b", lean: -2 }), read({ source: "c", lean: 1 })]);
    expect(contested.agreement).toBe("contested");
  });

  test("the reference is compared with the rest of the field", () => {
    const agrees = consensus([read({ source: "glassnode", lean: -1 }), read({ source: "a", lean: -1 }), read({ source: "b", lean: -2 })]);
    expect(agrees.reference).toEqual({ source: "glassnode", lean: -1 });
    expect(agrees.reference_vs_field).toBe("agrees");
    const differs = consensus([read({ source: "glassnode", lean: 2 }), read({ source: "a", lean: -1 }), read({ source: "b", lean: -2 })]);
    expect(differs.reference_vs_field).toBe("differs");
    expect(consensus([read({ source: "a", lean: 1 })]).reference_vs_field).toBe("no_reference");
    expect(consensus([read({ source: "glassnode", lean: 1 })]).reference_vs_field).toBe("no_field");
    expect(consensus([]).score).toBe(0);
  });

  test("weights come from the catalog, by id or by host, else by kind", () => {
    expect(weightFor("glassnode", "onchain_research")).toBe(1);
    expect(sourceFor("web:farside.co.uk")?.id).toBe("farside");
    expect(sourceFor("anything", "https://www.coindesk.com/markets/x")?.id).toBe("coindesk");
    expect(weightFor("web:unknown.example", "macro")).toBe(0.7);
  });
});

// ---------- build ----------

const MODEL_JSON = {
  phase: "Capitulation, base forming above $60K",
  stance: "defensive",
  conviction: "medium",
  tldr: "BTC holds the August block.",
  macro: "Yields above 5%.",
  alts: "Washout.",
  key_levels: [{ metric: "STH cost basis", level: "$74.1K", price: 74100, meaning: "Bottom confirmation", status: "lost", sources: ["glassnode"], as_of: "2026-11-17" }, { metric: "", level: "x", price: null, meaning: "", status: "", sources: [], as_of: null }],
  lines: [{ kind: "bear_trigger", text: "Daily close below $62K", price: 62000 }],
  scenarios: [
    { name: "Base", probability: 40, path: "Sweep then hold", trigger: "Bids hold" },
    { name: "Deeper", probability: 60, path: "To $53.7K", trigger: "Close below $58.5K" },
  ],
  source_reads: [
    { source: "glassnode", name: "Glassnode", kind: "onchain_research", lean: 0, confidence: 0.9, claim: "Capitulation meets support.", url: "https://research.glassnode.com/the-week-onchain-week-46-2026/?utm_source=x", as_of: "2026-11-17" },
    { source: "web:farside.co.uk", name: "Farside", kind: "flows", lean: -1, confidence: 0.7, claim: "ETF outflows continue.", url: "https://farside.co.uk/btc/", as_of: "2026-11-18" },
    { source: "made-up", name: "Invented", kind: "analyst", lean: 5, confidence: 3, claim: "Moon.", url: "https://invented.example/x", as_of: null },
    { source: "glassnode", name: "Glassnode again", kind: "onchain_research", lean: -2, confidence: 0.2, claim: "Duplicate.", url: null, as_of: null },
  ],
  agreement_notes: "Flows disagree with the on-chain tone.",
  catalysts: [{ date: "2026-12-09", event: "FOMC", why: "Hike priced", status: "upcoming" }],
  narratives: [{ name: "AI compute", read: "Thin." }],
  changes: [{ what: "Phase", from: "Floor giving way", to: "Capitulation", because: "Glassnode Week 46", sources: ["glassnode"] }],
  changelog: "Downgraded on the breakdown.",
  source_urls: ["https://farside.co.uk/btc", "https://never-seen.example/"],
};

describe("buildThesis", () => {
  const seen = [
    { title: "Glassnode W46", url: "https://research.glassnode.com/the-week-onchain-week-46-2026/" },
    { title: "Farside", url: "https://farside.co.uk/btc/" },
  ];
  const t = buildThesis(MODEL_JSON, { now: iso, model: "m", id: "t1", previous: null, seen, evidenceIds: ["e1"], usage: { input_tokens: 1, output_tokens: 2, web_searches: 3 } });

  test("checks, clamps, merges and counts", () => {
    expect(t.version).toBe(1);
    expect(t.key_levels).toHaveLength(1);
    expect(t.scenarios.map((s) => s.probability)).toEqual([0.4, 0.6]);
    const byId = Object.fromEntries(t.source_reads.map((r) => [r.source, r]));
    expect(Object.keys(byId).sort()).toEqual(["farside", "glassnode", "made-up"]);
    expect(byId.glassnode).toMatchObject({ lean: 0, confidence: 0.9, weight: 1 });
    expect(byId.farside!.weight).toBe(0.85);
    expect(byId["made-up"]).toMatchObject({ lean: 2, confidence: 1, url: null, weight: 0.55 });
  });

  test("URLs only from what the run saw", () => {
    expect(t.sources.map((l) => l.url)).toEqual(["https://farside.co.uk/btc/", "https://research.glassnode.com/the-week-onchain-week-46-2026/"]);
    expect(urlKey("https://A.example/x/?utm_source=y#z")).toBe("https://a.example/x");
  });

  test("the consensus is computed, and the next version counts on", () => {
    expect(t.consensus.reference).toEqual({ source: "glassnode", lean: 0 });
    expect(t.consensus.n).toBe(3);
    const next = buildThesis({ ...MODEL_JSON, stance: "nonsense" }, { now: iso, model: "m", id: "t2", previous: t, seen, evidenceIds: [], usage: t.usage });
    expect(next.version).toBe(2);
    expect(next.stance).toBe("defensive");
  });

  test("renders like the Weekly Tape", () => {
    const md = renderThesis(t);
    expect(md).toContain("# Regime thesis v1");
    expect(md).toContain("**Capitulation, base forming above $60K**");
    expect(md).toContain("## How the sources lean");
    expect(md).toContain("**Reference, Glassnode: neutral;");
    expect(md).toContain("**Triggers the bear case:** Daily close below $62K");
    expect(md).not.toContain("invented.example");
  });
});

// ---------- store, seed, run ----------

type Stub = { calls: BetaMessageStreamParams[]; call: MessagesStream };
const msg = (content: unknown[]): BetaMessage =>
  ({ id: "m", type: "message", role: "assistant", model: "claude-opus-5-5", content, stop_reason: "end_turn", stop_sequence: null, stop_details: null, usage: { input_tokens: 1000, output_tokens: 200, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, server_tool_use: { web_search_requests: 2 } } }) as unknown as BetaMessage;
const searchBlocks = (urls: string[]) => [
  { type: "server_tool_use", id: "s1", name: "web_search", input: { query: "q" } },
  { type: "web_search_tool_result", tool_use_id: "s1", content: urls.map((url) => ({ type: "web_search_result", url, title: url, encrypted_content: "x", page_age: null })) },
];
function stub(...replies: BetaMessage[]): Stub {
  const calls: BetaMessageStreamParams[] = [];
  return {
    calls,
    call: async (p) => {
      calls.push(structuredClone(p));
      const r = replies.shift();
      if (!r) throw new Error("no more stub replies");
      return r;
    },
  };
}

const REPORT: Evidence = { id: "glassnode:https://research.glassnode.com/the-week-onchain-week-46-2026", source: "glassnode", kind: "onchain_research", title: "Capitulation Meets Support", url: "https://research.glassnode.com/the-week-onchain-week-46-2026/", published: "2026-11-17T16:00:00.000Z", collected: iso, text: "Realized loss ".repeat(40) };
const SNAP: Evidence = { id: "fear-greed:2026-11-19", source: "fear-greed", kind: "sentiment", title: "Fear & Greed", url: null, published: iso, collected: iso, text: "Fear & Greed 11 (Extreme Fear)." };

describe("seed and rewrite", () => {
  test("the seed writes v1 with its history, and refuses over an existing thesis", async () => {
    const journal = new Journal(new MemoryKv());
    const t = await seedThesis(journal, SEED, { now: NOW });
    expect(t).toMatchObject({ version: 1, model: "seed", phase: "Breakdown into capitulation, testing the August block", stance: "defensive" });
    expect(t.consensus.reference?.source).toBe("glassnode");
    expect(t.sources.map((l) => l.url)).toEqual(["https://research.glassnode.com/the-week-onchain-week-46-2026/"]);
    const history = await new IntelStore(journal.kv).history();
    expect(history[0]!.version).toBe(1);
    expect(history.length).toBe(1 + (SEED.history?.length ?? 0));
    expect(history.at(-1)!.phase).toBe("Bottom-building, not bottom-confirmed");
    await expect(seedThesis(journal, SEED)).rejects.toThrow("already exists");
    expect((await seedThesis(journal, SEED, { force: true })).version).toBe(1);
  });

  test("a rewrite reads the new report and the snapshot, saves v2, and --if-new skips when nothing is new", async () => {
    const journal = new Journal(new MemoryKv());
    await seedThesis(journal, SEED, { now: NOW - 3_600_000 });
    const s = stub(msg([...searchBlocks(["https://farside.co.uk/btc/"]), { type: "text", text: JSON.stringify(MODEL_JSON), citations: null }]));
    const deps = { env: { AI_BACKEND: "api", ANTHROPIC_API_KEY: "k", RESEARCH_MODEL: "claude-test" }, journal, now: NOW, messagesStream: s.call, readRegimeFn: async (_e: unknown, now: number) => ({ at: now, m: null, error: "off" }), collectFn: async () => ({ evidence: [REPORT, SNAP], notes: ["CoinGecko failed (429)."] }) };
    const r = await updateThesis(deps);
    expect(r.status).toBe("written");
    if (r.status !== "written") return;
    expect(r.thesis).toMatchObject({ version: 2, model: "claude-test", phase: "Capitulation, base forming above $60K" });
    expect(r.thesis.evidence).toEqual([REPORT.id, SNAP.id]);
    const p = s.calls[0]!;
    expect(p.tools).toEqual([{ type: "web_search_20260209", name: "web_search", max_uses: 12 }]);
    const user = String(p.messages[0]!.content);
    expect(user).toContain("Rewrite the regime thesis");
    expect(user).toContain("Breakdown into capitulation, testing the August block");
    expect(user).toContain("CoinGecko failed (429).");
    const store = new IntelStore(journal.kv);
    expect((await store.thesis())!.version).toBe(2);
    expect((await store.versions()).map((v) => v.version)).toEqual([2, 1]);
    expect((await store.history())[0]!.changelog).toBe("Downgraded on the breakdown.");
    expect(await journal.kv.get(INTEL_KEYS.lock)).toBeNull();

    const again = await updateThesis({ ...deps, messagesStream: stub().call }, { ifNew: true });
    expect(again).toMatchObject({ status: "skipped" });
  });

  test("an empty answer leaves the previous version in place", async () => {
    const journal = new Journal(new MemoryKv());
    await seedThesis(journal, SEED, { now: NOW - 3_600_000 });
    const s = stub(msg([{ type: "text", text: JSON.stringify({ ...MODEL_JSON, tldr: "", source_reads: [] }), citations: null }]));
    await expect(updateThesis({ env: { AI_BACKEND: "api", ANTHROPIC_API_KEY: "k" }, journal, now: NOW, messagesStream: s.call, readRegimeFn: async (_e, now) => ({ at: now, m: null, error: "off" }), collectFn: async () => ({ evidence: [SNAP], notes: [] }) })).rejects.toThrow("previous version stands");
    expect((await new IntelStore(journal.kv).thesis())!.version).toBe(1);
  });

  test("a held lock means no second run", async () => {
    const journal = new Journal(new MemoryKv());
    await new IntelStore(journal.kv).lock(NOW);
    const r = await updateThesis({ env: { AI_BACKEND: "api", ANTHROPIC_API_KEY: "k" }, journal, now: NOW + 1000, messagesStream: stub().call, collectFn: async () => ({ evidence: [], notes: [] }) });
    expect(r.status).toBe("locked");
  });
});

// ---------- collectors against a fake fetch ----------

const fakeFetch = (routes: Record<string, string | object | number>) =>
  (async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    const key = Object.keys(routes).find((k) => url.startsWith(k));
    const v = key ? routes[key]! : 404;
    if (typeof v === "number") return new Response("no", { status: v });
    return new Response(typeof v === "string" ? v : JSON.stringify(v), { status: 200 });
  }) as unknown as typeof fetch;

describe("collectors", () => {
  test("Glassnode: the weekly report from RSS, full text", async () => {
    const page = `<html><head><title>W46</title></head><body><article><p>${"Realized loss at cycle-low levels. ".repeat(20)}</p></article></body></html>`;
    const f = fakeFetch({
      "https://research.glassnode.com/rss/": `<rss><item><title>Capitulation Meets Support</title><link>https://research.glassnode.com/the-week-onchain-week-46-2026/</link><pubDate>Tue, 17 Nov 2026 16:00:00 GMT</pubDate></item><item><title>Old</title><link>https://research.glassnode.com/other/</link><pubDate>Tue, 01 Sep 2026 16:00:00 GMT</pubDate></item></rss>`,
      "https://research.glassnode.com/the-week-onchain-week-46-2026/": page,
    });
    const r = await collectGlassnode({ env: {}, now: NOW, fetchFn: f });
    expect(r.evidence).toHaveLength(1);
    expect(r.evidence[0]).toMatchObject({ source: "glassnode", title: "Capitulation Meets Support", url: "https://research.glassnode.com/the-week-onchain-week-46-2026/" });
    expect(r.evidence[0]!.text).toContain("Realized loss");
  });

  test("Glassnode: RSS and sitemap down, the ISO-week guess", async () => {
    const page = `<article>${"Week report text. ".repeat(40)}</article>`;
    const f = fakeFetch({ "https://research.glassnode.com/the-week-onchain-week-46-2026/": page });
    const r = await collectGlassnode({ env: {}, now: Date.UTC(2026, 10, 18), fetchFn: f });
    expect(r.evidence.map((e) => e.url)).toEqual(["https://research.glassnode.com/the-week-onchain-week-46-2026/"]);
    expect(r.notes.join(" ")).toContain("RSS failed");
  });

  test("market snapshot: each source a line, failures are notes", async () => {
    const f = fakeFetch({
      "https://www.deribit.com/api/v2/public/get_volatility_index_data": { result: { data: Array.from({ length: 9 }, (_, i) => [i, 50, 55, 45, 50 + i]) } },
      "https://www.deribit.com/api/v2/public/get_book_summary_by_currency": { result: [{ instrument_name: "BTC-27NOV26-60000-P", open_interest: 3000 }, { instrument_name: "BTC-27NOV26-80000-C", open_interest: 2000 }] },
      "https://api.alternative.me/fng/": { data: [{ value: "11", value_classification: "Extreme Fear", timestamp: "1" }, ...Array.from({ length: 7 }, () => ({ value: "26", value_classification: "Fear", timestamp: "0" }))] },
      "https://stablecoins.llama.fi/stablecoincharts/all": 500,
      "https://api.coingecko.com/api/v3/global": { data: { market_cap_percentage: { btc: 58.04, eth: 9.1 }, total_market_cap: { usd: 2.1e12 }, market_cap_change_percentage_24h_usd: -1.2 } },
      "https://api.exchange.coinbase.com/products/BTC-USD/ticker": { price: "62650" },
      // OKX BTC-USDT spot: the Coinbase premium is spot against spot.
      "https://www.okx.com/api/v5/market/candles?instId=BTC-USDT&": { code: "0", msg: "", data: [["1797000000000", "62700", "62700", "62700", "62700", "1", "1", "1", "1"]] },
    });
    const hl = async () => [{ coin: "BTC", mark: 62700, prevDayPx: 63000, funding: 0.00001, oi: 1000, dayNtlVlm: 1e9 } as never];
    const r = await collectMarket({ env: {}, now: NOW, fetchFn: f, hlContextsFn: hl });
    const by = Object.fromEntries(r.evidence.map((e) => [e.source, e]));
    expect(Object.keys(by).sort()).toEqual(["coinbase-premium", "coingecko", "deribit", "fear-greed", "hyperliquid", "perp-positioning", "vol-windows"]);
    expect(by["vol-windows"]!.text).toContain("volatility window:");
    expect(by["perp-positioning"]!.text).toContain("BTC: funding hyperliquid 8.76% APR");
    expect(by.deribit!.data).toMatchObject({ dvol: 58, put_call_oi: 1.5 });
    expect(by["fear-greed"]!.text).toBe("Fear & Greed 11 (Extreme Fear), a week ago 26 (Fear).");
    expect(by["coinbase-premium"]!.data).toMatchObject({ premium_pct: -0.08 });
    expect(r.notes.join(" ")).toContain("DefiLlama failed");
  });

  test("market snapshot: the metrics Glassnode quotes, from free sources", async () => {
    const day = (i: number) => Date.UTC(2026, 9, 1) + i * 86_400_000;
    const bg = (key: string, v: (i: number) => number) => Array.from({ length: 40 }, (_, i) => ({ d: new Date(day(i)).toISOString().slice(0, 10), unixTs: String(day(i) / 1000), [key]: String(v(i)) }));
    const cm = (rows: Record<string, string>[]) => ({ data: rows.map((r, i) => ({ asset: "btc", time: new Date(day(i)).toISOString(), ...r })) });
    const f = fakeFetch({
      "https://bitcoin-data.com/v1/sth-realized-price": bg("sthRealizedPrice", () => 74100),
      "https://bitcoin-data.com/v1/lth-realized-price": bg("lthRealizedPrice", () => 38000),
      "https://bitcoin-data.com/v1/sth-sopr": bg("sthSopr", (i) => (i === 39 ? 0.97 : 1.01)),
      "https://bitcoin-data.com/v1/nupl": bg("nupl", () => 0.31),
      "https://bitcoin-data.com/v1/etf-flow-btc": bg("etfFlow", () => -500),
      "https://community-api.coinmetrics.io/v4/timeseries/asset-metrics?assets=btc&frequency=1d&page_size=45&paging_from=end&metrics=PriceUSD": cm(Array.from({ length: 40 }, () => ({ PriceUSD: "62000", CapMrktCurUSD: "1240000000000", CapMVRVCur: "1.24" }))),
      "https://community-api.coinmetrics.io/v4/timeseries/asset-metrics?assets=btc&frequency=1d&page_size=45&paging_from=end&metrics=FlowIn": 403,
      "https://api.exchange.coinbase.com/products/BTC-USD/book": { bids: [["62000", "10", 1], ["61000", "20", 1]], asks: [["62010", "5", 1], ["64000", "50", 1]] },
      "https://fred.stlouisfed.org/graph/fredgraph.csv?id=DGS10": "observation_date,DGS10\n2026-10-20,4.40\n2026-11-11,4.55\n2026-11-18,4.61\n",
      "https://fred.stlouisfed.org/graph/fredgraph.csv?id=DGS2": "observation_date,DGS2\n2026-11-18,.\n",
      "https://nfs.faireconomy.media/ff_calendar_thisweek.json": [{ title: "Core PCE Price Index m/m", country: "USD", date: "2026-11-25T08:30:00-05:00", impact: "High", forecast: "0.2%", previous: "0.3%" }, { title: "German Ifo", country: "EUR", date: "2026-11-24T04:00:00-05:00", impact: "High" }],
    });
    const hl = async () => [{ coin: "BTC", mark: 62000, prevDayPx: 63000, funding: 0.00001, oi: 1000, dayNtlVlm: 1e9 } as never];
    const r = await collectMarket({ env: {}, now: NOW, fetchFn: f, hlContextsFn: hl });
    const by = Object.fromEntries(r.evidence.map((e) => [e.source, e]));
    expect(by["bitcoin-data"]!.data).toMatchObject({ sth_realized_price: 74100, lth_realized_price: 38000, sth_sopr: 0.97, nupl: 0.31, etf_flow_btc_7d: -3500 });
    expect(by["bitcoin-data"]!.text).toContain("(price -16.33% vs it)");
    expect(by.coinmetrics!.data).toMatchObject({ realized_price: 50000, mvrv: 1.24 });
    expect(r.notes.join(" ")).toContain("exchange flows unavailable");
    expect(by.orderbook!.data).toMatchObject({ coinbase_bids_2pct_usd_m: 1.84 });
    expect(by.fred!.text).toContain("10y Treasury 4.61% on 2026-11-18 (4.55% a week before, 4.4% a month before)");
    expect(by["macro-calendar"]!.text).toContain("Core PCE Price Index m/m (High, forecast 0.2%, previous 0.3%)");
    expect(by["macro-calendar"]!.text).not.toContain("Ifo");
  });

  test("options skew: the expiry nearest 30 days, 10% out of the money each side", () => {
    const now = Date.UTC(2026, 10, 19);
    const u = 62000;
    const rows = [
      { instrument_name: "BTC-27NOV26-56000-P", mark_iv: 70, underlying_price: u },
      { instrument_name: "BTC-25DEC26-56000-P", mark_iv: 58, underlying_price: u },
      { instrument_name: "BTC-25DEC26-62000-P", mark_iv: 50, underlying_price: u },
      { instrument_name: "BTC-25DEC26-62000-C", mark_iv: 48, underlying_price: u },
      { instrument_name: "BTC-25DEC26-68000-C", mark_iv: 46, underlying_price: u },
    ];
    expect(optionSkew(rows, now)!.data).toMatchObject({ skew_expiry: "2026-12-25", skew_days: 36, atm_iv: 49, skew_put_minus_call: 12 });
  });

  test("book depth: notional within each band of the mid", () => {
    const d = bookDepth([[99, 1], [97, 1], [90, 1]], [[101, 2], [104, 1]]);
    expect(d!.bands.map((b) => [b.pct, b.bidUsd, b.askUsd])).toEqual([[1, 99, 202], [2, 99, 202], [5, 196, 306]]);
  });

  test("Notion: off without a token; the page's text when shared", async () => {
    expect(await collectNotion({ env: {}, now: NOW })).toEqual({ evidence: [], notes: [] });
    const f = fakeFetch({
      "https://api.notion.com/v1/blocks/abc/children": { results: [{ id: "h", type: "heading_1", heading_1: { rich_text: [{ plain_text: "Regime Read" }] } }, { id: "p", type: "paragraph", paragraph: { rich_text: [{ plain_text: "Phase: breakdown." }] } }], has_more: false, next_cursor: null },
    });
    const r = await collectNotion({ env: { NOTION_TOKEN: "t", INTEL_NOTION_PAGE_ID: "abc" }, now: NOW, fetchFn: f });
    expect(r.evidence[0]).toMatchObject({ source: "weekly-tape", kind: "own_notes", url: null });
    expect(r.evidence[0]!.text).toBe("## Regime Read\nPhase: breakdown.");
  });
});

// ---------- the endpoint ----------

describe("GET /api/intel", () => {
  test("the thesis and its changelog, read only", async () => {
    const journal = new Journal(new MemoryKv());
    const app = createApp({ env: {}, journal, readRegimeFn: async (_e, now) => ({ at: now, m: null, error: "off" }), waitMs: 2000 });
    const empty = await (await app(new Request("https://j.example/api/intel"))).json();
    expect(empty).toEqual({ enabled: false, thesis: null, history: [], ask: null });
    await seedThesis(journal, SEED, { now: NOW });
    const full = await (await app(new Request("https://j.example/api/intel"))).json();
    expect(full.thesis.phase).toBe("Breakdown into capitulation, testing the August block");
    expect(full.history.length).toBeGreaterThan(1);
  });
});
