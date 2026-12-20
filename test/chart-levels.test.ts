import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assembleLevels, readLevels, type LevelsInput } from "../src/desk/chart-levels.ts";
import { INBOX_KEY, type ManualSetup } from "../src/desk/inbox.ts";
import { SETUPS_KEY, setupEntry, type SetupEntry } from "../src/desk/setups.ts";
import { MemoryKv } from "../src/journal/store.ts";
import { buildServer } from "../src/server/main.ts";
import { FORCED_KEY } from "../src/watch/forced-store.ts";
import { TOOLS } from "../src/agent/tools.ts";

const NOW = Date.parse("2026-12-13T12:00:00Z");
const H = 3_600_000;
const iso = (t: number) => new Date(t).toISOString();

const inboxItem = (id: string, state: ManualSetup["state"], over: Partial<ManualSetup> = {}) =>
  ({ id, createdAt: iso(NOW - 2 * H), updatedAt: iso(NOW - H), state, accounts: [], coin: "BTC", side: "short", orderType: "limit", entries: [101, 103], stop: 106, targets: [92, 88], expiresAt: null, rationale: "fade the sweep", fill: null, ...over }) as unknown as ManualSetup;

const base = { source: "routine" as const, coin: "BTC", side: "long" as const, orderType: "limit" as const, entry: 100, stop: 95, targets: [110], setup: null, trigger: "t", reason: "reclaim", invalidation: "i" };
const acct = (id: string, platform: string) => ({ id, label: id, platform }) as never;
const cl = (lo: number, hi: number, usd: number) => ({ priceLo: lo, priceHi: hi, distancePct: 1, notionalUsd: usd });

const stopsDoc = {
  coins: [{ coin: "BTC", at: iso(NOW - 10 * 60_000), coverage: 0.052, wallets: 80, long: cl(97, 97.25, 1_200_000), biggestLong: cl(97, 97.25, 1_200_000), short: cl(104, 104.25, 800_000), biggestShort: null }],
  liq: [{ coin: "BTC", at: iso(NOW - 10 * 60_000), coverage: 0.31, positions: 412, long: cl(94, 94.25, 4_000_000), biggestLong: cl(90, 90.25, 9_000_000), short: null, biggestShort: null }],
};

const forced = {
  at: iso(NOW - 5 * 60_000),
  coins: {
    ETH: {
      pressure: [
        { kind: "liq_cluster", side: "long", level: 3000, sizeUsd: 5_000_000, note: "nearest estimated long liquidations 2990-3010, ~$5M", src: [{ source: "estimated liquidation cluster", venue: "hyperliquid", at: iso(NOW - 5 * 60_000), raw: 5_000_000 }] },
        { kind: "stop_pool", side: "long", level: 2950, note: "longs' stops at pdl", src: [] },
      ],
      at: iso(NOW - 5 * 60_000),
    },
  },
} as unknown as LevelsInput["forced"];

const input = (over: Partial<LevelsInput> = {}): LevelsInput => ({ coin: "btc", now: NOW, inbox: [], log: [], stops: null, forced: null, ...over });

