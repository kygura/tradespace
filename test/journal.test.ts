import { describe, expect, test } from "bun:test";
import { ACCOUNT_DEFAULT } from "../src/journal/firms.ts";
import { computeRows, computeStats, gateCheck, type Draft, type Trade } from "../src/journal/engine.ts";
import { GATE_DOC_DEFAULT, LIMITS_DEFAULT, limitsNow, saveLimits } from "../src/journal/limits.ts";
import { fillsSince, mergePositions } from "../src/journal/propr-sync.ts";
import { parseLine, parseNum } from "../src/journal/util.ts";
import { cleanFields, readScreenshot } from "../src/journal/vision.ts";
import { createApp, proprSyncMs, type AppDeps } from "../src/journal/app.ts";
import { ResearchStore } from "../src/research/store.ts";
import { JOURNAL_VER_KEY, Journal, MemoryKv, RedisKv, journalVersion, kvFromEnv } from "../src/journal/store.ts";

/** No network: the desk's account list is not what these tests read. */
const noAccounts = () => ({ accounts: [], error: null });

const NOW = Date.UTC(2026, 10, 16, 12, 0);
const iso = (ms: number) => new Date(ms).toISOString();
const G = LIMITS_DEFAULT;

function trade(over: Partial<Trade>): Trade {
  return {
    id: Math.random().toString(36).slice(2),
    account: "propr",
    pair: "ETH",
    side: "long",
    order: null,
    entry: 1850,
    stop: 1810,
    target: 1940,
    risk_pct: 0.5,
    leverage: null,
    status: "open",
    exit: null,
    result_pct: null,
    opened: iso(NOW - 3_600_000),
    closed: null,
    source: "manual",
    propr_key: null,
    line: "",
    note: "",
    gate: null,
    ...over,
  };
}

function check(trades: Trade[], d: Partial<Draft>, now = NOW) {
  const j = { accounts: structuredClone(ACCOUNT_DEFAULT), trades, payouts: [] };
  const rows = computeRows(j, G);
  const stats = computeStats(j, rows, G, now);
  const draft: Draft = { account: "propr", pair: "ETH", side: "long", entry: 1850, stop: 1810, target: 1940, risk_pct: null, leverage: null, ...d };
  return gateCheck(draft, { rows, stats, G, now, regime: null, propr: null });
}

describe("gate", () => {
  test("a clean ETH long is GO on both accounts, sized at the cap", () => {
    const g = check([], {});
    expect(g.per.propr.go).toBe(true);
    expect(g.per.breakout.go).toBe(true);
    expect(g.per.propr.risk).toBe(0.75);
    expect(g.per.breakout.riskUsd).toBe(50); // Breakout $10K Pro at 0.5%
    expect(Math.round(g.per.propr.notional!)).toBe(3469);
    expect(g.per.propr.setLev).toBe(1);
  });
  test("no stop or a thin R:R blocks", () => {
    expect(check([], { stop: null }).per.propr.blocks[0]).toContain("No stop");
    expect(check([], { target: 1870 }).per.propr.go).toBe(false);
  });
  test("R:R under full size shrinks the cap instead of blocking", () => {
    const g = check([], { target: 1928.4 }); // R:R 1.96 → (1.96 − 1.2) / 0.8 = 95% of the cap
    expect(g.per.propr.go).toBe(true);
    expect(g.rrScale).toBeCloseTo(0.95, 2);
    expect(g.per.propr.risk).toBeCloseTo(0.713, 3);
    expect(check([], { target: 1910 }).per.propr.risk).toBeCloseTo(0.28, 2); // R:R 1.5 → 37.5%
    expect(check([], { target: 1910, risk_pct: 0.5 }).per.propr.blocks.join(" ")).toContain("at R:R 1.5");
    expect(check([], { target: 1890 }).per.propr.blocks.join(" ")).toContain("under your 1.2 floor"); // R:R 1.0
  });
  test("risk over the cap blocks", () => {
    expect(check([], { risk_pct: 1 }).per.propr.blocks.join(" ")).toContain("over your 0.75% cap");
  });
  test("a tight stop that needs more than Breakout's 5x on ETH blocks there", () => {
    const g = check([], { stop: 1849, target: 1853 });
    expect(g.per.breakout.blocks.join(" ")).toContain("over Breakout's 5x");
  });
  test("two losses stop the day, and a fresh loss starts the cooldown", () => {
    const loss = (min: number) => trade({ status: "closed", exit: 1810, closed: iso(NOW - min * 60_000), opened: iso(NOW - (min + 30) * 60_000) });
    const g = check([loss(120), loss(10)], {});
    const r = g.per.propr.blocks.join(" ");
    expect(r).toContain("Cooling off");
    expect(r).toContain("Day stopped");
  });
  test("one alt at a time, and no offsetting position across firms", () => {
    const alt = check([trade({ pair: "HYPE", entry: 40, stop: 38, target: 45, risk_pct: 0.2 })], { pair: "ZEC", entry: 500, stop: 480, target: 560 });
    expect(alt.per.breakout.blocks.join(" ")).toContain("One alt at a time");
    const g = check([trade({ account: "breakout", side: "short", entry: 1860, stop: 1890, target: 1790, risk_pct: 0.25 })], {});
    expect(g.per.propr.blocks.join(" ")).toContain("offsets your open ETH short");
  });
  test("Propr leverage under what the size needs blocks", () => {
    const g = check([], { stop: 1840, target: 1880, leverage: 1 });
    expect(g.per.propr.blocks.join(" ")).toContain("needs");
  });
  test("the regime lowers the cap and caps Propr leverage", () => {
    const j = { accounts: structuredClone(ACCOUNT_DEFAULT), trades: [], payouts: [] };
    const rows = computeRows(j, G);
    const stats = computeStats(j, rows, G, NOW);
    const g = gateCheck({ account: "propr", pair: "ETH", side: "long", entry: 1850, stop: 1848, target: 1870, risk_pct: null, leverage: null }, { rows, stats, G, now: NOW, regime: { riskScale: 0.5, maxLeverage: 2, note: "" }, propr: null });
    expect(g.per.propr.cap).toBe(0.375);
    expect(g.per.propr.blocks.join(" ")).toContain("regime's 2x");
  });
});

