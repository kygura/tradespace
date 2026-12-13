// The attention fold (src/watch/queue.ts foldByCoin): one row per coin per UTC day with its kinds as parts, ranked by
// severity, then number of kinds, then newest; a cap with the weaker rest counted; items that each need an answer never
// folded or capped. Used by the wake text (src/watch/wake.ts), signals_list / GET /api/signals (byCoin), and the
// staleness line from the supervisor (src/server/supervisor.ts staleLine). Ported from hypertrade's queue merge.
import { describe, expect, test } from "bun:test";
import { createApp } from "../src/journal/app.ts";
import { Journal, MemoryKv } from "../src/journal/store.ts";
import { parseConfig } from "../src/watch/config.ts";
import { ATTENTION_CAP, deskItem, emptyQueue, foldByCoin, foldHeader, joinsCoinRow, QUEUE_KEY, toQueued, listSignals, type QueuedSignal } from "../src/watch/queue.ts";
import type { RadarEvent } from "../src/watch/types.ts";
import { wakeConfig, wakeText } from "../src/watch/wake.ts";
import { ageTf, staleLine, Supervisor } from "../src/server/supervisor.ts";

const M = 60_000;
const T0 = Date.UTC(2026, 11, 13, 12, 0, 0);
const sig = (min: number, coin: string, kind: RadarEvent["kind"], severity: RadarEvent["severity"] = "medium", over: Partial<QueuedSignal> = {}): QueuedSignal => ({
  ...toQueued({ event: { id: "e", t: new Date(T0 + min * M).toISOString(), coin, kind, severity, text: `${coin} ${kind}`, facts: {} }, asset: null, snapshot: null, narratives: [], generatedAt: "" }),
  ...over,
});

describe("foldByCoin", () => {
  test("one row per coin per UTC day, its kinds as parts, strongest part first", () => {
    const f = foldByCoin([sig(0, "BTC", "funding_extreme"), sig(5, "BTC", "range_break", "high"), sig(10, "BTC", "move_2sigma"), sig(3, "ETH", "oi_drop")]);
    expect(f.rows.map((r) => r.coin)).toEqual(["BTC", "ETH"]);
    const btc = f.rows[0]!;
    expect(btc.severity).toBe("high");
    expect(btc.kinds).toEqual(["range_break", "move_2sigma", "funding_extreme"]);
    expect(btc.parts).toHaveLength(3);
    expect(btc.firstAt).toBe(new Date(T0).toISOString());
    expect(btc.lastAt).toBe(new Date(T0 + 10 * M).toISOString());
    expect(f.own).toEqual([]);
    expect(f.overCap).toBe(0);
  });
  test("ranked by severity, then number of kinds, then newest, then coin", () => {
    const items = [
      sig(0, "AAA", "move_2sigma"), // medium, 1 kind, oldest
      sig(1, "BBB", "move_2sigma"), sig(2, "BBB", "oi_drop"), // medium, 2 kinds
      sig(3, "CCC", "move_2sigma", "high"), // high, 1 kind
      sig(4, "DDD", "move_2sigma"), // medium, 1 kind, newest
      sig(4, "EEE", "move_2sigma"), // same as DDD: coin decides
    ];
    expect(foldByCoin(items).rows.map((r) => r.coin)).toEqual(["CCC", "BBB", "DDD", "EEE", "AAA"]);
  });
  test("a coin's signals on another UTC day are another row", () => {
    const f = foldByCoin([sig(0, "BTC", "move_2sigma"), sig(13 * 60, "BTC", "oi_drop")]);
    expect(f.rows.map((r) => r.day)).toEqual(["2026-12-14", "2026-12-13"]);
  });
  test("the cap lists the strongest rows and counts the rest", () => {
    const coins = ["A", "B", "C", "D", "E"];
    const f = foldByCoin(coins.map((c, i) => sig(i, c, "move_2sigma", i === 0 ? "high" : "medium")), 2);
    expect(f.rows.map((r) => r.coin)).toEqual(["A", "E"]);
    expect(f.over.map((r) => r.coin)).toEqual(["D", "C", "B"]);
    expect(f.overCap).toBe(3);
    expect(foldHeader(f)).toBe("2 listed · 3 weaker over cap");
    expect(foldByCoin([]).cap).toBe(ATTENTION_CAP);
  });
  test("items that each need an answer are never folded or capped: orders, thesis breaks, sweeps, desk events, no coin", () => {
    const own = [
      deskItem({ kind: "order_proposed", severity: "medium", coin: "BTC", text: "order", at: new Date(T0).toISOString(), detail: null }),
      deskItem({ kind: "thesis_break", severity: "high", coin: "BTC", text: "break", at: new Date(T0 + M).toISOString(), detail: null }),
      deskItem({ kind: "desk_wake", severity: "high", coin: "BTC", text: "desk", at: new Date(T0 + 2 * M).toISOString(), detail: null }),
      deskItem({ kind: "wire_shock", severity: "high", coin: "", text: "wire", at: new Date(T0 + 3 * M).toISOString(), detail: null }),
      sig(4, "BTC", "sweep_abc", "high"),
      sig(5, "", "breadth", "low"),
    ];
    for (const x of own) expect(joinsCoinRow(x)).toBe(false);
    const f = foldByCoin([...own, ...["A", "B", "C"].map((c, i) => sig(i, c, "move_2sigma"))], 1);
    expect(f.own).toHaveLength(own.length);
    expect(f.rows).toHaveLength(1);
    expect(f.overCap).toBe(2);
    // Cap 0: every coin row counted, every stand-alone item still listed.
    expect(foldByCoin(own, 0).own).toHaveLength(own.length);
  });
  test("reviewed and record-only items are left out", () => {
    const f = foldByCoin([sig(0, "BTC", "move_2sigma", "medium", { reviewedAt: "x" }), sig(1, "ETH", "move_2sigma", "medium", { recordOnly: true, reviewedAt: "x" }), sig(2, "SOL", "oi_drop")]);
    expect(f.rows.map((r) => r.coin)).toEqual(["SOL"]);
  });
});

