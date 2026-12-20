import { describe, expect, test } from "bun:test";
import { cexFeedReadOn, cexFeedUrl, createCexFeedReader, fetchFeedUrl, type CexFeed } from "../src/watch/cexfeed.ts";

const doc: CexFeed = { v: 1, at: "2026-12-21T00:00:00.000Z", coins: { BTC: { funding: { binance: { apr: 10, at: "2026-12-21T00:00:00.000Z" } } } }, venues: { "binance:funding": "ok" } };
const fakeFetch = (body: unknown, status = 200) => {
  const calls: string[] = [];
  const f = (async (url: string | URL | Request) => {
    calls.push(String(url));
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  return { f, calls };
};

describe("CEX feed over HTTP (RADAR_CEX_FEED_URL)", () => {
  test("the URL turns the read on", () => {
    expect(cexFeedUrl({})).toBeNull();
    expect(cexFeedReadOn({ RADAR_CEX_FEED_URL: "https://x.example/api/cexfeed" })).toBe(true);
    expect(cexFeedReadOn({})).toBe(false);
  });

  test("fetchFeedUrl returns the document, null for a non-feed, throws on HTTP errors", async () => {
    expect(await fetchFeedUrl("https://x", fakeFetch(doc).f)).toEqual(doc);
    expect(await fetchFeedUrl("https://x", fakeFetch({ nope: 1 }).f)).toBeNull();
    await expect(fetchFeedUrl("https://x", fakeFetch({}, 502).f)).rejects.toThrow("502");
  });

  test("the reader uses the URL without a store, caches for RADAR_FEED_MAX_AGE and keeps the last good copy", async () => {
    const ok = fakeFetch(doc);
    const read = createCexFeedReader(null, { RADAR_CEX_FEED_URL: "https://x/api/cexfeed", RADAR_FEED_MAX_AGE: "15m" }, ok.f);
    const t0 = Date.parse(doc.at);
    expect(await read(t0)).toEqual(doc);
    expect(await read(t0 + 60_000)).toEqual(doc);
    expect(ok.calls.length).toBe(1);
    expect(await read(t0 + 16 * 60_000)).toEqual(doc);
    expect(ok.calls.length).toBe(2);
  });

  test("a failing URL after a good read serves the last good copy", async () => {
    let n = 0;
    const f = (async () => (n++ === 0 ? new Response(JSON.stringify(doc)) : new Response("down", { status: 503 }))) as unknown as typeof fetch;
    const read = createCexFeedReader(null, { RADAR_CEX_FEED_URL: "https://x", RADAR_FEED_MAX_AGE: "1m" }, f);
    const t0 = Date.parse(doc.at);
    expect(await read(t0)).toEqual(doc);
    expect(await read(t0 + 5 * 60_000)).toEqual(doc);
  });
});