describe("limits", () => {
  test("tightening applies now, loosening waits 24h", () => {
    const tight = saveLimits(GATE_DOC_DEFAULT, { ...LIMITS_DEFAULT, riskPropr: 0.5 }, NOW);
    expect(tight.applied).toBe("now");
    expect(limitsNow(tight.doc, NOW).riskPropr).toBe(0.5);
    const loose = saveLimits(GATE_DOC_DEFAULT, { ...LIMITS_DEFAULT, riskPropr: 1.5, minRR: 2.5 }, NOW);
    expect(loose.applied).toBe("in 24h");
    expect(limitsNow(loose.doc, NOW).riskPropr).toBe(0.75);
    expect(limitsNow(loose.doc, NOW).minRR).toBe(2.5);
    expect(limitsNow(loose.doc, NOW + 25 * 3_600_000).riskPropr).toBe(1.5);
  });
});

describe("parsing", () => {
  test("Spanish numbers and one-line trades", () => {
    expect(parseNum("91.200")).toBe(91200);
    expect(parseNum("1,5")).toBe(1.5);
    // A leading zero is never a thousands group: sub-dollar prices with three decimals stay decimals.
    expect(parseNum("0.105")).toBe(0.105);
    expect(parseNum("0,105")).toBe(0.105);
    expect(parseNum("0.045")).toBe(0.045);
    expect(parseNum("1.234.567")).toBe(1234567);
    expect(parseNum("1,234")).toBe(1234);
    expect(parseNum("1.850")).toBe(1850);
    expect(parseLine("breakout btc long 91.200 sl 90.400 tp 93.000")).toMatchObject({ account: "breakout", pair: "BTC", side: "long", entry: 91200, stop: 90400, tp: 93000 });
    expect(parseLine("propr eth short 1850 1890 1770 5x 0,5%")).toMatchObject({ account: "propr", pair: "ETH", side: "short", entry: 1850, stop: 1890, tp: 1770, lev: 5, riskPct: 0.5 });
  });
});

