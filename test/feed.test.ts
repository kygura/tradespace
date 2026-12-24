import { describe, expect, test } from "bun:test";
import { execConfigFromEnv } from "../src/exec/config.ts";
import { tradingState } from "../src/orders/state.ts";
import { FEED_RUNS_KEY, FEED_RUNS_KEPT, cleanDeskSettings, feedRow, executorSettings, mergeSettings, publishReport, settingsToEnv } from "../src/feed.ts";
import { readRuns } from "../src/journal/today.ts";
import type { Report } from "../src/types.ts";
import { MemoryKv } from "../src/journal/store.ts";


const report = (): Report => ({
  generatedAt: "2026-11-14T17:13:00.000Z",
  venues: { hyperliquid: "ok" },
  universe: ["BTC", "ETH", "DOGE"],
  ideas: [{ coin: "BTC", side: "long", setup: "fade_extension", thesis: "", entry: 1, stop: 0.9, target: 1.3, rr: 3, invalidation: "", signals: [], score: 1 }],
  watch: [],
  signals: {},
  features: {
    BTC: { mark: 1, atr1h: 0.01 } as any,
    DOGE: { mark: 0.2 } as any,
  },
});

/** What the engine does with an environment: the kill switch halts entries, TRADING_ENABLED not true sends nothing. */
const modeOf = (env: Record<string, string | undefined>) => ({ off: "dry_run", halt_entries: "killed", live: "live" })[tradingState(env)];

describe("page settings", () => {
  test("maps known fields, clamps, drops junk", () => {
    const e = settingsToEnv({ riskPct: 0.75, leverage: 25, rungs: 7.9, ladderLeverageMode: "per_rung", firstAtMarket: false, ttlHours: "6", junk: 1, riskPctX: 2, highLeverage: "abc" });
    expect(e).toEqual({ PROPR_RISK_PCT: "0.75", PROPR_LEVERAGE: "10", PROPR_LADDER_RUNGS: "7", PROPR_LADDER_TTL_HOURS: "6", PROPR_LADDER_LEVERAGE_MODE: "per_rung", PROPR_LADDER_FIRST_AT_MARKET: "false" });
    expect(settingsToEnv(null)).toEqual({});
    expect(settingsToEnv([1, 2])).toEqual({});
  });

  test("the page never turns live on, never unkills, can pause", () => {
    const repo = { TRADING_ENABLED: "true", PROPR_API_KEY: "k", PROPR_KILL: "true", PROPR_RISK_PCT: "0.5" };
    const sneaky = { TRADING_ENABLED: "false", PROPR_KILL: "false", PROPR_API_KEY: "x", PROPR_RISK_PCT: "0.8" };
    const m = mergeSettings(repo, sneaky);
    expect(m.TRADING_ENABLED).toBe("true");
    expect(m.PROPR_API_KEY).toBe("k");
    expect(m.PROPR_KILL).toBe("true");
    expect(m.PROPR_RISK_PCT).toBe("0.8");
    const paused = mergeSettings({ TRADING_ENABLED: "true", PROPR_API_KEY: "k" }, settingsToEnv({ paused: true }));
    expect(modeOf(paused)).toBe("killed");
    // A live flag never comes from the page.
    expect(modeOf(mergeSettings({}, { TRADING_ENABLED: "true", PROPR_API_KEY: "k" }))).toBe("dry_run");
  });

  test("the executor reads the page's values", () => {
    const cfg = execConfigFromEnv(mergeSettings({ PROPR_RISK_PCT: "0.5" }, settingsToEnv({ riskPct: 0.3, rungs: 8, leverage: 5 })));
    expect(cfg.risk.riskPct).toBe(0.3);
    expect(cfg.ladder.rungs).toBe(8);
    expect(cfg.risk.maxLeverage).toBe(5);
  });

  test("the page can loosen as well as tighten: up to 10x, 1% risk and 3 entries a day over the defaults", () => {
    const base = execConfigFromEnv({});
    expect([base.risk.maxLeverage, base.risk.riskPct, base.risk.maxEntriesPerDay]).toEqual([3, 0.5, 2]);
    const loose = execConfigFromEnv(mergeSettings({}, settingsToEnv({ leverage: 99, riskPct: 99, maxEntriesPerDay: 99 })));
    expect([loose.risk.maxLeverage, loose.risk.riskPct, loose.risk.maxEntriesPerDay]).toEqual([10, 1, 3]);
  });

  test("the executor gets no env when the saved settings cannot be read (the pause would be lost)", async () => {
    const repo = { TRADING_ENABLED: "true", PROPR_API_KEY: "k" };
    const kv = new MemoryKv();
    await kv.set("desk:settings", { settings: { paused: true, leverage: 2 }, updatedAt: "2026-11-14T18:00:00Z" });
    const ok = await executorSettings(repo, kv);
    expect(modeOf(ok.env!)).toBe("killed");
    expect(ok.env!.PROPR_LEVERAGE).toBe("2");
    const down = { kind: "redis" as const, get: async () => Promise.reject(new Error("timeout")) };
    const s = await executorSettings(repo, down);
    expect(s.env).toBeNull();
    expect(s.note).toContain("settings unreadable");
    // Nothing is saved anywhere: the repo's own variables are the settings.
    expect((await executorSettings({ PROPR_RISK_PCT: "0.5" }, new MemoryKv())).env).toEqual({ PROPR_RISK_PCT: "0.5", TRADING_ENABLED: undefined, PROPR_API_KEY: undefined, PROPR_ACCOUNT_ID: undefined, PROPR_API_URL: undefined });
  });

  describe("the desk's own store, whatever host or kind it is", () => {
    const repo = { TRADING_ENABLED: "true", PROPR_API_KEY: "k" };
    const withDoc = async (doc: unknown) => {
      const kv = new MemoryKv();
      await kv.set("desk:settings", doc);
      return kv;
    };
    test("a pause saved in a store the feed does not publish to (not *.upstash.io, or files) still pauses the executor", async () => {
      const kv = await withDoc({ settings: { paused: true, leverage: 2 }, updatedAt: "2026-11-15T18:00:00Z" });
      // KV on another host: the settings come from the desk's own store, whatever the env names.
      const env = { ...repo, KV_REST_API_URL: "https://redis.internal.example", KV_REST_API_TOKEN: "t" };
      for (const e of [env, repo]) {
        const s = await executorSettings(e, kv);
        expect(modeOf(s.env!)).toBe("killed");
        expect(s.env!.PROPR_LEVERAGE).toBe("2");
        expect(s.note).toBe("desk settings (saved 2026-11-15T18:00:00Z)");
      }
      const none = await executorSettings(repo, new MemoryKv());
      expect([modeOf(none.env!), none.note]).toEqual(["live", "repo variables (no settings saved on the desk)"]);
    });
    test("a store that throws, or a saved doc that is not the desk's object, is unreadable, never empty", async () => {
      const down = { kind: "redis" as const, get: async () => Promise.reject(new Error("Storage error: 503 secret-token")) };
      const s = await executorSettings({ ...repo, KV_REST_API_TOKEN: "secret-token" }, down);
      expect([s.env, s.note]).toEqual([null, "settings unreadable (Storage error: 503 ***)"]);
      for (const doc of ["paused", 7, true, [], [{ settings: { paused: true } }], { settings: "paused" }, { settings: [] }, { updatedAt: "x" }]) {
        const bad = await executorSettings(repo, await withDoc(doc));
        expect([JSON.stringify(doc), bad.env]).toEqual([JSON.stringify(doc), null]);
        expect(bad.note).toContain("settings unreadable");
      }
      expect((await executorSettings(repo, await withDoc({ settings: {}, updatedAt: "x" }))).env).not.toBeNull();
    });
  });
});

