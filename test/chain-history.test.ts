// The year of daily readings a conjecture is judged against (src/chain/history.ts). No network.
import { describe, expect, test } from "bun:test";
import { collectHistory, HISTORY_SERIES } from "../src/chain/history.ts";

const D = 86_400_000, NOW = Date.UTC(2026, 11, 23, 16);
const day = (k: number) => new Date(NOW - k * D).toISOString().slice(0, 10);
const net = (o: { cm?: number } = {}) => (async (u: string | URL | Request) => {
  const url = new URL(String(u));
  if (url.hostname === "bitview.space") {
    const ids = url.searchParams.get("series")!.split(","), end = Math.floor((NOW - Date.UTC(2009, 0, 1)) / D) + 1;
    return Response.json(ids.map((id) => ({ index: "day1", start: end - 3, end, data: id === "price_close" ? [110, 120, 130] : id.startsWith("realized_loss") ? [1, 2, 3] : [100, 100, 100] })));
  }
  if (url.hostname === "community-api.coinmetrics.io") return o.cm ? new Response("down", { status: o.cm }) : Response.json({ data: [2, 1].map((k) => ({ time: `${day(k)}T00:00:00Z`, PriceUSD: "1500", CapMVRVCur: "0.75", FlowInExNtv: "10", FlowOutExNtv: "30" })) });
  return new Response(`<table><tr><td>21 Dec 2026</td><td>1</td><td>(50.5)</td></tr><tr><td>22 Dec 2026</td><td>1</td><td>-</td></tr></table>`);
}) as unknown as typeof fetch;

describe("the history document", () => {
  test("every fact and level is dated and sourced, and an unfinished day is left out", async () => {
    const h = await collectHistory({ now: NOW, f: net() });
    expect(h.errors).toEqual([]);
    const btc = Object.fromEntries(h.coins.BTC!.facts.map((f) => [f.id, f]));
    expect(btc.realized_loss!.points.map(([, v]) => v)).toEqual([1, 2]);
    expect(btc.price_vs_sth!.points.at(-1)![1]).toBeCloseTo(20, 4);
    expect(btc.exchange_net!.points.at(-1)![1]).toBe(-20);
    expect(btc.etf_flow!.points).toEqual([[Math.floor(Date.UTC(2026, 11, 21) / D), -50.5]]); // a dash is no reading
    expect(h.coins.ETH!.levels).toMatchObject([{ id: "realized", px: 2000, venue: "coinmetrics" }]);
    expect(h.coins.ETH!.facts.find((f) => f.id === "price_vs_realized")!.points.at(-1)![1]).toBeCloseTo(-25, 4);
    expect(HISTORY_SERIES.length).toBe(13);
  });
  test("a source that fails keeps what was stored, with its old date, and says so", async () => {
    const prev = await collectHistory({ now: NOW, f: net() });
    const h = await collectHistory({ now: NOW + D, prev, f: net({ cm: 503 }) });
    expect(h.errors.filter((e) => e.startsWith("coinmetrics"))).toHaveLength(2);
    expect(h.coins.BTC!.facts.find((f) => f.id === "exchange_net")).toEqual(prev.coins.BTC!.facts.find((f) => f.id === "exchange_net")!);
  });
});