describe("propr sync", () => {
  const pos = { key: "p1", coin: "ETH", side: "long" as const, qty: 2, entry: 1850, mark: 1860, stop: 1810, target: 1940, opened: iso(NOW - 60_000) };
  const stamp = () => ({ verdict: "go" as const, reasons: [], override: false, by: "propr-sync" as const, checked_at: iso(NOW), regime: null });
  test("adds a position it hasn't seen, with risk from its stop", () => {
    const trades: Trade[] = [];
    const r = mergePositions(trades, [pos], [], 10_000, NOW, stamp);
    expect(r.added).toEqual(["ETH"]);
    expect(trades[0]!.risk_pct).toBe(0.8);
    expect(trades[0]!.source).toBe("propr");
  });
  test("links a row he logged himself instead of adding a second", () => {
    const trades = [trade({ status: "planned" })];
    const r = mergePositions(trades, [pos], [], 10_000, NOW, stamp);
    expect(r.added).toEqual([]);
    expect(trades).toHaveLength(1);
    expect(trades[0]!.status).toBe("open");
    expect(trades[0]!.propr_key).toBe("p1");
  });
  test("closes a row whose position is gone, from the closing fills", () => {
    const trades = [trade({ propr_key: "p1", source: "propr" })];
    const fills = [{ base: "ETH", price: "1940", quantity: "2", realizedPnl: "180", fee: "3", executedAt: iso(NOW - 1000) }];
    const r = mergePositions(trades, [], fills, 10_000, NOW, stamp);
    expect(r.closed).toEqual(["ETH"]);
    expect(trades[0]!.exit).toBe(1940);
    expect(trades[0]!.result_pct).toBe(1.77);
  });

  const H = 3_600_000;
  const at = (h: number) => iso(NOW - h * H);
  /** A fill of position `id` as Propr gives it. */
  const fill = (id: string | null, h: number, side: "buy" | "sell", positionSide: "long" | "short", quantity: number, price: number, realizedPnl = 0, fee = 1) => ({ ...(id ? { positionId: id } : {}), base: "ETH", side, positionSide, quantity: String(quantity), price: String(price), realizedPnl: String(realizedPnl), fee: String(fee), executedAt: at(h) });
  const sync = (trades: Trade[], live: Parameters<typeof mergePositions>[1], oldestFirst: Array<Record<string, unknown>>) => mergePositions(trades, live, [...oldestFirst].reverse(), 10_000, NOW, stamp);
  const held = () => trade({ propr_key: "p1", source: "propr", opened: at(5) });

  test("the entry's fee is in the result", () => {
    const trades = [held()];
    sync(trades, [], [fill("p1", 5, "buy", "long", 1, 1850), fill("p1", 1, "sell", "long", 1, 1860, 10)]);
    expect(trades[0]!.result_pct).toBe(0.08);
  });
  test("an exit at the entry price still has its exit and its fees", () => {
    const trades = [held()];
    sync(trades, [], [fill("p1", 5, "buy", "long", 1, 1850), fill("p1", 1, "sell", "long", 1, 1850)]);
    expect(trades[0]).toMatchObject({ exit: 1850, result_pct: -0.02 });
  });
  test("partial closes: nothing while it is open, then every fee once, and a second sync changes nothing", () => {
    const trades = [held()];
    const fills = [fill("p1", 5, "buy", "long", 2, 1850, 0, 4), fill("p1", 3, "sell", "long", 1, 1860, 10)];
    sync(trades, [{ ...pos, qty: 1, opened: at(5) }], fills);
    expect(trades[0]).toMatchObject({ status: "open", result_pct: null });
    fills.push(fill("p1", 1, "sell", "long", 1, 1870, 20));
    sync(trades, [], fills);
    expect(trades[0]).toMatchObject({ status: "closed", exit: 1865, result_pct: 0.24 });
    const before = structuredClone(trades);
    expect(sync(trades, [], fills)).toEqual({ added: [], updated: [], closed: [] });
    expect(trades).toEqual(before);
  });
  test("two round trips between syncs are two rows, with or without position ids", () => {
    for (const [a, b] of [["p1", "p2"], ["p1", "p1"], [null, null]] as const) {
      const trades = [held()];
      const fills = [fill(a, 5, "buy", "long", 1, 1850), fill(a, 4, "sell", "long", 1, 1860, 10), fill(b, 3, "buy", "long", 1, 1900), fill(b, 2, "sell", "long", 1, 1880, -20)];
      sync(trades, [], fills);
      expect(trades.map((t) => [t.entry, t.exit, t.result_pct, t.closed])).toEqual([[1850, 1860, 0.08, at(4)], [1900, 1880, -0.22, at(2)]]);
      expect(trades[1]).toMatchObject({ opened: at(3), stop: null, gate: null, source: "propr" });
      expect(sync(trades, [], fills).added).toEqual([]);
      expect(trades).toHaveLength(2);
    }
  });
  test("a second position still open keeps its own fills out of the first one's row", () => {
    const trades = [held()];
    const fills = [fill("p1", 5, "buy", "long", 1, 1850), fill("p1", 4, "sell", "long", 1, 1860, 10), fill("p2", 3, "buy", "long", 2, 1900), fill("p2", 2, "sell", "long", 1, 1880, -20)];
    sync(trades, [{ ...pos, key: "p2", qty: 1, entry: 1900, opened: at(3) }], fills);
    expect(trades.map((t) => [t.status, t.exit, t.result_pct])).toEqual([["closed", 1860, 0.08], ["open", null, null]]);
  });
  test("a flip splits its fee between the side it closes and the side it opens", () => {
    // Long 1, then sell 3: one closes the long, two open a short.
    const flip = [fill("p1", 5, "buy", "long", 1, 1850), fill("p1", 4, "sell", "long", 3, 1860, 10, 3)];
    const out = fill("p2", 2, "buy", "short", 2, 1850, 20);
    const both = [held()];
    sync(both, [], [...flip, out]);
    expect(both.map((t) => [t.side, t.entry, t.exit, t.result_pct])).toEqual([["long", 1850, 1860, 0.08], ["short", 1860, 1850, 0.17]]);
    // The same when a sync ran in between and the long's entry is no longer read.
    const apart = [held()];
    sync(apart, [{ ...pos, key: "p2", side: "short", entry: 1860, stop: 1900, target: 1800, opened: at(4) }], flip);
    sync(apart, [], [flip[1]!, out]);
    expect(apart.map((t) => [t.side, t.result_pct])).toEqual([["long", 0.08], ["short", 0.17]]);
  });
  test("a row typed after the fill keeps its time and still counts the entry's fee", () => {
    const trades = [trade({ status: "open", opened: at(2) })];
    sync(trades, [{ ...pos, qty: 1, opened: at(3) }], []);
    expect(fillsSince(trades, NOW)).toBeLessThanOrEqual(NOW - 3 * H);
    sync(trades, [], [fill("p1", 3, "buy", "long", 1, 1850), fill("p1", 1, "sell", "long", 1, 1860, 10)]);
    expect(trades[0]).toMatchObject({ opened: at(2), result_pct: 0.08 });
  });
  test("rows already closed stay as they were saved", () => {
    const old = trade({ status: "closed", propr_key: "p1", exit: 1860, result_pct: 0.09, opened: at(5), closed: at(4) });
    const trades = [structuredClone(old)];
    sync(trades, [], [fill("p1", 5, "buy", "long", 1, 1850), fill("p1", 4, "sell", "long", 1, 1860, 10)]);
    expect(trades).toEqual([old]);
  });
});

