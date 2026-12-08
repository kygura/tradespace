import { beforeEach, describe, expect, test } from "bun:test";
import { createApp } from "../src/journal/app.ts";
import { Journal, MemoryKv } from "../src/journal/store.ts";
import { resetMacroCache } from "../src/macro.ts";
import { NEWS_FEEDS, briefingText, collectHeadlines, getBriefing, newsFeedsFromEnv, resetNewsCache, type NewsFeed } from "../src/news/briefing.ts";
import { parseFeed } from "../src/watch/wire.ts";

const NOW = Date.parse("2026-12-08T14:30:00Z");
const ago = (min: number) => new Date(NOW - min * 60_000).toUTCString();

const rss = (items: Array<{ title: string; min: number; link?: string }>) =>
  `<?xml version="1.0"?><rss><channel>${items.map((i) => `<item><title><![CDATA[${i.title}]]></title><pubDate>${ago(i.min)}</pubDate>${i.link ? `<link>${i.link}</link>` : ""}</item>`).join("")}</channel></rss>`;

const FEEDS: NewsFeed[] = [
  { id: "fed-press", name: "Federal Reserve", group: "policy", url: "https://fed.example/press.xml" },
  { id: "cnbc-top", name: "CNBC", group: "markets", url: "https://cnbc.example/top.xml" },
  { id: "coindesk", name: "CoinDesk", group: "crypto", url: "https://coindesk.example/rss" },
  { id: "dead", name: "Dead feed", group: "markets", url: "https://dead.example/rss" },
];

/** Serves the feeds above; FRED, Yahoo and the rest of the macro block's sources get a 503 (a gap, never an error). */
function fakeFetch(calls: string[] = []): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    calls.push(url);
    const ok = (body: string) => new Response(body, { status: 200 });
    if (url.startsWith("https://fed.example")) return ok(rss([{ title: "Federal Reserve issues FOMC statement", min: 30, link: "https://www.federalreserve.gov/x.htm" }, { title: "Old release", min: 60 * 30 }]));
    if (url.startsWith("https://cnbc.example")) return ok(rss([{ title: "Stocks slide as yields jump", min: 10 }, { title: "Exchange halts withdrawals after hack", min: 5 }]));
    if (url.startsWith("https://coindesk.example")) return ok(rss([{ title: "Stocks slide as yields jump!", min: 2 }, { title: "Bitcoin ETF flows turn positive", min: 90 }]));
    return new Response("down", { status: 503 });
  }) as typeof fetch;
}

beforeEach(() => {
  resetNewsCache();
  resetMacroCache();
});

describe("feed parsing", () => {
  test("keeps RSS <link> text and Atom href links, http(s) only", () => {
    const xml = `<rss><item><title>A</title><pubDate>${ago(1)}</pubDate><link>https://a.example/1</link></item>
      <item><title>B</title><pubDate>${ago(2)}</pubDate><link>javascript:alert(1)</link></item></rss>
      <feed><entry><title>C</title><updated>${new Date(NOW).toISOString()}</updated><link rel="alternate" href="https://c.example/x?a=1&amp;b=2"/></entry></feed>`;
    const items = parseFeed(xml, "x");
    expect(items.map((x) => [x.title, x.link])).toEqual([["A", "https://a.example/1"], ["B", undefined], ["C", "https://c.example/x?a=1&b=2"]]);
  });
});

describe("headlines", () => {
  test("window, dedupe (newest kept), shock tag, group and per-feed status", async () => {
    const r = await collectHeadlines(FEEDS, NOW, 24, fakeFetch());
    expect(r.headlines.map((h) => h.title)).toEqual([
      "Stocks slide as yields jump!",
      "Exchange halts withdrawals after hack",
      "Federal Reserve issues FOMC statement",
      "Bitcoin ETF flows turn positive",
    ]);
    expect(r.headlines[0]!.source).toBe("CoinDesk");
    expect(r.headlines[1]!.shock).toBe(true);
    expect(r.headlines[2]!.shock).toBeUndefined();
    expect(r.headlines[2]!.group).toBe("policy");
    expect(r.headlines[2]!.link).toBe("https://www.federalreserve.gov/x.htm");
    expect(r.feeds).toEqual([
      { id: "fed-press", name: "Federal Reserve", ok: true, items: 1 },
      { id: "cnbc-top", name: "CNBC", ok: true, items: 2 },
      { id: "coindesk", name: "CoinDesk", ok: true, items: 2 },
      { id: "dead", name: "Dead feed", ok: false, items: 0 },
    ]);
  });

  test("a 1-hour window keeps only the last hour", async () => {
    const r = await collectHeadlines(FEEDS, NOW, 1, fakeFetch());
    expect(r.headlines.map((h) => h.title)).toEqual(["Stocks slide as yields jump!", "Exchange halts withdrawals after hack", "Federal Reserve issues FOMC statement"]);
  });

  test("NEWS_FEEDS overrides the catalog; off turns it off; bad entries are dropped", () => {
    expect(newsFeedsFromEnv(undefined)).toBe(NEWS_FEEDS);
    expect(newsFeedsFromEnv("off")).toEqual([]);
    expect(newsFeedsFromEnv("a|crypto|https://a.example/rss, b|nope|https://b.example, c|policy|http://c.example")).toEqual([{ id: "a", name: "a", group: "crypto", url: "https://a.example/rss" }]);
  });

  test("the catalog covers the sources the brief names, every feed https", () => {
    const ids = NEWS_FEEDS.map((x) => x.id);
    for (const id of ["fed-press", "fed-speeches", "bls", "treasury", "cnbc-top", "marketwatch", "yahoo", "investing-markets", "ft-markets", "wsj-markets", "investinglive", "reuters", "bloomberg", "coindesk", "theblock", "cointelegraph", "decrypt"]) expect(ids).toContain(id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const f of NEWS_FEEDS) expect(f.url.startsWith("https://")).toBe(true);
  });
});

