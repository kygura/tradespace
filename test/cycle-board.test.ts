// The Regime page's board (src/cycle/board.ts, compass.ts, extra.ts): invented series, no network.
import { describe, expect, test } from "bun:test";
import { buildBoard, CYCLE_BOARD_KEY, halvings, isBoard, levelStatus, saveBoard } from "../src/cycle/board.ts";
import { bandOf, beatingBtc, HEADLINE_BANDS, meanIfHalf, percentiles } from "../src/cycle/compass.ts";
import { ALTS, CM_EXTRA, fetchExtra, FRED_EXTRA, type Extra } from "../src/cycle/extra.ts";
import { computeCycle, refreshCycle, type CycleInputs } from "../src/cycle/index.ts";
import { DAY, percentileRank, type Row } from "../src/cycle/indicators.ts";
import { flipsOf, type RegimeState } from "../src/cycle/vector.ts";
import { createApp } from "../src/journal/app.ts";
import { Journal, MemoryKv } from "../src/journal/store.ts";

const T0 = Date.UTC(2019, 0, 1);
const N = 2600;
const NOW = T0 + N * DAY + 3_600_000;
const days = (f: (i: number) => number, n = N): Row[] => Array.from({ length: n }, (_, i) => ({ t: T0 + i * DAY, v: f(i) }));
const wave = (base: number, swing: number, every: number) => days((i) => base * (1 + swing * Math.sin(i / every)));
/** A slow swing that ends in a long fall. */
const px = (i: number) => (i < 2400 ? 100 * (1.4 + Math.sin(i / 200)) : 100 * (1.4 + Math.sin(12)) * 0.995 ** (i - 2400));

const inputs: CycleInputs = {
  price: days(px),
  series: { "sth-realized-price": days(() => 95), "true-market-mean": days(() => 120), "sth-sopr": wave(1, 0.02, 40), "etf-flow-btc": days((i) => (i % 2 ? 50 : -60)), totalStablecoinMcapUSD: wave(1e9, 0.05, 90), RealizedCapUSD: wave(1e9, 0.08, 110) },
};
const extra = (): Extra => ({
  series: {
    ...Object.fromEntries(CM_EXTRA.map((k, j) => [k, k === "BlkCnt" ? days(() => 144) : wave(1.5, 0.3, 50 + 9 * j)])),
    ...Object.fromEntries(FRED_EXTRA.map((k, j) => [k, wave(4, 0.1, 60 + 7 * j)])),
    lth_realized_price: days(() => 30), supply_in_profit: wave(6e5, 0.3, 100), supply: days(() => 1e6), nupl: wave(0.3, 0.8, 100), fearGreed: wave(50, 0.6, 25),
  },
  alts: [1, 2, 3, 4, 5, 6].map((k) => days((i) => px(i) * (1 + (k > 2 ? i / N : -i / (2 * N))))),
  errors: [],
});
const board = buildBoard(inputs, extra(), NOW)!;

describe("the model's pieces", () => {
  test("percentiles rank as indicators.percentileRank does, from the day asked", () => {
    const x = wave(1, 0.5, 33).map((r) => r.v);
    const all = percentileRank(x, 1460, 365);
    const got = percentiles(x, 2300);
    expect(got[2299]).toBeNull();
    for (const i of [2300, 2450, N - 1]) expect(got[i]).toBeCloseTo(all[i]! * 100, 8);
  });

  test("a mean needs half its parts", () => {
    expect(meanIfHalf([[10], [null], [20], [null]], 1)).toEqual([15]);
    expect(meanIfHalf([[10], [null], [null]], 1)).toEqual([null]);
  });

  test("bands are 20 points each and 100 stays in the last", () => {
    expect([0, 19.9, 20, 100].map((s) => bandOf(s, HEADLINE_BANDS))).toEqual(["Risk-off", "Risk-off", "Defensive", "Risk-on"]);
    expect(bandOf(null, HEADLINE_BANDS)).toBeNull();
  });

  test("a flip is one extreme to the other, not a mild step", () => {
    const s: (RegimeState | null)[] = [null, "strong_risk_off", "mild_risk_off", "strong_risk_off", "mild_risk_on", "strong_risk_on"];
    expect(flipsOf([0, 1, 2, 3, 4, 5], s, [1, 2, 3, 4, 5, 6])).toEqual([{ t: 5, from: "mild_risk_on", to: "strong_risk_on", price: 6 }]);
  });

  test("a level is held, lost or just crossed by the last two closes", () => {
    expect(levelStatus([2, 2], [1, 1], 1)).toBe("holding");
    expect(levelStatus([1, 1], [1, 1], 1)).toBe("lost");
    expect(levelStatus([1, 2], [1, 1], 1)).toBe("contested");
    expect(levelStatus([1, 2], [null, 1], 1)).toBeNull();
  });

  test("halvings come from the block count", () => {
    const got = halvings(days(() => 1000, 430));
    expect(got).toEqual([209, 419].map((d) => new Date(T0 + d * DAY).toISOString().slice(0, 10)));
  });

  test("rotation needs five coins", () => {
    const { price } = inputs;
    const spine = price.map((r) => r.t);
    const btc = price.map((r) => r.v);
    expect(beatingBtc(extra().alts, spine, btc)[N - 1]).toBeCloseTo((100 * 4) / 6, 6);
    expect(beatingBtc(extra().alts.slice(0, 4), spine, btc)[N - 1]).toBeNull();
  });
});