describe("screenshot", () => {
  test("cleans the model's fields", () => {
    expect(cleanFields({ firm: "breakout", pair: "btc-usdt", side: "long", entry: 91200, stop: "x", target: null, notes: 3 })).toMatchObject({ firm: "breakout", pair: "BTC", side: "long", entry: 91200, stop: null, target: null, notes: "" });
  });
  const message = (content: unknown[], stop_reason = "end_turn", extra: Record<string, unknown> = {}) =>
    new Response(JSON.stringify({ id: "msg_1", type: "message", role: "assistant", model: "claude-sonnet-5-5", content, stop_reason, stop_sequence: null, stop_details: null, usage: { input_tokens: 10, output_tokens: 5 }, ...extra }), { headers: { "content-type": "application/json" } });
  test("one SDK call with a JSON schema output (no forced tool choice) returns its fields", async () => {
    let sent: any = null;
    let url = "";
    let headers: Headers | null = null;
    const f = (async (u: string | URL | Request, init?: RequestInit) => {
      url = String(u);
      headers = new Headers(init?.headers);
      sent = JSON.parse(String(init?.body));
      return message([{ type: "text", text: JSON.stringify({ firm: "breakout", pair: "ETH", side: "short", entry: 1850, stop: 1890, target: 1770, size_units: null, size_usd: null, leverage: null, status: "open", exit: null, pnl_usd: null, notes: "" }) }]);
    }) as unknown as typeof fetch;
    const out = await readScreenshot(new Uint8Array([1, 2, 3]), "image/png", { ANTHROPIC_API_KEY: "k" }, new MemoryKv(), f);
    expect(url).toContain("/v1/messages");
    expect(headers!.get("x-api-key") ?? headers!.get("authorization")).toMatch(/^(Bearer )?k$/);
    expect(headers!.get("anthropic-beta")).toContain("server-side-fallback-2026-07-01");
    expect(sent.model).toBe("claude-sonnet-5-5");
    expect(sent.tool_choice).toBeUndefined();
    expect(sent.tools).toBeUndefined();
    expect(sent.thinking).toBeUndefined();
    expect(sent.fallbacks).toBe("default");
    expect(sent.output_config.format.type).toBe("json_schema");
    expect(sent.output_config.format.schema.additionalProperties).toBe(false);
    expect(sent.messages[0].content[0]).toMatchObject({ type: "image", source: { type: "base64", media_type: "image/png" } });
    expect(out).toMatchObject({ pair: "ETH", side: "short", stop: 1890 });
    await expect(readScreenshot(new Uint8Array([1]), "image/png", {}, new MemoryKv(), f)).rejects.toThrow("ANTHROPIC_API_KEY");
  });
  test("over the daily cap the screenshot is refused before any HTTP call", async () => {
    let calls = 0;
    const f = (async () => (calls++, message([{ type: "text", text: "{}" }]))) as unknown as typeof fetch;
    const env = { ANTHROPIC_API_KEY: "k", LLM_DAILY_CALLS: "0" };
    await expect(readScreenshot(new Uint8Array([1]), "image/png", env, new MemoryKv(), f)).rejects.toThrow("daily LLM cap reached");
    expect(calls).toBe(0);
  });
  test("unparseable output is retried once, then fails", async () => {
    let calls = 0;
    const f = (async () => (calls++, message([{ type: "text", text: "not json" }]))) as unknown as typeof fetch;
    await expect(readScreenshot(new Uint8Array([1]), "image/png", { ANTHROPIC_API_KEY: "k" }, new MemoryKv(), f)).rejects.toThrow("Claude returned no fields");
    expect(calls).toBe(2);
  });
  test("a refusal and an API error come back as plain errors", async () => {
    const refuse = (async () => message([], "refusal", { stop_details: { type: "refusal", category: "cyber", explanation: null } })) as unknown as typeof fetch;
    await expect(readScreenshot(new Uint8Array([1]), "image/png", { ANTHROPIC_API_KEY: "k" }, new MemoryKv(), refuse)).rejects.toThrow("cyber");
    const fail = (async () => new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "bad image" } }), { status: 400, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
    await expect(readScreenshot(new Uint8Array([1]), "image/png", { ANTHROPIC_API_KEY: "k" }, new MemoryKv(), fail)).rejects.toThrow(/Claude API: 400/);
  });
});

