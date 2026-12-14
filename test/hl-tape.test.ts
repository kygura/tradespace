import { describe, expect, test } from "bun:test";
import { createApp } from "../src/journal/app.ts";
import { Journal, MemoryKv } from "../src/journal/store.ts";
import { getTape, tapeCoins } from "../src/sources/hl-tape.ts";

const NOW = Date.parse("2026-12-14T15:30:00Z");
const ctx = (mark: number, prev: number, funding: number, oi: number, vlm = 1e8) => ({
  markPx: String(mark), oraclePx: String(mark), funding: String(funding), openInterest: String(oi), dayNtlVlm: String(vlm), prevDayPx: String(prev),
});
const MAIN = [
  { universe: [{ name: "BTC", maxLeverage: 40 }, { name: "ETH", maxLeverage: 25 }, { name: "OLD", maxLeverage: 3, isDelisted: true }] },
  [ctx(47000, 47940, 0.0000125, 50000), ctx(1470, 1480, -0.00001, 400000), ctx(1, 1, 0, 1)],
];
const XYZ = [{ universe: [{ name: "xyz:NVDA", maxLeverage: 10 }, { name: "xyz:SP500", maxLeverage: 20 }] }, [ctx(180, 175, 0.00002, 100000), ctx(6900, 7000, 0, 1000)]];
const VNTL = [{ universe: [{ name: "vntl:ANTHROPIC", maxLeverage: 3 }] }, [ctx(420, 400, 0.0001, 2000)]];

function fakeFetch(calls: string[] = []): typeof fetch {
  return (async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}"));
    calls.push(body.type + (body.dex ? ":" + body.dex : ""));
    if (body.type === "perpDexs") return Response.json([null, { name: "xyz" }, { name: "vntl" }, { name: "broken" }]);
    if (body.type === "metaAndAssetCtxs") {
      if (!body.dex) return Response.json(MAIN);
      if (body.dex === "xyz") return Response.json(XYZ);
      if (body.dex === "vntl") return Response.json(VNTL);
      return new Response("nope", { status: 500 });
    }
    return new Response("?", { status: 400 });
  }) as typeof fetch;
}

describe("hl tape", () => {
  test("price, 24h change, funding per 8h in percent and OI in $M; dexes and aliases searched only when needed", async () => {
    const calls: string[] = [];
    const t = await getTape(["BTC", "NVDA", "ANT", "ZZZ"], fakeFetch(calls), NOW);
    expect(t.at).toBe("2026-12-14T15:30:00.000Z");
    const btc = t.rows.find((r) => r.sym === "BTC")!;
    expect(btc.price).toBe(47000);
    expect(btc.chg24h).toBeCloseTo(-1.961, 3);
    expect(btc.funding8h).toBeCloseTo(0.01, 5);
    expect(btc.oiUsdM).toBe(2350);
    expect(t.rows.find((r) => r.sym === "NVDA")!.market).toBe("xyz:NVDA");
    expect(t.rows.find((r) => r.sym === "ANT")!.market).toBe("vntl:ANTHROPIC");
    expect(t.missing).toEqual(["ZZZ"]);
    expect(calls).toContain("perpDexs");
  });

  test("main perps alone when everything is there", async () => {
    const calls: string[] = [];
    const t = await getTape(["BTC", "ETH"], fakeFetch(calls), NOW);
    expect(t.rows.map((r) => r.sym)).toEqual(["BTC", "ETH"]);
    expect(calls).toEqual(["metaAndAssetCtxs"]);
  });

  test("coins are cleaned", () => {
    expect(tapeCoins("btc, eth,<x>,SP500")).toEqual(["BTC", "ETH", "SP500"]);
    expect(tapeCoins(null)).toEqual([]);
  });

  test("GET /api/public/tape answers without a session, short edge cache; GET only", async () => {
    const app = createApp({ env: { APP_PASSWORD: "pw" }, journal: new Journal(new MemoryKv()), tape: { fetch: fakeFetch(), now: NOW } });
    const r = await app(new Request("http://x/api/server?__path=/api/public/tape&coins=BTC,SP500"));
    expect(r.status).toBe(200);
    expect(r.headers.get("cache-control")).toContain("s-maxage=10");
    const b = (await r.json()) as { src: string; rows: Array<{ sym: string }> };
    expect(b.src).toBe("Hyperliquid");
    expect(b.rows.map((x) => x.sym)).toEqual(["BTC", "SP500"]);
    expect((await app(new Request("http://x/api/public/tape", { method: "POST" }))).status).toBe(405);
  });
});
