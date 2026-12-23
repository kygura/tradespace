// OKX's liquidation feed is read back page by page, and says how far back it is complete (src/sources/okx.ts).
import { describe, expect, test } from "bun:test";
import { okxLiquidations } from "../src/sources/okx.ts";

const NOW = Date.parse("2026-12-20T12:00:00Z"), M = 60_000;
// The contract size is the real one: okx.ts keeps the first it reads for the life of the process, other test files included.
/** A feed with a fill every `every` ms back for `hours`; the page after `failAt` pages errors. */
function feed(every: number, hours: number, failAt = Infinity) {
  const all = Array.from({ length: Math.floor((hours * 60 * M) / every) }, (_, i) => ({ posSide: i % 2 ? "short" : "long", side: "sell", sz: "1", bkPx: "100", ts: String(NOW - (i + 1) * every) }));
  let pages = 0;
  const f = (async (input: RequestInfo | URL) => {
    const u = new URL(String(input));
    if (u.pathname.endsWith("/instruments")) return Response.json({ code: "0", msg: "", data: [{ instId: "BTC-USDT-SWAP", ctVal: "0.01" }] });
    if (++pages > failAt) return Response.json({ code: "50011", msg: "Too Many Requests", data: [] });
    const after = Number(u.searchParams.get("after") ?? Infinity);
    return Response.json({ code: "0", msg: "", data: [{ details: all.filter((x) => Number(x.ts) < after).slice(0, 100) }] });
  }) as typeof fetch;
  return { f, pages: () => pages, all };
}

describe("okxLiquidations", () => {
  test("reads back to the hours asked for, each fill once", async () => {
    const x = feed(M, 24);
    const r = await okxLiquidations("BTC", 100, x.f, NOW, { reachH: 8 });
    expect(r.windowMin).toBeGreaterThanOrEqual(480);
    expect(new Set(r.events!.map((e) => e.t)).size).toBe(r.count);
    expect(r.events!.filter((e) => e.t >= NOW - 480 * M).length).toBe(480);
    expect(x.pages()).toBe(5);
  });
  test("a quiet coin answered in one page is covered for the whole day", async () => {
    expect(await okxLiquidations("BTC", 100, feed(60 * M, 24).f, NOW, { reachH: 8 })).toMatchObject({ windowMin: 1440, count: 24 });
    expect(await okxLiquidations("BTC", 100, feed(M, 0).f, NOW)).toMatchObject({ windowMin: 1440, count: 0 });
  });
  test("a page that fails, or the page limit, leaves an honest shorter window", async () => {
    expect((await okxLiquidations("BTC", 100, feed(M, 24, 2).f, NOW)).windowMin).toBeLessThan(200);
    expect((await okxLiquidations("BTC", 100, feed(M, 24).f, NOW, { maxPages: 1 })).windowMin).toBe(100);
  });
});
