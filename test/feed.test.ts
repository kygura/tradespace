import { describe, expect, test } from "bun:test";
import { execConfigFromEnv } from "../src/exec/config.ts";
import { resolveMode } from "../src/exec/execute.ts";
import { feedRow, feedTarget, fetchPageSettings, mergeSettings, publishReport, settingsToEnv } from "../src/feed.ts";
import type { Report } from "../src/types.ts";

const KEY = "sb_secret_TESTKEY_never_print_me";
const ENV = { SUPABASE_URL: "https://abcdefgh.supabase.co", SUPABASE_SERVICE_ROLE_KEY: KEY };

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

describe("feed target", () => {
  test("off without both settings, and only https *.supabase.co", () => {
    expect(feedTarget({})).toBeNull();
    expect(feedTarget({ SUPABASE_URL: ENV.SUPABASE_URL })).toBeNull();
    expect(feedTarget({ ...ENV, SUPABASE_URL: "http://abcdefgh.supabase.co" })).toBeNull();
    expect(feedTarget({ ...ENV, SUPABASE_URL: "https://evil.example.com" })).toBeNull();
    expect(feedTarget({ ...ENV, SUPABASE_URL: "https://abcdefgh.supabase.co.evil.com" })).toBeNull();
    expect(feedTarget({ ...ENV, SUPABASE_URL: "https://abcdefgh.supabase.co/rest/v1" })).toEqual({ url: "https://abcdefgh.supabase.co", key: KEY });
  });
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

  test("fetch: row, empty, error, feed off; the key never leaks", async () => {
    const seen: Array<{ url: string; init?: RequestInit }> = [];
    const ok = (async (u: any, init?: RequestInit) => {
      seen.push({ url: String(u), init });
      return new Response(JSON.stringify([{ settings: { riskPct: 0.4 }, updated_at: "2026-11-14T18:00:00Z" }]));
    }) as typeof fetch;
    const s = await fetchPageSettings(ENV, ok);
    expect(s.env).toEqual({ PROPR_RISK_PCT: "0.4" });
    expect(seen[0]!.url).toBe("https://abcdefgh.supabase.co/rest/v1/perp_radar_settings?id=eq.1&select=settings,updated_at");
    expect(seen[0]!.init!.redirect).toBe("error");
    const empty = await fetchPageSettings(ENV, (async () => new Response("[]")) as any);
    expect(empty.env).toEqual({});
    const boom = await fetchPageSettings(ENV, (async () => {
      throw new Error(`refused ${KEY}`);
    }) as any);
    expect(boom.env).toEqual({});
    expect(boom.note).not.toContain(KEY);
    expect((await fetchPageSettings({}, ok)).note).toContain("feed off");
  });
});

describe("publish", () => {
  test("row keeps only the coins in play", () => {
    const row = feedRow(report(), "repo variables");
    expect(Object.keys(row.report.features)).toEqual(["BTC"]);
    expect(row.generated_at).toBe("2026-11-14T17:13:00.000Z");
    expect(row.mode).toBeNull();
  });

  test("posts one row; failures say why without the key", async () => {
    let body: any;
    const ok = (async (_u: any, init?: RequestInit) => {
      body = JSON.parse(String(init!.body));
      return new Response(null, { status: 201 });
    }) as typeof fetch;
    expect(await publishReport(report(), ENV, "page settings", ok)).toBe("sent");
    expect(body.report.settings).toBe("page settings");
    const bad = (async () => new Response(`no table ${KEY}`, { status: 404 })) as any;
    const msg = await publishReport(report(), ENV, "x", bad);
    expect(msg).toContain("404");
    expect(msg).not.toContain(KEY);
    expect(await publishReport(report(), {}, "x", ok)).toContain("skipped");
  });
});
