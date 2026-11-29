import { describe, expect, test } from "bun:test";
import { execConfigFromEnv } from "../src/exec/config.ts";
import { resolveMode } from "../src/exec/execute.ts";
import { REDIS_KEYS, cleanDeskSettings, feedRow, executorSettings, fetchPageSettings, mergeSettings, publishReport, redisTarget, settingsToEnv } from "../src/feed.ts";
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

describe("page settings", () => {
  test("maps known fields, clamps, drops junk", () => {
    const e = settingsToEnv({ riskPct: 0.75, leverage: 25, rungs: 7.9, ladderLeverageMode: "per_rung", firstAtMarket: false, ttlHours: "6", junk: 1, riskPctX: 2, highLeverage: "abc" });
    expect(e).toEqual({ PROPR_RISK_PCT: "0.75", PROPR_LEVERAGE: "10", PROPR_LADDER_RUNGS: "7", PROPR_LADDER_TTL_HOURS: "6", PROPR_LADDER_LEVERAGE_MODE: "per_rung", PROPR_LADDER_FIRST_AT_MARKET: "false" });
    expect(settingsToEnv(null)).toEqual({});
    expect(settingsToEnv([1, 2])).toEqual({});
  });

  test("the page never turns live on, never unkills, can pause", () => {
    const repo = { PROPR_LIVE: "true", PROPR_API_KEY: "k", PROPR_ACCOUNT_ID: "a", PROPR_KILL: "true", PROPR_RISK_PCT: "0.5" };
    const sneaky = { PROPR_LIVE: "false", PROPR_KILL: "false", PROPR_API_KEY: "x", PROPR_RISK_PCT: "0.8" };
    const m = mergeSettings(repo, sneaky);
    expect(m.PROPR_LIVE).toBe("true");
    expect(m.PROPR_API_KEY).toBe("k");
    expect(m.PROPR_KILL).toBe("true");
    expect(m.PROPR_RISK_PCT).toBe("0.8");
    const paused = mergeSettings({ PROPR_LIVE: "true", PROPR_API_KEY: "k", PROPR_ACCOUNT_ID: "a" }, settingsToEnv({ paused: true }));
    expect(resolveMode(paused).mode).toBe("killed");
    // A live flag never comes from the page.
    expect(resolveMode(mergeSettings({}, { PROPR_LIVE: "true", PROPR_API_KEY: "k", PROPR_ACCOUNT_ID: "a" })).mode).toBe("dry_run");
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
    const repo = { PROPR_LIVE: "true", PROPR_API_KEY: "k", PROPR_ACCOUNT_ID: "a" };
    const kv = new MemoryKv();
    await kv.set("desk:settings", { settings: { paused: true, leverage: 2 }, updatedAt: "2026-11-14T18:00:00Z" });
    const ok = await executorSettings(repo, kv);
    expect(resolveMode(ok.env!).mode).toBe("killed");
    expect(ok.env!.PROPR_LEVERAGE).toBe("2");
    const down = { kind: "redis" as const, get: async () => Promise.reject(new Error("timeout")) };
    const s = await executorSettings(repo, down);
    expect(s.env).toBeNull();
    expect(s.note).toContain("settings unreadable");
    // Nothing is saved anywhere: the repo's own variables are the settings.
    expect((await executorSettings({ PROPR_RISK_PCT: "0.5" }, new MemoryKv())).env).toEqual({ PROPR_RISK_PCT: "0.5", PROPR_LIVE: undefined, PROPR_API_KEY: undefined, PROPR_ACCOUNT_ID: undefined, PROPR_API_URL: undefined });
  });

  describe("the desk's own store, whatever host or kind it is", () => {
    const repo = { PROPR_LIVE: "true", PROPR_API_KEY: "k", PROPR_ACCOUNT_ID: "a" };
    const withDoc = async (doc: unknown) => {
      const kv = new MemoryKv();
      await kv.set("desk:settings", doc);
      return kv;
    };
    test("a pause saved in a store the feed does not publish to (not *.upstash.io, or files) still pauses the executor", async () => {
      const kv = await withDoc({ settings: { paused: true, leverage: 2 }, updatedAt: "2026-11-15T18:00:00Z" });
      // KV on another host: the feed's Upstash target is off, the desk's store is not.
      const env = { ...repo, KV_REST_API_URL: "https://redis.internal.example", KV_REST_API_TOKEN: "t" };
      expect(redisTarget(env)).toBeNull();
      for (const e of [env, repo]) {
        const s = await executorSettings(e, kv);
        expect(resolveMode(s.env!).mode).toBe("killed");
        expect(s.env!.PROPR_LEVERAGE).toBe("2");
        expect(s.note).toBe("desk settings (saved 2026-11-15T18:00:00Z)");
      }
      const none = await executorSettings(repo, new MemoryKv());
      expect([resolveMode(none.env!).mode, none.note]).toEqual(["live", "repo variables (no settings saved on the desk)"]);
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
  });
});

describe("redis feed (the Trading Desk web app)", () => {
  const TOKEN = "upstash_TESTTOKEN_never_print_me";
  const RENV = { KV_REST_API_URL: "https://able-cat-123.upstash.io", KV_REST_API_TOKEN: TOKEN };

  test("only https *.upstash.io hosts", () => {
    expect(redisTarget({})).toBeNull();
    expect(redisTarget({ ...RENV, KV_REST_API_URL: "http://able-cat-123.upstash.io" })).toBeNull();
    expect(redisTarget({ ...RENV, KV_REST_API_URL: "https://able-cat-123.upstash.io.evil.com" })).toBeNull();
    expect(redisTarget({ ...RENV, KV_REST_API_URL: "https://evil.example" })).toBeNull();
    expect(redisTarget(RENV)).toEqual({ url: "https://able-cat-123.upstash.io", key: TOKEN });
    expect(redisTarget({ UPSTASH_REDIS_REST_URL: RENV.KV_REST_API_URL, UPSTASH_REDIS_REST_TOKEN: TOKEN })).not.toBeNull();
  });

  test("publish pushes the run and trims the list in one pipeline", async () => {
    const seen: Array<{ url: string; body: any }> = [];
    const f = (async (u: any, init?: RequestInit) => {
      seen.push({ url: String(u), body: JSON.parse(String(init!.body)) });
      return new Response(JSON.stringify([{ result: 1 }, { result: "OK" }]));
    }) as typeof fetch;
    expect(await publishReport(report(), RENV, "desk", f)).toBe("redis sent");
    expect(seen[0]!.url).toBe("https://able-cat-123.upstash.io/pipeline");
    const [push, trim] = seen[0]!.body;
    expect(push[0]).toBe("LPUSH");
    expect(push[1]).toBe(REDIS_KEYS.runs);
    expect(JSON.parse(push[2]).report.ideas[0].coin).toBe("BTC");
    expect(trim).toEqual(["LTRIM", REDIS_KEYS.runs, "0", "55"]);
    expect(await publishReport(report(), {}, "x", f)).toContain("skipped");
  });

  test("a failed publish never prints the token", async () => {
    const out = await publishReport(report(), RENV, "desk", (async () => {
      throw new Error(`refused ${TOKEN}`);
    }) as any);
    expect(out).toContain("failed");
    expect(out).not.toContain(TOKEN);
  });

  test("settings come from the desk's saved doc in Redis", async () => {
    const doc = { settings: { riskPct: 0.3, rungs: 6, paused: true }, updatedAt: "2026-11-15T18:00:00Z" };
    const f = (async (u: any, init?: RequestInit) => {
      expect(String(u)).toBe("https://able-cat-123.upstash.io");
      expect(JSON.parse(String(init!.body))).toEqual(["GET", REDIS_KEYS.settings]);
      return new Response(JSON.stringify({ result: JSON.stringify(doc) }));
    }) as typeof fetch;
    const s = await fetchPageSettings(RENV, f);
    expect(s.env).toEqual({ PROPR_RISK_PCT: "0.3", PROPR_LADDER_RUNGS: "6", PROPR_KILL: "true" });
    expect(s.updatedAt).toBe(doc.updatedAt);
    const none = await fetchPageSettings(RENV, (async () => new Response(JSON.stringify({ result: null }))) as any);
    expect(none.env).toEqual({});
    expect(none.readable).toBe(true);
    for (const body of ["", "{}", JSON.stringify({ error: "WRONGPASS" }), JSON.stringify({ result: "{not json" }), JSON.stringify({ result: "null" })]) {
      const bad = await fetchPageSettings(RENV, (async () => new Response(body)) as any);
      expect(bad.readable).toBe(false);
      expect(bad.note).not.toContain(TOKEN);
    }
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
