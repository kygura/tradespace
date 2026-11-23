import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { defaultAssets, hlDex, parseAssets } from "../src/watch/assets.ts";
import { collect } from "../src/watch/collect.ts";

describe("radar/assets.json", () => {
  test("parses crypto and HIP-3 equities, with CEX sources only where they apply", () => {
    const { file, dropped } = parseAssets(
      JSON.stringify({
        assets: [
          { symbol: "btc", venues: ["Breakout", "propr"] },
          { symbol: "NVDA", class: "equity", venues: ["propr"], hl: "xyz:NVDA" },
          { symbol: "NVDA", class: "equity", hl: "io:NVDA" },
          { symbol: "bad symbol!", class: "crypto" },
          { symbol: "X", class: "bond" },
        ],
      }),
    );
    expect(file.assets).toEqual([
      { symbol: "BTC", class: "crypto", venues: ["breakout", "propr"], hl: "BTC", cex: true },
      { symbol: "NVDA", class: "equity", venues: ["propr"], hl: "xyz:NVDA", cex: false },
    ]);
    expect(dropped).toEqual(["asset NVDA", "asset bad symbol!", "asset X"]);
  });

  test("the committed file parses whole, and without it the watch tracks CORE", () => {
    const { file, dropped } = parseAssets(readFileSync("radar/assets.json", "utf8"));
    expect(dropped).toEqual([]);
    expect(file.assets.some((a) => a.class === "equity" && hlDex(a.hl) === "xyz")).toBe(true);
    expect(defaultAssets().map((a) => a.symbol)).toContain("BTC");
  });
});

describe("collect with a HIP-3 equity", () => {
  test("asks the xyz dex for its contexts, reads its candles by prefixed name and skips the CEX sources", async () => {
    const now = Date.UTC(2026, 10, 23, 16, 0);
    const calls: string[] = [];
    const ctx = (mark: number) => ({ markPx: String(mark), oraclePx: String(mark), funding: "0.00001", openInterest: "1000", dayNtlVlm: "1", prevDayPx: String(mark) });
    const f = (async (url: string, init?: RequestInit) => {
      const u = String(url);
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      calls.push(body ? `${body.type}${body.dex ? `:${body.dex}` : ""}${body.req ? `:${body.req.coin}` : ""}` : u);
      if (body?.type === "metaAndAssetCtxs" && body.dex === "xyz") return Response.json([{ universe: [{ name: "xyz:NVDA", maxLeverage: 10 }] }, [ctx(180)]]);
      if (body?.type === "metaAndAssetCtxs") return Response.json([{ universe: [{ name: "BTC", maxLeverage: 40 }] }, [ctx(61_000)]]);
      if (body?.type === "candleSnapshot") return Response.json([{ t: now - 3_600_000, o: "1", h: "1", l: "1", c: "1", v: "1" }]);
      return new Response("blocked", { status: 403 });
    }) as unknown as typeof fetch;
    const { raws, venues } = await collect([{ symbol: "NVDA", class: "equity", venues: ["propr"], hl: "xyz:NVDA", cex: false }], {}, {}, f, now);
    expect(raws).toHaveLength(1);
    expect(raws[0]).toMatchObject({ coin: "NVDA", mark: 180, cexOi: null, liq: null, funding: { binance: null, bybit: null, okx: null } });
    expect(calls).toContain("metaAndAssetCtxs:xyz");
    expect(calls).toContain("candleSnapshot:xyz:NVDA");
    // No CEX call at all when no tracked asset has CEX perps.
    expect(calls.filter((c) => c.startsWith("http"))).toEqual([]);
    expect(venues["hyperliquid:xyz"]).toBe("ok");
  });
});