describe("the board", () => {
  test("its regime is the desk's own", () => {
    const o = computeCycle(inputs, NOW);
    expect<string | null>(board.regime.state).toBe(o.vectorState);
    expect(board.regime.since).toBe(o.vectorSince);
    expect<string | null>(board.phase.name).toBe(o.htfPhase);
    expect<string | null>(board.cost).toBe(o.wocPhase);
    expect(board.asOf).toBe(o.asOf!);
    expect(board.gauges.stress.now).toBeCloseTo((100 * board.regime.signs.filter((s) => s.on).length) / 6, 1);
  });

  test("seven levels, highest first, each with its side", () => {
    expect(board.levels.map((l) => l.key).sort()).toEqual(["avg200", "etf", "lth", "mean_mvrv", "realized", "sth", "tmm"]);
    expect(board.levels.map((l) => l.value)).toEqual([...board.levels.map((l) => l.value)].sort((a, b) => b - a));
    const sth = board.levels.find((l) => l.key === "sth")!;
    expect(sth.status).toBe(board.price > 95 ? "holding" : "lost");
    expect(Math.sign(sth.gap)).toBe(Math.sign(board.price - 95));
  });

  test("the score is the mean of the four headline lenses", () => {
    const four = board.compass.lenses.filter((l) => l.headline);
    expect(four.length).toBe(4);
    expect(board.compass.score!).toBeCloseTo(four.reduce((a, l) => a + l.score!, 0) / 4, 0);
  });

  test("a missing source blanks what needs it and nothing else", () => {
    const e = extra();
    for (const k of FRED_EXTRA) delete e.series[k];
    const b = buildBoard(inputs, { ...e, alts: [], errors: ["FRED DGS10: HTTP 403"] }, NOW)!;
    const lens = (k: string) => b.compass.lenses.find((l) => l.key === k)!;
    expect(lens("macro").score).toBeNull();
    expect(lens("rotation").score).toBeNull();
    expect(lens("flows").score).toBe(board.compass.lenses.find((l) => l.key === "flows")!.score);
    expect(b.macro.us10y).toBeNull();
    expect(b.regime).toEqual(board.regime);
    expect(b.errors.length).toBe(1);
  });

  test("moved on by years, only the dates change", () => {
    const by = 3650 * DAY;
    const on = (r: Row[]) => r.map((x) => ({ t: x.t + by, v: x.v }));
    const map = (s: Record<string, Row[]>) => Object.fromEntries(Object.entries(s).map(([k, v]) => [k, on(v)]));
    const e = extra();
    const later = buildBoard({ price: on(inputs.price), series: map(inputs.series) }, { series: map(e.series), alts: e.alts.map(on), errors: [] }, NOW + by)!;
    expect(later.compass.score).toBe(board.compass.score);
    expect(later.levels).toEqual(board.levels);
    expect(later.asOf).not.toBe(board.asOf);
  });

  test("no prices, no board", () => expect(buildBoard({ price: [], series: {} }, extra(), NOW)).toBeNull());
});