describe("app (Vercel shape)", () => {
  const regime = async (_env: Record<string, string | undefined>, now: number) => ({ at: now, m: null, error: "offline in tests" });
  const make = (env: Record<string, string | undefined> = {}, extra: Partial<AppDeps> = {}) => {
    const journal = new Journal(new MemoryKv());
    return { journal, app: createApp({ env, journal, deskAccounts: noAccounts, readRegimeFn: regime, waitMs: 2000, ...extra }) };
  };
  const req = (path: string, init?: RequestInit) => new Request("https://j.example" + path, init);

  test("paths rewritten to /api/server reach the right route; nothing outside /api/ is served", async () => {
    const { app } = make();
    const s = await app(req("/api/server?__path=/api/state"));
    expect(s.status).toBe(200);
    expect((await s.json()).storage).toBe("memory");
    expect((await app(req("/api/server?__path=/"))).status).toBe(404);
  });
  test("the password guards everything, with a plain 401 and no Basic prompt", async () => {
    const { app } = make({ APP_PASSWORD: "pw" });
    const no = await app(req("/api/state"));
    expect(no.status).toBe(401);
    expect(no.headers.get("www-authenticate")).toBeNull();
    const ok = await app(req("/api/state", { headers: { authorization: "Basic " + btoa("x:pw") } }));
    expect(ok.status).toBe(200);
  });
  test("sign-in sets a session cookie the API accepts", async () => {
    const { app } = make({ APP_PASSWORD: "pw" });
    expect(await (await app(req("/api/session"))).json()).toEqual({ authed: false, passwordRequired: true });
    const login = (pw: string, origin = "https://j.example") =>
      app(req("/api/server?__path=/api/login", { method: "POST", headers: { "content-type": "application/json", origin }, body: JSON.stringify({ password: pw }) }));
    expect((await login("nope")).status).toBe(401);
    expect((await login("pw", "https://evil.example")).status).toBe(403);
    const ok = await login("pw");
    expect(ok.status).toBe(204);
    const cookie = ok.headers.get("set-cookie")!;
    for (const flag of ["HttpOnly", "Secure", "SameSite=Lax"]) expect(cookie).toContain(flag);
    const session = cookie.split(";")[0]!;
    const withCookie = (path: string) => app(req(path, { headers: { cookie: session } }));
    expect((await withCookie("/api/state")).status).toBe(200);
    expect(await (await withCookie("/api/session")).json()).toEqual({ authed: true, passwordRequired: true });
    const [name, value] = session.split("=");
    const tampered = `${name}=${value!.slice(0, -1)}${value!.endsWith("A") ? "B" : "A"}`;
    expect((await app(req("/api/state", { headers: { cookie: tampered } }))).status).toBe(401);
    expect((await app(req("/api/state", { headers: { cookie: "desk_session=1.x" } }))).status).toBe(401);
    const out = await app(req("/api/logout", { method: "POST", headers: { cookie: session } }));
    expect(out.headers.get("set-cookie")).toContain("Max-Age=0");
    // A new password signs everyone out.
    expect((await make({ APP_PASSWORD: "changed" }).app(req("/api/state", { headers: { cookie: session } }))).status).toBe(401);
  });
  test("behind the Vercel forward: a listed APP_ORIGINS site signs in and writes, others are refused, the cookie stays Secure", async () => {
    const SITE = "https://site.vercel.app";
    const { app } = make({ APP_PASSWORD: "pw", APP_ORIGINS: ` ${SITE} , not a url` });
    // What the Ample server sees: plain http from its own proxy, Host its own, the browser's Origin the Vercel site's.
    const fwd = (path: string, origin: string, init: RequestInit = {}, h: Record<string, string> = {}) =>
      app(new Request("http://srv.ample.run" + path, { ...init, headers: { host: "srv.ample.run", origin, "content-type": "application/json", ...h } }));
    const login = (origin: string, h: Record<string, string> = {}) => fwd("/api/login", origin, { method: "POST", body: JSON.stringify({ password: "pw" }) }, h);
    const ok = await login(SITE);
    expect(ok.status).toBe(204);
    const cookie = ok.headers.get("set-cookie")!;
    for (const flag of ["HttpOnly", "Secure", "SameSite=Lax", "Path=/"]) expect(cookie).toContain(flag);
    expect(cookie).not.toContain("Domain=");
    // Unknown sites, a listed host on the wrong scheme, and look-alike hosts are still refused.
    expect((await login("https://evil.example")).status).toBe(403);
    expect((await login("http://site.vercel.app")).status).toBe(403);
    expect((await login("https://site.vercel.app.evil.example")).status).toBe(403);
    // Writes with the session from the listed site pass the origin check; from elsewhere they don't.
    const session = cookie.split(";")[0]!;
    const put = (origin: string) => fwd("/api/desk-settings", origin, { method: "PUT", body: "{}" }, { cookie: session });
    expect((await put("https://evil.example")).status).toBe(403);
    expect((await put(SITE)).status).not.toBe(403);
    // Ample's proxy saying https is enough for Secure too; with neither, a local http sign-in gets no Secure flag.
    expect((await login("http://srv.ample.run", { "x-forwarded-proto": "https" })).headers.get("set-cookie")).toContain("Secure");
    expect((await login("http://srv.ample.run")).headers.get("set-cookie")).not.toContain("Secure");
  });
  test("without APP_ORIGINS the plain same-host check stands", async () => {
    const { app } = make({ APP_PASSWORD: "pw" });
    const r = await app(new Request("http://srv.ample.run/api/login", { method: "POST", headers: { host: "srv.ample.run", origin: "https://site.vercel.app" }, body: JSON.stringify({ password: "pw" }) }));
    expect(r.status).toBe(403);
    const fwdHost = await app(new Request("http://srv.ample.run/api/login", { method: "POST", headers: { host: "srv.ample.run", "x-forwarded-host": "site.vercel.app, srv.ample.run", origin: "https://site.vercel.app" }, body: JSON.stringify({ password: "pw" }) }));
    expect(fwdHost.status).toBe(204);
  });
  test("a logged trade is saved in the store and gated", async () => {
    const { app, journal } = make();
    const r = await app(req("/api/trades", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ line: "propr eth long 1850 sl 1810 tp 1940", kind: "open" }) }));
    expect((await r.json()).saved).toBe("open");
    const blocked = await app(req("/api/trades", { method: "POST", body: JSON.stringify({ line: "propr eth long 1850 tp 1940", kind: "open" }) }));
    expect((await blocked.json()).saved).toBe("blocked");
    const d = await journal.read();
    expect(d.trades.map((t) => t.status)).toEqual(["open", "blocked"]);
  });
  test("a page load reads Propr when due, keeps the read, and doesn't read again within the minute", async () => {
    let reads = 0;
    const sinces: unknown[] = [];
    const readProprFn = (async (_env: unknown, _now: number, since?: number) => {
      reads++;
      sinces.push(since);
      return { accounts: [{ live: { readAt: new Date().toISOString(), accountId: "a", startingBalance: 10_000, balance: 10_050, equity: 10_050, dayStartBalance: 10_000, openRiskUsd: 0, unprotected: [], firmLeverage: 5 }, positions: [], fills: [] }], errors: [], gone: [] };
    }) as unknown as AppDeps["readProprFn"];
    const { app, journal } = make({ PROPR_API_KEY: "k" }, { readProprFn });
    await app(req("/api/state"));
    await app(req("/api/state"));
    expect(reads).toBe(1);
    // The sync bounds its trades read: with no open Propr row, back to the start of the UTC day.
    const d = new Date();
    expect(sinces).toEqual([Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())]);
    expect((await journal.meta()).propr.live?.equity).toBe(10_050);
    expect((await journal.meta()).regime?.error).toBe("offline in tests");
  });
});