describe("the wake text folds by coin", () => {
  const call = (batch: QueuedSignal[]) => ({ batch, quiet: false, idle: false, reason: "drain" });
  test("a coin's kinds on one line with every id; the weaker rows counted; every id still in the JSON", () => {
    const btc = [sig(0, "BTC", "funding_extreme"), sig(5, "BTC", "range_break", "high", { repeats: 2 })];
    const rest = ["A", "B", "C"].map((c, i) => sig(i, c, "move_2sigma"));
    const order = deskItem({ kind: "order_failed", severity: "medium", coin: "ETH", text: "order failed", at: new Date(T0).toISOString(), detail: null });
    const text = wakeText(call([...btc, ...rest, order]), "now", 2);
    const lines = text.split("\n");
    expect(lines[0]).toBe("radar now: 6 unreviewed signal(s) (drain)");
    expect(lines[1]).toBe(`${btc[1]!.id} ${btc[0]!.id} · high BTC: range_break + funding_extreme (2 signals, +2 earlier) · BTC range_break`);
    expect(lines[2]).toContain("order_failed ETH");
    expect(lines[3]).toBe(`${rest[2]!.id} · medium move_2sigma C · C move_2sigma`);
    expect(lines[4]).toBe("2 weaker over cap (B, A): GET /api/v1/signals?unreviewed=1&byCoin=1");
    expect(JSON.parse(lines.at(-1)!).ids).toHaveLength(6);
  });
  test("stand-alone items are listed past the cap", () => {
    const desk = ["order_proposed", "thesis_break", "executor_halted"].map((k, i) => deskItem({ kind: k as "order_proposed", severity: "medium", coin: "", text: k, at: new Date(T0 + i * M).toISOString(), detail: null }));
    const text = wakeText(call(desk), "now", 0);
    for (const k of ["order_proposed", "thesis_break", "executor_halted"]) expect(text).toContain(k);
    expect(text).not.toContain("over cap");
  });
  test("the cap comes from RADAR_ATTENTION_CAP or the config's wake.attentionCap", () => {
    expect(wakeConfig({}).attentionCap).toBe(ATTENTION_CAP);
    expect(wakeConfig({ RADAR_ATTENTION_CAP: "3" }).attentionCap).toBe(3);
    const { config, dropped } = parseConfig(JSON.stringify({ wake: { attentionCap: 5 } }));
    expect(wakeConfig({ RADAR_ATTENTION_CAP: "3" }, config.wake).attentionCap).toBe(5);
    expect(dropped).toEqual([]);
    expect(parseConfig(JSON.stringify({ wake: { attentionCap: 0 } })).dropped).toContain("wake.attentionCap");
  });
});

