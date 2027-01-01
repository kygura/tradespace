// The keyless market routes: asking for other windows, or all at once, adds no upstream read.
import { afterEach, expect, test } from "bun:test";
import { createApp } from "../src/journal/app.ts";
import { Journal, MemoryKv } from "../src/journal/store.ts";
import { resetMacroCache } from "../src/macro.ts";
import { resetNewsCache } from "../src/news/briefing.ts";

const real = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = real;
  resetNewsCache();
});

test("ten windows at once cost what one does, on the snapshot, the briefing and the relay", async () => {
  let calls: string[] = [];
  globalThis.fetch = (async (u: string | URL | Request) => {
    calls.push(u instanceof Request ? u.url : String(u));
    await Bun.sleep(2);
    return new Response("{}", { status: 404 });
  }) as unknown as typeof fetch;
  const app = createApp({ env: { APP_PASSWORD: "pw", NEWS_FEEDS: "a|crypto|https://feed.example/rss" }, journal: new Journal(new MemoryKv()) });
  const ask = async (path: string, hours: number[]) => {
    resetNewsCache();
    resetMacroCache();
    calls = [];
    const r = await Promise.all(hours.map((h) => app(new Request(`http://x${path}&hours=${h}`))));
    expect(r.map((x) => x.status)).toEqual(hours.map(() => 200));
    return calls.filter((u) => !u.includes("volatility")).length;
  };
  const ten = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  const one = await ask("/api/public/briefing?a=1", [1]);
  expect(one).toBeGreaterThan(0);
  expect(await ask("/api/public/briefing?a=1", ten)).toBe(one);
  expect(await ask("/api/public/relay?market=briefing", ten)).toBe(one);
  const snap = await ask("/api/public/desk-snapshot?coins=AAA", [1]);
  expect(snap).toBeGreaterThan(one);
  // Another unknown coin, so nothing is kept from the first.
  expect(await ask("/api/public/desk-snapshot?coins=BBB", ten)).toBe(snap);
  expect(calls.filter((u) => u.includes("feed.example"))).toHaveLength(1);
}, 30_000);