describe("desk (Today and Accounts)", () => {
  const regime = async (_env: Record<string, string | undefined>, now: number) => ({ at: now, m: null, error: "offline in tests" });
  const req = (path: string, init?: RequestInit) => new Request("https://j.example" + path, init);
  const run = (at: string, coin: string) => ({
    generated_at: at,
    mode: "dry_run",
    report: {
      generatedAt: at,
      ideas: [{ coin, side: "long", setup: "fade_extension", entry: 1, stop: 0.9, target: 1.3, rr: 3 }],
      execution: {
        mode: "dry_run",
        modeReason: "live flag off",
        at,
        decisions: [{ coin, side: "long", setup: "fade_extension", status: "would_place", reasons: [], request: { secret: "body" }, result: [{ type: "x" }] }],
        previews: [{ coin, side: "long", setup: "fade_extension", status: "would_place", reasons: [], auto: true, request: { secret: "body" } }],
      },
      regime: null,
    },
  });

  test("Today reads the scan's runs from the store, newest first, without order bodies", async () => {
    const kv = new MemoryKv();
    await kv.set("feed:runs", [run("2026-11-15T17:13:00Z", "BTC"), run("2026-11-15T13:13:00Z", "ETH")]);
    const app = createApp({ env: {}, journal: new Journal(kv), deskAccounts: noAccounts, readRegimeFn: regime, waitMs: 2000 });
    const body = await (await app(req("/api/today"))).json();
    expect(body.runs.map((r: any) => r.report.ideas[0].coin)).toEqual(["BTC", "ETH"]);
    expect(body.settings).toBeNull();
    const ex = body.runs[0].report.execution;
    expect(ex.decisions[0].request).toBeUndefined();
    expect(ex.decisions[0].result).toBeUndefined();
    expect(ex.previews[0].request).toBeUndefined();
    expect(ex.previews[0].auto).toBe(true);
  });

  test("the radar reads the scan's runs with its own key, never with the site password", async () => {
    const kv = new MemoryKv();
    await kv.set("feed:runs", [run("2026-11-15T17:13:00Z", "BTC"), run("2026-11-15T13:13:00Z", "ETH"), run("2026-11-15T09:13:00Z", "SOL")]);
    const off = createApp({ env: { APP_PASSWORD: "pw" }, journal: new Journal(kv), deskAccounts: noAccounts, readRegimeFn: regime, waitMs: 2000 });
    expect((await off(req("/api/radar/today?key=x"))).status).toBe(503);
    const app = createApp({ env: { APP_PASSWORD: "pw", RADAR_READ_KEY: "k123" }, journal: new Journal(kv), deskAccounts: noAccounts, readRegimeFn: regime, waitMs: 2000 });
    expect((await app(req("/api/radar/today"))).status).toBe(401);
    expect((await app(req("/api/radar/today?key=pw"))).status).toBe(401);
    // The key opens this one read and nothing else.
    expect((await app(req("/api/today?key=k123"))).status).toBe(401);
    const body = await (await app(req("/api/radar/today?key=k123"))).json();
    expect(body.runs.map((r: any) => r.report.ideas[0].coin)).toEqual(["BTC", "ETH"]);
    expect(body.runs[0].report.execution.decisions[0].request).toBeUndefined();
    const all = await (await app(req("/api/radar/today?key=k123&n=8"))).json();
    expect(all.runs.length).toBe(3);
  });

  test("desk settings are cleaned and saved where the scan reads them", async () => {
    const kv = new MemoryKv();
    const app = createApp({ env: {}, journal: new Journal(kv), deskAccounts: noAccounts, readRegimeFn: regime, waitMs: 2000 });
    const r = await app(req("/api/desk-settings", { method: "PUT", body: JSON.stringify({ riskPct: "0,4", leverage: 25, rungs: "", paused: true, junk: 1, ladderLeverageMode: "nope" }) }));
    expect(r.status).toBe(200);
    const saved = (await kv.get("desk:settings")) as { settings: Record<string, unknown>; updatedAt: string };
    expect(saved.settings).toEqual({ riskPct: 0.4, leverage: 10, paused: true });
    expect(typeof saved.updatedAt).toBe("string");
    expect((await (await app(req("/api/today"))).json()).settings.settings.riskPct).toBe(0.4);
  });

  test("a cross-site write to the desk settings is refused", async () => {
    const app = createApp({ env: {}, journal: new Journal(new MemoryKv()), deskAccounts: noAccounts, readRegimeFn: regime, waitMs: 2000 });
    const r = await app(req("/api/desk-settings", { method: "PUT", headers: { origin: "https://evil.example" }, body: "{}" }));
    expect(r.status).toBe(403);
  });

  test("an account's target, floor and daily limit can be set, and go back to the plan's with an empty value", async () => {
    const app = createApp({ env: {}, journal: new Journal(new MemoryKv()), deskAccounts: noAccounts, readRegimeFn: regime, waitMs: 2000 });
    const put = async (body: unknown) => (await (await app(req("/api/accounts/propr", { method: "PUT", body: JSON.stringify(body) }))).json()).state;
    const before = (await put({ plan: "classic", size: 10000 })).stats.propr;
    expect([before.tgt, before.dd, before.daily]).toEqual([10, 6, 3]);
    const st = (await put({ target_pct: "8", floor_pct: 4, daily_pct: "2,5" })).stats.propr;
    expect([st.tgt, st.dd, st.daily]).toEqual([8, 4, 2.5]);
    expect(st.target_usd).toBe(800);
    expect(st.floor_usd).toBe(9600);
    expect(st.floor_room_usd).toBe(400);
    expect(st.daily_room_usd).toBe(250);
    // Out of range is ignored; empty restores the plan's default.
    const kept = (await put({ target_pct: 0, floor_pct: 90 })).stats.propr;
    expect([kept.tgt, kept.dd]).toEqual([8, 4]);
    const back = (await put({ target_pct: "", floor_pct: null, daily_pct: "" })).stats.propr;
    expect([back.tgt, back.dd, back.daily]).toEqual([10, 6, 3]);
  });

  test("an account can be marked passed, funding pending", async () => {
    const app = createApp({ env: {}, journal: new Journal(new MemoryKv()), deskAccounts: noAccounts, readRegimeFn: regime, waitMs: 2000 });
    const r = await app(req("/api/accounts/propr", { method: "PUT", body: JSON.stringify({ stage: "passed" }) }));
    const st = (await r.json()).state;
    expect(st.accounts.propr.stage).toBe("passed");
    expect(st.stats.propr.label).toContain("passed, funding pending");
  });
});