describe("signals_list / GET /api/signals byCoin and the staleness line", () => {
  const seed = async (kv: MemoryKv, items: QueuedSignal[]) => kv.set(QUEUE_KEY, { ...emptyQueue(), items });
  test("byCoin adds the fold; items stay as they were; stale passes through only when given", async () => {
    const kv = new MemoryKv();
    await seed(kv, [sig(0, "BTC", "funding_extreme"), sig(1, "BTC", "oi_drop"), sig(2, "ETH", "move_2sigma")]);
    const plain = await listSignals(kv, { brief: true });
    expect(plain).not.toHaveProperty("folded");
    expect(plain).not.toHaveProperty("stale");
    const r = await listSignals(kv, { brief: true, byCoin: "1", cap: "1" }, { stale: null });
    expect(r.items).toHaveLength(3);
    expect(r.folded!.rows.map((x) => x.coin)).toEqual(["BTC"]);
    expect(r.folded!.over.map((x) => x.coin)).toEqual(["ETH"]);
    expect(r.folded!.header).toBe("1 listed · 1 weaker over cap");
    expect(r.stale).toBeNull();
  });
  test("the app's /api/signals carries the server's stale line, and none off the monolith", async () => {
    const kv = new MemoryKv();
    await seed(kv, [sig(0, "BTC", "move_2sigma")]);
    const env = { JOURNAL_PASSWORD: "pw" };
    const auth = { authorization: "Basic " + Buffer.from("desk:pw").toString("base64") };
    const on = createApp({ env, journal: new Journal(kv), server: { stale: () => "watch 14m old" } });
    const off = createApp({ env, journal: new Journal(kv) });
    const a = await (await on(new Request("http://x/api/signals?byCoin=1&brief=1", { headers: auth }))).json();
    expect(a.stale).toBe("watch 14m old");
    expect(a.folded.rows).toHaveLength(1);
    const b = await (await off(new Request("http://x/api/signals?byCoin=1&brief=1", { headers: auth }))).json();
    expect(b).not.toHaveProperty("stale");
  });
  test("staleLine names only the loops past their threshold, aged as timeframes", () => {
    expect(staleLine({ watch: { stale: true, ageSec: 14 * 60 }, scan: { stale: true, ageSec: 5 * 3600 }, desk: { stale: false, ageSec: 30 } })).toBe("watch 14m old · scan 5h old");
    expect(staleLine({ chain: { stale: true, ageSec: null } })).toBe("chain no beat yet");
    expect(staleLine({ watch: { stale: false, ageSec: 10 } })).toBeNull();
    expect(staleLine(null)).toBeNull();
    expect([ageTf(20), ageTf(89 * 60), ageTf(90 * 60), ageTf(3 * 86_400)]).toEqual(["1m", "89m", "2h", "3d"]);
  });
  test("from a supervisor's own health: a loop that stopped beating shows", () => {
    let now = T0;
    const sup = new Supervisor([{ name: "watch", staleMs: 5 * M, lease: false, run: () => new Promise(() => {}) }], { now: () => now, log: () => {} });
    expect(staleLine(sup.health().loops)).toBeNull();
    now += 6 * M;
    expect(staleLine(sup.health().loops)).toBe("watch no beat yet");
  });
});