describe("reading and keeping it", () => {
  const down = (async () => new Response("down", { status: 404 })) as unknown as typeof fetch;

  test("every source fails on its own and none is bitcoin-data", async () => {
    const asked: string[] = [];
    const f = (async (u: string | URL | Request) => {
      asked.push(String(u));
      return new Response("no", { status: 404 });
    }) as unknown as typeof fetch;
    const r = await fetchExtra(f, { MACRO_FRED_FEED_URL: "https://feed.example/fred" }, NOW);
    expect(r.errors.length).toBe(4 + FRED_EXTRA.length);
    expect(asked.some((u) => u.includes("bitcoin-data"))).toBe(false);
    expect(asked.filter((u) => u.startsWith("https://feed.example/fred?id=")).length).toBe(FRED_EXTRA.length);
  });

  test("the coins are the largest by open interest, Bitcoin aside", async () => {
    const read: string[] = [];
    const names = ["BTC", ...Array.from({ length: 20 }, (_, i) => `C${i}`)];
    const f = (async (_u: string, init?: RequestInit) => {
      const b = JSON.parse(String(init?.body ?? "{}"));
      if (b.type === "metaAndAssetCtxs") return Response.json([{ universe: names.map((name) => ({ name, szDecimals: 2, maxLeverage: 10 })) }, names.map((_, i) => ({ markPx: "2", oraclePx: "2", funding: "0", openInterest: String(i), dayNtlVlm: "1", prevDayPx: "2" }))]);
      if (b.type === "candleSnapshot") {
        read.push(b.req.coin);
        return Response.json([{ t: NOW - 2 * DAY, c: "1" }]);
      }
      return new Response("no", { status: 404 });
    }) as unknown as typeof fetch;
    const r = await fetchExtra(f, { MACRO_FRED_FEED_URL: "https://feed.example/fred" }, NOW);
    expect(read).toEqual(names.slice(-ALTS).reverse());
    expect(r.alts.length).toBe(ALTS);
  });

  test("saved with what is missing named", async () => {
    const kv = new MemoryKv();
    await saveBoard(kv, down, { MACRO_FRED_FEED_URL: "https://feed.example/fred" }, inputs, NOW, 0);
    const b = await kv.get(CYCLE_BOARD_KEY);
    expect(isBoard(b)).toBe(true);
    expect(isBoard(b) && b.errors.length).toBeGreaterThan(0);
    expect(isBoard(b) && b.regime.state).toBe(board.regime.state);
  });

  test("only a complete cycle read hands its inputs on, once a day", async () => {
    const cm = { data: inputs.price.map((r) => ({ time: new Date(r.t).toISOString(), PriceUSD: String(r.v), CapMrktCurUSD: "2", CapMVRVCur: "1" })) };
    const bg = inputs.price.map((r) => ({ d: "x", unixTs: r.t / 1000, v: "1" }));
    const st = inputs.price.map((r) => ({ date: String(r.t / 1000), totalCirculatingUSD: { peggedUSD: 5 } }));
    const net = (bad = false) => (async (u: string) => (u.includes("coinmetrics") ? Response.json(cm) : u.includes("llama") ? Response.json(st) : bad ? new Response("no", { status: 429 }) : Response.json(bg))) as unknown as typeof fetch;
    let kept = 0;
    const keep = () => void kept++;
    const partial = await refreshCycle(null, { fetch: net(true), env: {}, now: NOW, keep });
    expect([kept, partial.board]).toEqual([0, undefined]);
    const full = await refreshCycle(null, { fetch: net(), env: {}, now: NOW, keep });
    expect([kept, full.board]).toEqual([1, true]);
    expect(await refreshCycle(full, { fetch: net(), env: {}, now: NOW + 2 * 3_600_000, keep })).toBe(full);
    // A cache from before the board: read again an hour later, but only for a caller that keeps boards.
    const { board: _, ...old } = full;
    expect(await refreshCycle(old, { fetch: net(), env: {}, now: NOW + 2 * 3_600_000 })).toBe(old);
    await refreshCycle(old, { fetch: net(), env: {}, now: NOW + 2 * 3_600_000, keep });
    expect(kept).toBe(2);
  });

  test("GET /api/cycle serves it behind the sign-in, and null for anything else in its place", async () => {
    const kv = new MemoryKv();
    const app = createApp({ env: { APP_PASSWORD: "pw" }, journal: new Journal(kv) });
    const get = (headers: Record<string, string> = {}) => app(new Request("http://localhost/api/cycle", { headers }));
    expect((await get()).status).toBe(401);
    const login = await app(new Request("http://localhost/api/login", { method: "POST", headers: { "content-type": "application/json", origin: "http://localhost" }, body: JSON.stringify({ password: "pw" }) }));
    const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0]!;
    await kv.set(CYCLE_BOARD_KEY, { v: 0 });
    expect(((await (await get({ cookie })).json()) as { board: unknown }).board).toBeNull();
    await kv.set(CYCLE_BOARD_KEY, board);
    expect(((await (await get({ cookie })).json()) as { board: unknown }).board).toEqual(JSON.parse(JSON.stringify(board)));
  });
});