describe("publish", () => {
  test("row keeps only the coins in play", () => {
    const row = feedRow(report(), "repo variables");
    expect(Object.keys(row.report.features)).toEqual(["BTC"]);
    expect(row.generated_at).toBe("2026-11-14T17:13:00.000Z");
    expect(row.mode).toBeNull();
    expect(row.report.dayVol).toEqual({});
  });
  test("the daily volatility read goes out as one line a coin, no history", () => {
    const r = { coin: "SOL", tf: "1d", at: 0, close: 100, range: { abs: 5, pct: 5, rank: 40, days: 365, trend: "rising" }, realized: { d7: null, d14: null, d30: { pct: 60, rank: 51, days: 365 } }, dvol: null } as const;
    expect(feedRow({ ...report(), dayVol: { SOL: r } }, "x").report.dayVol).toEqual({ SOL: "SOL normal 1d range 5.0% (40th percentile of its 1y, rising); realized, annualized: 30d 60% (51st)" });
  });
});

describe("the desk's feed (feed:runs in its own store)", () => {
  test("publish puts the run at the head of feed:runs, where the Today tab reads it, newest first", async () => {
    const kv = new MemoryKv();
    expect(await publishReport(report(), kv, "desk")).toBe("memory sent");
    const later = { ...report(), generatedAt: "2026-11-14T20:13:00.000Z" };
    expect(await publishReport(later, kv, "desk")).toBe("memory sent");
    const { runs, source } = await readRuns(kv, 8);
    expect(source).toBe("memory");
    expect(runs.map((r) => r.generated_at)).toEqual(["2026-11-14T20:13:00.000Z", "2026-11-14T17:13:00.000Z"]);
    expect(runs[0]!.report.ideas[0]!.coin).toBe("BTC");
    expect(runs[0]!.report.settings).toBe("desk");
  });

  test("the list keeps a week of runs (eight a day)", async () => {
    expect(FEED_RUNS_KEPT).toBe(56);
    const kv = new MemoryKv();
    for (let i = 0; i < FEED_RUNS_KEPT + 3; i++) await publishReport({ ...report(), generatedAt: new Date(Date.UTC(2026, 10, 14, i)).toISOString() }, kv, "x");
    const all = (await kv.list(FEED_RUNS_KEY, 100)) as Array<{ generated_at: string }>;
    expect(all.length).toBe(FEED_RUNS_KEPT);
    expect(all[0]!.generated_at).toBe(new Date(Date.UTC(2026, 10, 14, FEED_RUNS_KEPT + 2)).toISOString());
  });

  test("no store: skipped; a store that throws: failed, never thrown", async () => {
    expect(await publishReport(report(), null, "x")).toContain("skipped");
    const down = { kind: "redis" as const, push: async () => Promise.reject(new Error("Storage error: 503")) };
    expect(await publishReport(report(), down, "x")).toBe("failed (Storage error: 503)");
  });

  test("the desk's settings are cleaned the same way the executor reads them", () => {
    expect(cleanDeskSettings({ riskPct: "0,4", leverage: 25, rungs: 7.9, maxEntriesPerDay: 9, firstAtMarket: false, paused: "yes", ladderLeverageMode: "per_rung", junk: 1 })).toEqual({
      riskPct: 0.4,
      leverage: 10,
      rungs: 7,
      maxEntriesPerDay: 3,
      firstAtMarket: false,
      ladderLeverageMode: "per_rung",
    });
    expect(cleanDeskSettings(null)).toEqual({});
    expect(cleanDeskSettings([1])).toEqual({});
  });
});