describe("assembleLevels", () => {
  test("an inbox setup draws each entry rung, the stop and each take-profit, tagged inbox with a source", () => {
    const v = assembleLevels(input({ inbox: [inboxItem("A1", "armed"), inboxItem("GONE", "cancelled"), inboxItem("E1", "armed", { coin: "ETH" })] }));
    expect(v.coin).toBe("BTC");
    expect(v.setups.map((s) => s.id)).toEqual(["inbox:A1"]);
    const mine = v.levels.filter((l) => l.setupId === "inbox:A1");
    expect(mine.map((l) => [l.kind, l.price, l.label])).toEqual([
      ["entry", 101, "entry 1"],
      ["entry", 103, "entry 2"],
      ["stop", 106, "stop"],
      ["tp", 92, "take-profit 1"],
      ["tp", 88, "take-profit 2"],
    ]);
    expect(mine.every((l) => l.tag === "inbox" && l.side === "short" && l.src.venue === "tradespace" && l.src.raw === l.price)).toBe(true);
  });

  test("an open inbox trade draws its fill as the entry", () => {
    const v = assembleLevels(input({ inbox: [inboxItem("O1", "open", { fill: { at: iso(NOW - H), price: 102.5, qty: 1, accountId: null, note: "" } })] }));
    expect(v.levels.filter((l) => l.kind === "entry").map((l) => [l.price, l.label])).toEqual([[102.5, "filled entry"]]);
  });

  test("the setups log: one setup for the same levels on two accounts, lapsed and refused ones left out, inbox echoes left to the inbox", () => {
    const at = iso(NOW - H);
    const log: SetupEntry[] = [
      setupEntry({ ...base, at }, { account: acct("breakout-10k", "breakout"), status: "dry" }),
      setupEntry({ ...base, at }, { account: acct("propr-eval", "propr"), status: "dry" }),
      setupEntry({ ...base, at, entry: 99 }, { account: acct("propr-eval", "propr"), status: "refused", refusal: "guard" }),
      setupEntry({ ...base, at: iso(NOW - 30 * H), entry: 98 }, { account: acct("propr-eval", "propr"), status: "dry" }),
      { ...setupEntry({ ...base, at, entry: 97 }, { account: acct("propr-eval", "propr"), status: "ready" }), expiresAt: iso(NOW - 60_000) },
      setupEntry({ ...base, at, setup: "inbox_A1", source: "manual", entry: 101, side: "short", stop: 106, targets: [92, 88] }, { account: acct("propr-eval", "propr"), status: "dry" }),
    ];
    const v = assembleLevels(input({ inbox: [inboxItem("A1", "armed")], log }));
    const fromLog = v.setups.filter((s) => s.origin === "log");
    expect(fromLog).toHaveLength(1);
    expect(fromLog[0]!.accounts).toEqual(["breakout-10k", "propr-eval"]);
    expect(v.levels.filter((l) => l.tag === "setups log").map((l) => [l.kind, l.price])).toEqual([["entry", 100], ["stop", 95], ["tp", 110]]);
    // A longer window keeps the 30-hour-old entry.
    expect(assembleLevels(input({ log, logWindow: "2d" })).setups.filter((s) => s.origin === "log")).toHaveLength(3);
  });

  test("measured liquidations from stops:latest win over the estimate; nearest and biggest of one cluster are one line", () => {
    const v = assembleLevels(input({ stops: stopsDoc, forced }));
    expect(v.liq).toEqual({ use: "measured", at: stopsDoc.liq[0]!.at, coverage: 0.31 });
    const liq = v.levels.filter((l) => l.kind === "liq");
    expect(liq.map((l) => [l.label, l.price, l.sizeUsd, l.tag])).toEqual([
      ["nearest long liquidations", 94.125, 4_000_000, "measured"],
      ["biggest long liquidations", 90.125, 9_000_000, "measured"],
    ]);
    expect(liq[0]!.src.source).toContain("coverage 31%");
    const stops = v.levels.filter((l) => l.kind === "stops");
    expect(stops.map((l) => [l.label, l.side, l.band])).toEqual([
      ["nearest and biggest long stops", "long", [97, 97.25]],
      ["nearest short stops", "short", [104, 104.25]],
    ]);
    expect(v.stops).toEqual({ at: stopsDoc.coins[0]!.at, coverage: 0.052, wallets: 80 });
  });

  test("without a measured map the watch's liquidation clusters are drawn, tagged estimated; stop pools are not liquidations", () => {
    const v = assembleLevels(input({ coin: "ETH", stops: stopsDoc, forced }));
    expect(v.liq).toMatchObject({ use: "estimated", coverage: null });
    expect(v.levels.map((l) => [l.kind, l.price, l.tag, l.label])).toEqual([["liq", 3000, "estimated", "nearest long liquidations"]]);
    expect(v.notes.join(" ")).toContain("estimate");
    expect(v.stops).toBeNull();
    const none = assembleLevels(input({ coin: "SOL" }));
    expect(none.liq).toBeNull();
    expect(none.levels).toEqual([]);
  });
});

describe("readLevels and GET /api/levels", () => {
  test("reads the inbox, the log, stops:latest and watch:forced, and refuses a bad coin or window", async () => {
    const kv = new MemoryKv(() => NOW);
    await kv.set(INBOX_KEY, { items: [inboxItem("A1", "armed")], modes: {}, updatedAt: null });
    await kv.push(SETUPS_KEY, setupEntry({ ...base, at: iso(NOW - H) }, { account: acct("propr-eval", "propr"), status: "dry" }), 500);
    await kv.set("stops:latest", stopsDoc);
    await kv.set(FORCED_KEY, forced);
    const v = await readLevels(kv, { coin: "BTC" }, NOW);
    expect(v.setups.map((s) => s.id)).toEqual(["inbox:A1", expect.stringMatching(/^log:/)]);
    expect(new Set(v.levels.map((l) => l.kind))).toEqual(new Set(["entry", "stop", "tp", "liq", "stops"]));
    await expect(readLevels(kv, { coin: "" }, NOW)).rejects.toThrow("coin");
    await expect(readLevels(kv, { coin: "BTC", window: "soon" }, NOW)).rejects.toThrow("window");
  });

  test("reads only the newest 50 log entries when they reach back past two days", async () => {
    const kv = new MemoryKv(() => NOW);
    await kv.set(SETUPS_KEY, Array.from({ length: 200 }, (_, i) => setupEntry({ ...base, at: iso(NOW - i * 2 * H) }, { account: acct("propr-eval", "propr"), status: "dry" })));
    const sizes: number[] = [];
    const list = kv.list.bind(kv);
    kv.list = async (k: string, n: number) => (sizes.push(n), list(k, n));
    await readLevels(kv, { coin: "BTC" }, NOW);
    expect(sizes).toEqual([50]);
  });

  test("the route answers with the view and 400 without a coin; levels_read is the same read", async () => {
    const dir = mkdtempSync(join(tmpdir(), "levels-srv-"));
    const s = buildServer({ SERVER_LOOPS: "", SERVER_LEASES: "off", JOURNAL_DATA: join(dir, "journal.json") }, { log: () => {}, mirror: false });
    await s.kv.set("stops:latest", stopsDoc);
    const r = await s.fetch(new Request("http://x/api/levels?coin=btc"));
    expect(r.status).toBe(200);
    const v = await r.json();
    expect(v.coin).toBe("BTC");
    expect(v.levels.some((l: { kind: string }) => l.kind === "liq")).toBe(true);
    expect((await s.fetch(new Request("http://x/api/levels"))).status).toBe(400);
    const tool = TOOLS.find((t) => t.name === "levels_read")!;
    expect(tool.readOnly).toBe(true);
    const out = (await tool.run({ coin: "BTC" }, { kv: s.kv } as never)) as { levels: unknown[] };
    expect(out.levels.length).toBe(v.levels.length);
    await s.stop();
  });
});
