// Options by chart (src/options/read.ts): the greeks, what each chart may see, the assumption beside its number, the flow,
// and what a failed book does. No network.
import { describe, expect, test } from "bun:test";
import { chartOptions, contractOf, greeks, NET_ASSUMES, optionsBoard, optionsView, OPTIONS_EVERY_MS, type OptionRow, type OptionTrade } from "../src/options/read.ts";
import { chartPacket, writeLatest } from "../src/charts/store.ts";
import { MemoryKv } from "../src/journal/store.ts";
import { BUILT_CHARTS } from "../src/charts/settings.ts";
import type { Fetch } from "../src/http.ts";
import type { Report } from "../src/types.ts";

const H = 3_600_000, D = 24 * H;
const NOW = Date.UTC(2026, 10, 16, 12);
const at = (days: number) => Date.UTC(2026, 10, 16 + days, 8);
const row = (k: number, call: boolean, oi: number, days = 1, over: Partial<OptionRow> = {}): OptionRow => ({ coin: "BTC", exp: at(days), k, call, oi, iv: 60, fwd: 100, ...over });
const trade = (k: number, call: boolean, buy: boolean, amount: number, over: Partial<OptionTrade> = {}): OptionTrade => ({ coin: "BTC", exp: at(1), k, call, buy, amount, iv: 60, t: NOW - H, ...over });
const board = (rows: OptionRow[], trades: OptionTrade[] = [], over = {}) => ({ at: NOW, rows, trades, noFlow: [], gaps: [], ...over });

describe("the numbers", () => {
  test("a contract's name is read whole or not at all", () => {
    expect(contractOf("BTC-5JAN27-50000-C")).toEqual({ coin: "BTC", exp: Date.UTC(2027, 0, 5, 8), k: 50000, call: true });
    expect(contractOf("XRP_USDC-29JAN27-0d74-P")).toEqual({ coin: "XRP", exp: Date.UTC(2027, 0, 29, 8), k: 0.74, call: false });
    for (const x of ["BTC-PERPETUAL", "BTC-5FOO27-1-C", "BTC-5JAN27-50000-X", "undefined"]) expect(contractOf(x)).toBeNull();
  });

  test("gamma is the slope of delta, the same for a call and its put, and doesn't run away at expiry", () => {
    const g = (f: number, call = true) => greeks(f, 105, 60, 0.05, call), h = 0.01;
    expect(g(100).gamma).toBeCloseTo((g(100 + h).delta - g(100 - h).delta) / (2 * h), 4);
    expect(g(100, false).gamma).toBe(g(100).gamma);
    expect(g(100).delta - g(100, false).delta).toBeCloseTo(1, 10);
    expect(greeks(100, 100, 60, 1e-9, true).gamma).toBe(greeks(100, 100, 60, 1e-6, true).gamma);
  });

  test("gamma in dollars, its strikes, and the net under the assumption", () => {
    const v = optionsView("1h", "BTC", [row(100, true, 3e6), row(100, false, 1e6), row(110, true, 1e6)], null, NOW)!;
    const g = (k: number) => greeks(100, k, 60, (at(1) - NOW) / (365 * D), true).gamma * 100;
    expect(v.gamma_usd_per_1pct / 1e6).toBeCloseTo(4 * g(100) + g(110), 2);
    expect(v.dealers_assumed.net_usd_per_1pct / 1e6).toBeCloseTo(2 * g(100) + g(110), 2);
    expect(v.strikes[0]).toMatchObject({ px: 100, from_px_pct: 0 });
    expect([v.put_call, v.oi_usd, v.flow, v.dealers_assumed.trades_say]).toEqual([0.25, 5e8, null, null]);
    expect(v.dealers_assumed.reads).toStartWith("long gamma");
  });

  test("the flip is where calls and puts weigh the same, and none is said when there is none", () => {
    const flip = (rows: OptionRow[]) => optionsView("1h", "BTC", rows, null, NOW)!.dealers_assumed.flip_px;
    // Equal calls at 104 and puts at 96: the middle, a hair off for the log scale.
    expect(flip([row(104, true, 1e5), row(96, false, 1e5)])!).toBeCloseTo(100, 0);
    expect(flip([row(104, true, 1e5)])).toBeNull();
  });

  test("the biggest expiry's max pain and walls, and no skew where no contract is near 25 delta", () => {
    const v = optionsView("4h", "BTC", [row(90, false, 50), row(100, true, 10), row(100, false, 10), row(110, true, 70), row(100, true, 20, 8)], null, NOW)!;
    expect(v.biggest).toMatchObject({ expires: new Date(at(1)).toISOString(), oi_share_pct: 88, max_pain: 100, call_wall: 110, put_wall: 90, atm_iv: 60, skew_25d: null });
  });
});

