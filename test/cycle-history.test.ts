// Past cycles beside the current one (src/cycle/history.ts), on invented prices. No network.
import { describe, expect, test } from "bun:test";
import { cycleHistory, STOOD_DAYS } from "../src/cycle/history.ts";
import { computeHistory, refreshCycle, type CycleCache } from "../src/cycle/index.ts";
import { DAY } from "../src/cycle/indicators.ts";
import { createApp } from "../src/journal/app.ts";
import { Journal, MemoryKv } from "../src/journal/store.ts";

const T0 = Date.UTC(2001, 0, 1);
const iso = (i: number) => new Date(T0 + i * DAY).toISOString().slice(0, 10);

/** Straight lines between [day, price] corners, one close a day. */
function closes(corners: [number, number][]): { t: number; v: number }[] {
  const out: { t: number; v: number }[] = [];
  for (let k = 1; k < corners.length; k++) {
    const [d0, p0] = corners[k - 1]!;
    const [d1, p1] = corners[k]!;
    for (let d = d0; d < d1; d++) out.push({ t: T0 + d * DAY, v: p0 + ((p1 - p0) * (d - d0)) / (d1 - d0) });
  }
  const [d, p] = corners.at(-1)!;
  return [...out, { t: T0 + d * DAY, v: p }];
}
const read = (rows: { t: number; v: number }[]) => computeHistory({ price: rows, series: {} }, rows.at(-1)!.t + DAY)!;

// A high at day 100 that stood 600 days, a short one at 900 (120 days), then the current high at 1,400.
const CORNERS: [number, number][] = [[0, 50], [100, 100], [300, 20], [700, 100], [900, 200], [960, 90], [1020, 200], [1400, 400], [1600, 160], [1650, 180]];

describe("cycleHistory", () => {
  const h = read(closes(CORNERS));

  test("a past cycle is a high that stood a year; a shorter one is not", () => {
    expect(h.past.length).toBe(1);
    const [c] = h.past;
    expect(c!.high).toEqual({ date: iso(100), price: 100 });
    expect(c!.low).toEqual({ date: iso(300), price: 20 });
    expect(c!.fall).toBe(-0.8);
    expect(c!.highToLow).toBe(200);
    // The first close above 100, not the day it is matched.
    expect(c!.lowToNewHigh).toBe(401);
  });

  test("time near the low counts closes within a quarter above it, and when the last one came", () => {
    // Down 0.4 a day, back up 0.2 a day: 25 or less for 12 days before, the day itself, and 25 after.
    expect(h.past[0]!.nearLow).toEqual({ closes: 38, lastAfter: 25 });
  });

  test("the current cycle is the latest high, with its low so far", () => {
    expect(h.asOf).toBe(iso(1650));
    expect(h.now.high).toEqual({ date: iso(1400), price: 400 });
    expect(h.now.low).toEqual({ date: iso(1600), price: 160 });
    expect([h.now.daysSinceHigh, h.now.daysSinceLow, h.now.fallNow, h.now.fall]).toEqual([250, 50, -0.55, -0.6]);
    expect(h.now.lowToNewHigh).toBeNull();
    // 90 days after the low hasn't come yet.
    expect(h.now.vol.after).toBeNull();
    expect(h.now.vol.at).toBeGreaterThan(0);
  });

  test("new days move it: a lower close is the new low, and a new high ends the cycle", () => {
    const lower = read(closes([...CORNERS, [1700, 150]]));
    expect(lower.now.low).toEqual({ date: iso(1700), price: 150 });
    expect(lower.past).toEqual(h.past);
    const over = read(closes([...CORNERS, [1900, 401]]));
    expect(over.past.map((c) => c.high.date)).toEqual([iso(100), iso(1400)]);
    expect(over.now).toMatchObject({ daysSinceHigh: 0, daysSinceLow: 0, fallNow: 0, high: { price: 401 }, low: { price: 401 } });
    expect(1900 - 1400).toBeGreaterThanOrEqual(STOOD_DAYS);
  });

  test("moving the whole history on by years changes the dates and nothing else", () => {
    const rows = closes(CORNERS).map((r) => ({ t: r.t + 4000 * DAY, v: r.v }));
    const later = read(rows);
    expect(later.past[0]!.high.date).toBe(iso(4100));
    expect(later.past.map(({ fall, highToLow, nearLow, vol, lowToNewHigh }) => ({ fall, highToLow, nearLow, vol, lowToNewHigh }))).toEqual(h.past.map(({ fall, highToLow, nearLow, vol, lowToNewHigh }) => ({ fall, highToLow, nearLow, vol, lowToNewHigh })));
  });

  test("the drawn line starts at the high and holds the low and the last day", () => {
    const line = h.now.line;
    expect(line[0]).toEqual([0, 0]);
    expect(line).toContainEqual([200, -0.6]);
    expect(line.at(-1)).toEqual([250, -0.55]);
  });

  test("no prices, no history", () => expect(cycleHistory([])).toBeNull());
});

describe("kept with the day's cycle read", () => {
  const rows = closes(CORNERS);
  const now = rows.at(-1)!.t + DAY;
  const cm = { data: rows.map((r) => ({ time: new Date(r.t).toISOString(), PriceUSD: String(r.v) })) };
  /** CoinMetrics answers (unless `down`); the other sources never do. */
  const net = (down = false) => (async (u: string | URL | Request) => (!down && String(u).includes("coinmetrics") ? Response.json(cm) : new Response("down", { status: 500 }))) as unknown as typeof fetch;

  test("it needs the price only, and a failed read keeps the last one", async () => {
    const c = await refreshCycle(null, { fetch: net(), env: {}, now });
    expect(c.error).toContain("HTTP 500");
    expect(c.history).toEqual(read(rows));
    const failed = await refreshCycle(c, { fetch: net(true), env: {}, now: now + DAY });
    expect(failed.history).toEqual(c.history!);
  });

  test("a cache from before it existed is read again the same day, once", async () => {
    const old: CycleCache = { at: now, overlay: null, error: null };
    expect(await refreshCycle(old, { fetch: net(), env: {}, now: now + 60_000 })).toBe(old);
    const next = await refreshCycle(old, { fetch: net(), env: {}, now: now + 3_600_000 });
    expect(next.history?.past.length).toBe(1);
    expect(next.tries).toBe(2);
  });

  test("GET /api/cycle needs a session and serves the newer of the two kept reads", async () => {
    const kv = new MemoryKv();
    const journal = new Journal(kv);
    const app = createApp({ env: { APP_PASSWORD: "pw" }, journal });
    const get = (headers: Record<string, string> = {}) => app(new Request("http://localhost/api/cycle", { headers }));
    expect((await get()).status).toBe(401);
    const login = await app(new Request("http://localhost/api/login", { method: "POST", headers: { "content-type": "application/json", origin: "http://localhost" }, body: JSON.stringify({ password: "pw" }) }));
    const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0]!;
    expect(await (await get({ cookie })).json()).toEqual({ history: null, board: null });
    const history = read(rows);
    await kv.set("scan:state", { cycle: { at: now, overlay: null, error: null, history } });
    expect(await (await get({ cookie })).json()).toEqual(JSON.parse(JSON.stringify({ history, board: null })));
  });
});