describe("journal version", () => {
  test("every write that changes the journal moves journal:ver by one", async () => {
    const kv = new MemoryKv();
    const j = new Journal(kv);
    expect(await journalVersion(kv)).toBe(0);
    await j.update((d) => void (d.accounts.breakout.size = 25_000));
    expect(await journalVersion(kv)).toBe(1);
    await j.update((d) => void (d.gate.updatedAt = iso(NOW)));
    expect(await journalVersion(kv)).toBe(2);
    expect(await kv.get(JOURNAL_VER_KEY)).toBe(2);
  });

  test("an update that leaves the journal as it was writes nothing and keeps the version", async () => {
    const kv = new MemoryKv();
    const j = new Journal(kv);
    await j.update((d) => void (d.accounts.breakout.size = 25_000));
    const sets: string[] = [];
    const set = kv.set.bind(kv);
    const incr = kv.incr.bind(kv);
    kv.set = async (k, v) => (sets.push(k), set(k, v));
    kv.incr = async (k) => (sets.push(`incr ${k}`), incr(k));
    expect(await j.update((d) => d.accounts.breakout.size)).toBe(25_000);
    await j.update((d) => void (d.accounts.breakout.size = 25_000));
    expect(sets).toEqual([]);
    expect(await journalVersion(kv)).toBe(1);
    await j.update((d) => void (d.accounts.breakout.size = 50_000));
    expect(sets).toEqual(["journal", `incr ${JOURNAL_VER_KEY}`]);
  });

  test("on Redis: SET the document first, then INCR the version", async () => {
    const calls: string[][] = [];
    const f = (async (_url: string, init: RequestInit) => {
      const args = JSON.parse(String(init.body)) as string[];
      calls.push(args);
      return new Response(JSON.stringify({ result: args[0] === "INCR" ? 1 : args[0] === "GET" ? null : "OK" }));
    }) as unknown as typeof fetch;
    const j = new Journal(new RedisKv("https://r.example", "t", "perp-radar:", f));
    await j.update((d) => void (d.accounts.breakout.size = 25_000));
    expect(calls.map((c) => `${c[0]} ${c[1]}`)).toEqual(["GET perp-radar:journal", "SET perp-radar:journal", "INCR perp-radar:journal:ver"]);
  });
});

describe("redis store", () => {
  test("GET and SET over the REST API, one JSON value per key", async () => {
    const db = new Map<string, string>();
    const calls: string[][] = [];
    const f = (async (_url: string, init: RequestInit) => {
      const args = JSON.parse(String(init.body)) as string[];
      calls.push(args);
      if (args[0] === "SET") db.set(args[1]!, args[2]!);
      return new Response(JSON.stringify({ result: args[0] === "GET" ? (db.get(args[1]!) ?? null) : "OK" }));
    }) as unknown as typeof fetch;
    const j = new Journal(new RedisKv("https://r.example", "t", "perp-radar:", f));
    expect((await j.read()).trades).toEqual([]);
    await j.update((d) => void (d.accounts.breakout.size = 25_000));
    expect((await j.read()).accounts.breakout.size).toBe(25_000);
    expect(calls[2]![0]).toBe("SET");
    expect(calls[2]![1]).toBe("perp-radar:journal");
  });
  test("LRANGE for the scan's runs, parsed item by item", async () => {
    const f = (async (_url: string, init: RequestInit) => {
      const args = JSON.parse(String(init.body)) as string[];
      expect(args).toEqual(["LRANGE", "perp-radar:feed:runs", "0", "7"]);
      return new Response(JSON.stringify({ result: [JSON.stringify({ a: 1 }), JSON.stringify({ a: 2 })] }));
    }) as unknown as typeof fetch;
    expect(await new RedisKv("https://r.example", "t", "perp-radar:", f).list("feed:runs", 8)).toEqual([{ a: 1 }, { a: 2 }]);
  });
  test("on Vercel without Redis it says so instead of writing files that vanish", () => {
    expect(() => kvFromEnv({ VERCEL: "1" })).toThrow("Upstash Redis");
  });
});