describe("what a chart may see", () => {
  test("only the expiries inside its own reach, and none that is over", () => {
    const b = board([row(100, true, 1, 0), row(100, true, 1, 1), row(100, true, 1, 8), row(100, true, 1, 30), row(100, true, 1, 120)]);
    expect((["1h", "4h", "1d", "1w"] as const).map((tf) => chartOptions(b, tf, ["BTC"]).coins.BTC!.expiries)).toEqual([1, 2, 3, 4]);
    expect(chartOptions(board([row(100, true, 1, 30)]), "1h", ["BTC"]).coins).toEqual({});
  });

  test("the assumption travels with the number, and the trades are held against it", () => {
    const say = (t: OptionTrade[]) => chartOptions(board([row(100, true, 10)], t), "1h").coins.BTC!;
    const read = chartOptions(board([row(100, true, 10)]), "1h");
    expect(read.assumes.dealers).toBe(NET_ASSUMES);
    expect(Date.parse(read.at) - Date.parse(read.oi_at)).toBe(8 * 3_600_000);
    expect(say([trade(100, true, false, 5), trade(100, false, true, 5)]).dealers_assumed.trades_say).toEndWith("as assumed");
    expect(say([trade(100, true, true, 5), trade(100, false, true, 5)]).dealers_assumed.trades_say).toContain("the call half goes against");
    expect(say([trade(100, true, true, 5), trade(100, false, false, 5)]).dealers_assumed.trades_say).toContain("the opposite");
  });

  test("bought options leave dealers shorter gamma, sold ones longer; trades out of the window or the reach don't count", () => {
    const f = (t: OptionTrade[]) => optionsView("1h", "BTC", [row(100, true, 10)], t, NOW)!.flow!;
    const big = 1e6;
    expect(f([trade(100, true, true, big)]).dealer_gamma_change_usd_per_1pct).toBeLessThan(0);
    expect(f([trade(100, false, false, big)]).dealer_gamma_change_usd_per_1pct).toBeGreaterThan(0);
    expect(f([trade(100, true, true, big, { t: NOW - 5 * H }), trade(100, true, true, big, { exp: at(8) })]).trades).toBe(0);
  });
});

describe("the board", () => {
  type Reply = (book: string, kind: "book" | "trades", url: URL) => unknown;
  const web = (reply: Reply) => {
    const calls: string[] = [];
    const f = (async (u: string | URL | Request) => {
      const url = new URL(String(u)), book = url.searchParams.get("currency")!, kind = url.pathname.includes("trades") ? "trades" as const : "book" as const;
      calls.push(`${book} ${kind}`);
      const out = reply(book, kind, url);
      return out == null ? new Response("no", { status: 400 }) : Response.json({ result: out });
    }) as Fetch;
    return { f, calls };
  };
  const name = (book: string) => `${book === "USDC" ? "BTC_USDC" : book}-17NOV26-100-C`;
  const books: Reply = (b, kind) => (kind === "book" ? [{ instrument_name: name(b), open_interest: b === "USDC" ? 1 : 10, mark_iv: 60, underlying_price: 100 }] : { trades: [{ trade_id: `${b}1`, instrument_name: name(b), timestamp: NOW - H, direction: "buy", amount: 2, iv: 60 }], has_more: false });

  test("adds the coin's two books, and is shared for five minutes", async () => {
    const { f, calls } = web(books);
    const v = chartOptions(await optionsBoard(f, NOW), "1h", ["BTC"]).coins.BTC!;
    expect([v.oi_usd, v.flow!.trades, v.flow!.calls_net_coins]).toEqual([1000, 2, 4]);
    await optionsBoard(f, NOW + OPTIONS_EVERY_MS - 1);
    expect(calls).toHaveLength(6);
    await optionsBoard(f, NOW + OPTIONS_EVERY_MS);
    expect(calls).toHaveLength(12);
  });

  test("a coin with one of its books missing is left out, not read at a tenth; missing trades leave the flow null; neither is kept", async () => {
    const noBook = web((b, k, u) => (b === "BTC" && k === "book" ? null : books(b, k, u)));
    const a = chartOptions(await optionsBoard(noBook.f, NOW), "1h");
    expect([Object.keys(a.coins), a.gaps.length]).toEqual([["ETH"], 1]);
    await optionsBoard(noBook.f, NOW + 1);
    expect(noBook.calls.length).toBeGreaterThan(10);
    const noTrades = web((b, k, u) => (b === "BTC" && k === "trades" ? null : books(b, k, u)));
    const c = chartOptions(await optionsBoard(noTrades.f, NOW), "1h").coins;
    expect([c.BTC!.flow, c.ETH!.flow?.trades]).toEqual([null, 1]);
  });

  test("trades are read page by page, one on the seam counted once, and a day too long to read gives no flow", async () => {
    const t = (id: string, ts: number) => ({ trade_id: id, instrument_name: name("BTC"), timestamp: ts, direction: "buy", amount: 1, iv: 60 });
    const paged = web((b, k, u) => (b === "BTC" && k === "trades" ? (Number(u.searchParams.get("end_timestamp")) === NOW ? { trades: [t("a", NOW - 1), t("b", NOW - 2)], has_more: true } : { trades: [t("b", NOW - 2), t("c", NOW - 3)], has_more: false }) : books(b, k, u)));
    expect((await optionsBoard(paged.f, NOW)).trades.filter((x) => x.t > NOW - 10)).toHaveLength(3);
    const endless = web((b, k, u) => (b === "ETH" && k === "trades" ? { trades: [t("a", Number(u.searchParams.get("end_timestamp")) - 1)], has_more: true } : books(b, k, u)));
    expect((await optionsBoard(endless.f, NOW)).noFlow).toEqual(["ETH"]);
  });

  test("a chart's packet holds its own coins only", async () => {
    const kv = new MemoryKv(), read = { tf: "4h", closedAt: "", close: 100, atr: 1, hi: 1, lo: 1, moves: [], range: null, sweep: null };
    await writeLatest(kv, { generatedAt: new Date(NOW).toISOString(), ideas: [], features: {}, charts: { settings: BUILT_CHARTS, reads: { "4h": { BTC: read, ZEC: read } } } } as unknown as Report);
    const { f } = web(books);
    const p = await chartPacket(kv, "4h", NOW, () => optionsBoard(f, NOW));
    expect(Object.keys(p.options!.coins)).toEqual(["BTC"]);
    expect((await chartPacket(kv, "4h", NOW)).options).toBeNull();
  });
});