describe("briefing", () => {
  const env = { NEWS_FEEDS: FEEDS.map((f) => `${f.id}|${f.group}|${f.url}`).join(",") };
  // "dead" is not in the catalog, so its name is its id.

  test("headlines, a macro block with gaps, and the calendar inside its window", async () => {
    const b = await getBriefing({ env, fetch: fakeFetch(), now: NOW });
    expect(b.generatedAt).toBe(new Date(NOW).toISOString());
    expect(b.headlines).toHaveLength(4);
    expect(b.macro.gaps.length).toBeGreaterThan(0);
    // FOMC 2026-12-09 and CPI 2026-12-10 are inside the next 7 days.
    const names = b.calendar.events.map((e) => e.kind);
    expect(names).toContain("fomc");
    expect(names).toContain("cpi");
    for (const e of b.calendar.events) {
      const t = Date.parse(e.at);
      expect(t).toBeGreaterThanOrEqual(NOW - 24 * 3_600_000);
      expect(t).toBeLessThanOrEqual(NOW + 7 * 86_400_000);
    }
    const text = briefingText(b);
    expect(text).toContain("HEADLINES (last 24h");
    expect(text).toContain("failed: dead");
    expect(text).toContain("SHOCK | Exchange halts withdrawals after hack");
    expect(text).toContain("CALENDAR");
  });

  test("headlines are cached for 5 minutes", async () => {
    const calls: string[] = [];
    await getBriefing({ env, fetch: fakeFetch(calls), now: NOW });
    const first = calls.filter((u) => u.includes(".example")).length;
    await getBriefing({ env, fetch: fakeFetch(calls), now: NOW + 4 * 60_000 });
    expect(calls.filter((u) => u.includes(".example")).length).toBe(first);
    await getBriefing({ env, fetch: fakeFetch(calls), now: NOW + 6 * 60_000 });
    expect(calls.filter((u) => u.includes(".example")).length).toBe(first * 2);
  });

  test("hours is clamped to 1..48", async () => {
    expect((await getBriefing({ env, fetch: fakeFetch(), now: NOW, hours: 500 })).hours).toBe(48);
    resetNewsCache();
    expect((await getBriefing({ env, fetch: fakeFetch(), now: NOW, hours: 0.2 })).hours).toBe(1);
  });
});

describe("GET /api/public/briefing", () => {
  const app = () =>
    createApp({
      env: { JOURNAL_PASSWORD: "pw", NEWS_FEEDS: FEEDS.map((f) => `${f.id}|${f.group}|${f.url}`).join(",") },
      journal: new Journal(new MemoryKv()),
      briefing: { fetch: fakeFetch(), now: NOW },
    });

  test("answers without a session or key, JSON by default, cached at the edge", async () => {
    const r = await app()(new Request("http://x/api/public/briefing"));
    expect(r.status).toBe(200);
    expect(r.headers.get("cache-control")).toContain("s-maxage=300");
    const b = (await r.json()) as { headlines: unknown[]; macro: { lines: string[] }; calendar: { events: unknown[] } };
    expect(b.headlines).toHaveLength(4);
    expect(Array.isArray(b.macro.lines)).toBe(true);
    expect(b.calendar.events.length).toBeGreaterThan(0);
  });

  test("format=text and the Vercel rewrite path; hours narrows the window", async () => {
    const r = await app()(new Request("http://x/api/server?__path=/api/public/briefing&format=text&hours=1"));
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toContain("text/plain");
    const t = await r.text();
    expect(t).toContain("HEADLINES (last 1h");
    expect(t).not.toContain("Bitcoin ETF flows turn positive");
  });

  test("GET only, and the rest of /api/public stays behind the sign-in", async () => {
    expect((await app()(new Request("http://x/api/public/briefing", { method: "POST" }))).status).toBe(405);
    expect((await app()(new Request("http://x/api/public/other"))).status).toBe(401);
  });
});