describe("the state poll's store reads", () => {
  const regime = async (_env: Record<string, string | undefined>, now: number) => ({ at: now, m: null, error: "offline in tests" });
  const req = (path: string, init?: RequestInit) => new Request("https://j.example" + path, init);
  const live = (equity: number) => ({ readAt: new Date().toISOString(), accountId: "a", startingBalance: 10_000, balance: equity, equity, dayStartBalance: 10_000, openRiskUsd: 0, unprotected: [], firmLeverage: 5 });

  test("the Propr read's interval: 5m by default, a timeframe in JOURNAL_PROPR_SYNC, the old seconds setting still read", () => {
    const warns: string[] = [];
    const w = (m: string) => void warns.push(m);
    expect(proprSyncMs({}, w)).toBe(5 * 60_000);
    expect(proprSyncMs({ JOURNAL_PROPR_SYNC: "2m" }, w)).toBe(2 * 60_000);
    expect(proprSyncMs({ JOURNAL_PROPR_SYNC: "1h" }, w)).toBe(10 * 60_000); // capped: the live block shows a read for 10 minutes
    expect(proprSyncMs({ JOURNAL_PROPR_SYNC_SECONDS: "60" }, w)).toBe(60_000);
    expect(proprSyncMs({ JOURNAL_PROPR_SYNC_SECONDS: "5" }, w)).toBe(30_000);
    expect(proprSyncMs({ JOURNAL_PROPR_SYNC: "3m", JOURNAL_PROPR_SYNC_SECONDS: "60" }, w)).toBe(3 * 60_000);
    expect(warns).toEqual([]);
    expect(proprSyncMs({ JOURNAL_PROPR_SYNC: "soon" }, w)).toBe(5 * 60_000);
    expect(warns.length).toBe(1);
  });

  test("a poll reads journal:meta once and the research head, not the documents; Propr only once 5m have passed", async () => {
    const kv = new MemoryKv();
    const journal = new Journal(kv);
    let reads = 0;
    const readProprFn = (async () => (reads++, { accounts: [{ live: live(10_000 + reads), positions: [], fills: [] }], errors: [], gone: [] })) as unknown as AppDeps["readProprFn"];
    const app = createApp({ env: { PROPR_API_KEY: "k" }, journal, deskAccounts: noAccounts, readRegimeFn: regime, waitMs: 2000, readProprFn });
    const research = new ResearchStore(kv);
    await research.saveNote({ id: "n1", created: iso(NOW) } as never);

    const gets: string[] = [];
    const get = kv.get.bind(kv);
    kv.get = async (k: string) => (gets.push(k), get(k));
    const count = (k: string) => gets.filter((x) => x === k).length;

    // The first poll reads Propr (never read) and answers with that read, with no second read of either key after it.
    const first = await (await app(req("/api/state"))).json();
    expect(reads).toBe(1);
    expect(first.propr.live.equity).toBe(10_001);
    expect(first.research).toEqual({ enabled: false, note: { id: "n1", created: iso(NOW) }, review: null });
    expect(count("journal:meta")).toBe(3); // freshen's read, then the regime's and the sync's writes read it once each
    expect(count("journal")).toBe(2); // the fills bound and the update; the state is built from what the update wrote
    expect(count("research:note")).toBe(0);
    expect(count("research:review")).toBe(0);

    // Within 5m: no Propr read, one read of journal:meta, one of the journal.
    gets.length = 0;
    await journal.updateMeta((m) => void ((m.propr.at = Date.now() - 4 * 60_000), (m.propr.triedAt = m.propr.at)));
    const second = await (await app(req("/api/state"))).json();
    expect(reads).toBe(1);
    expect(count("journal:meta")).toBe(2); // the test's own updateMeta, then the poll's one read
    expect(count("journal")).toBe(1);
    expect(count("research:head")).toBe(1);
    expect(second.research.note.id).toBe("n1");

    // Past 5m it reads Propr again.
    await journal.updateMeta((m) => void ((m.propr.at = Date.now() - 6 * 60_000), (m.propr.triedAt = m.propr.at)));
    const third = await (await app(req("/api/state"))).json();
    expect(reads).toBe(2);
    expect(third.propr.live.equity).toBe(10_002);

    // The forced sync still reads at once.
    const forced = await app(req("/api/propr/sync", { method: "POST", headers: { origin: "https://j.example" } }));
    expect(forced.status).toBe(200);
    expect(reads).toBe(3);
    expect((await forced.json()).state.propr.live.equity).toBe(10_003);
  });

  test("a Propr read that changes no trade leaves the journal unwritten", async () => {
    const kv = new MemoryKv();
    const journal = new Journal(kv);
    const readProprFn = (async () => ({ accounts: [{ live: live(10_000), positions: [], fills: [] }], errors: [], gone: [] })) as unknown as AppDeps["readProprFn"];
    const app = createApp({ env: { PROPR_API_KEY: "k" }, journal, deskAccounts: noAccounts, readRegimeFn: regime, waitMs: 2000, readProprFn });
    const sets: string[] = [];
    const set = kv.set.bind(kv);
    kv.set = async (k: string, v: unknown) => (sets.push(k), set(k, v));
    await app(req("/api/state"));
    expect(sets.filter((k) => k === "journal")).toEqual([]);
    expect(sets.filter((k) => k === "journal:meta").length).toBeGreaterThan(0);
  });
});
