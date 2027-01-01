import { describe, expect, test } from "bun:test";
import { estimateDayStart, readAccount } from "../src/exec/execute.ts";
import { floorQty, openRisk, roundPx } from "../src/exec/guards.ts";
import { ProprClient, proprBaseUrl, scrub } from "../src/exec/propr.ts";
import { fillsSince, readPropr } from "../src/journal/propr-sync.ts";
import type { AccountSnapshot } from "../src/exec/types.ts";
import { AGENT_ID_BUCKET_MS, idBucket, isUlid, ulid } from "../src/exec/ulid.ts";

// What is left of the old executor's tests: the Propr reader, the rounding kernel and the id helpers. Sizing, the guards and
// the order shape moved to the one execution engine (src/engine/*.test.ts, test/agent-safety.test.ts).
const NOW = Date.UTC(2026, 10, 14, 9, 13);
const KEY = "pk_live_TESTKEY_never_print_me";
const FIRM = { defaultMax: 2, overrides: { BTC: 10, ETH: 10, SOL: 10 } };

const acct = (over: Partial<AccountSnapshot> = {}): AccountSnapshot => ({
  source: "simulated",
  accountId: "urn:prp-account:TEST",
  startingBalance: 25_000,
  balance: 25_000,
  equity: 25_000,
  dayStartBalance: 25_000,
  positions: [],
  entriesToday: 0,
  pendingRisk: 0,
  working: [],
  firmLeverage: FIRM,
  ...over,
});

describe("account figures", () => {
  test("an open position without a stop is unbounded risk", () => {
    const a = acct({ positions: [{ coin: "ETH", side: "long", qty: 1, entry: 1900, mark: 1900, stop: null }] });
    expect(openRisk(a)).toBe(Infinity);
  });
  test("open risk counts only what is left to each stop", () => {
    expect(openRisk(acct({ positions: [{ coin: "ETH", side: "long", qty: 2, entry: 2000, mark: 1950, stop: 1900 }] }))).toBe(100);
    expect(openRisk(acct({ positions: [{ coin: "ETH", side: "short", qty: 2, entry: 2000, mark: 1950, stop: 1940 }] }))).toBe(0);
  });
  test("the day starts from the realized balance at 00:00 UTC", () => {
    const today = new Date(NOW - 3_600_000).toISOString();
    expect(estimateDayStart(25_100, {}, [{ executedAt: today, realizedPnl: "120", fee: "20" }], NOW)).toBe(25_000);
    expect(estimateDayStart(24_900, {}, [{ executedAt: today, realizedPnl: "-90", fee: "10" }], NOW)).toBe(25_000);
    expect(estimateDayStart(24_900, { startOfDayBalance: "25200" }, [], NOW)).toBe(25_200);
    const won = [{ executedAt: today, realizedPnl: "120", fee: "20" }];
    // $15 of funding paid since: the figure kept for the day holds.
    expect(estimateDayStart(25_085, {}, won, NOW, 25_000)).toBe(25_000);
    // A payout, or a fill not listed yet: the two are far apart, so the stricter reading counts.
    expect(estimateDayStart(25_000, {}, won, NOW, 27_000)).toBe(25_000);
  });
});

describe("order shape", () => {
  test("Hyperliquid price and size rounding", () => {
    expect(roundPx(68918.4, 5)).toBe(68918);
    expect(roundPx(1938.27, 4)).toBe(1938.3);
    expect(roundPx(0.0496812, 0)).toBe(0.049681);
    expect(floorQty(0.069369, 5)).toBe(0.06936);
  });
  test("ULIDs are valid and deterministic per seed", () => {
    expect(isUlid(ulid(NOW, "a"))).toBe(true);
    expect(ulid(NOW, "a")).toBe(ulid(NOW, "a"));
    expect(ulid(NOW, "a")).not.toBe(ulid(NOW, "b"));
    expect(ulid(NOW + 1, "a")).not.toBe(ulid(NOW, "a"));
    const slot = idBucket(NOW, AGENT_ID_BUCKET_MS);
    expect(idBucket(NOW + 1, AGENT_ID_BUCKET_MS)).toBe(slot);
    expect(idBucket(slot + AGENT_ID_BUCKET_MS - 1, AGENT_ID_BUCKET_MS)).toBe(slot);
    expect(idBucket(slot + AGENT_ID_BUCKET_MS, AGENT_ID_BUCKET_MS)).toBe(slot + AGENT_ID_BUCKET_MS);
    expect(isUlid(ulid(slot, "a"))).toBe(true);
  });
  test("only Propr's own https hosts, and keys are scrubbed", () => {
    expect(proprBaseUrl(undefined)).toBe("https://api.propr.xyz/v1");
    expect(proprBaseUrl("https://api.beta.propr.xyz/v1/")).toBe("https://api.beta.propr.xyz/v1");
    expect(() => proprBaseUrl("https://evil.example/v1")).toThrow();
    expect(() => proprBaseUrl("http://api.propr.xyz/v1")).toThrow();
    expect(scrub(`bad key ${KEY}`)).toBe("bad key pk_***");
  });
});

describe("Propr reader: every page, not the first", () => {
  /** A Propr that pages by limit/offset and, like the real one, serves 20 rows when no limit is asked. */
  function paged(lists: Record<string, Array<Record<string, unknown>>>, ignoreOffset = false) {
    const urls: string[] = [];
    const f = (async (input: RequestInfo | URL) => {
      const u = new URL(String(input));
      urls.push(u.pathname.replace("/v1", "") + u.search);
      const name = Object.keys(lists).find((k) => u.pathname.endsWith(k));
      if (!name) return new Response(JSON.stringify({ balance: "25000" }), { status: 200 });
      const limit = Number(u.searchParams.get("limit") ?? 20);
      const offset = ignoreOffset ? 0 : Number(u.searchParams.get("offset") ?? 0);
      const all = lists[name]!.filter((r) => !u.searchParams.get("status") || r.status === u.searchParams.get("status"));
      return new Response(JSON.stringify({ data: all.slice(offset, offset + limit) }), { status: 200 });
    }) as typeof fetch;
    return { c: new ProprClient(KEY, undefined, f), urls, f };
  }
  const filler = (k: number) => Array.from({ length: k }, (_, i) => ({ orderId: `old-${i}`, type: "limit", status: "cancelled", base: "ETH", reduceOnly: false, createdAt: "2026-11-01T00:00:00Z" }));

  test("an open stop behind 150 older orders is still found, so its position is not read as unprotected", async () => {
    const stop = { orderId: "S", type: "stop_market", status: "open", base: "BTC", positionSide: "long", reduceOnly: true, quantity: "0.02", triggerPrice: "67000" };
    const { c, urls } = paged({
      "/challenge-attempts": [{ accountId: "urn:prp-account:TEST", status: "active", initialBalance: "25000" }],
      "/positions": [{ positionId: "P", base: "BTC", positionSide: "long", quantity: "0.02", entryPrice: "68900", markPrice: "68900", status: "open" }],
      "/orders": [...filler(150), stop],
      "/trades": [],
    });
    expect(await c.orders("urn:prp-account:TEST")).toHaveLength(151);
    expect(urls.filter((u) => u.includes("/orders?"))).toEqual(["/accounts/urn%3Aprp-account%3ATEST/orders?limit=100&offset=0", "/accounts/urn%3Aprp-account%3ATEST/orders?limit=100&offset=100"]);
    const a = await readAccount(c, "urn:prp-account:TEST", NOW, FIRM);
    expect(a.positions[0]!.stop).toBe(67000);
  });
  test("the account is found past the first page of attempts, and a passed (funded) one counts; failed ones do not", async () => {
    const attempts = [...Array.from({ length: 120 }, (_, i) => ({ accountId: `urn:prp-account:OLD${i}`, status: "failed" })), { accountId: "urn:prp-account:FUNDED", status: "passed", initialBalance: "50000" }];
    const { c } = paged({ "/challenge-attempts": attempts, "/positions": [], "/orders": [], "/trades": [] });
    expect((await c.activeAttempts()).map((a) => a.accountId)).toEqual(["urn:prp-account:FUNDED"]);
    expect((await readAccount(c, "urn:prp-account:FUNDED", NOW, FIRM)).startingBalance).toBe(50_000);
  });
  test("isolated margin is part of the balance and the day start, in the executor's read and the journal's", async () => {
    const f = (async (input: RequestInfo | URL) => {
      const p = new URL(String(input)).pathname;
      const data = p.endsWith("/challenge-attempts") ? [{ accountId: "A", status: "active", initialBalance: "10000" }] : [];
      return new Response(JSON.stringify(p.endsWith("/A") ? { balance: "5683.66", isolatedPositionMargin: "4000", totalUnrealizedPnl: "-20", marginBalance: "9663.66" } : { data }), { status: 200 });
    }) as typeof fetch;
    const a = await readAccount(new ProprClient(KEY, undefined, f), "A", NOW, FIRM);
    for (const x of [a, (await readPropr({ PROPR_API_KEY: KEY }, NOW, undefined, f)).accounts[0]!.live]) {
      expect(x.balance).toBeCloseTo(9683.66, 6);
      expect(x.equity).toBeCloseTo(9663.66, 6);
      expect(x.dayStartBalance).toBeCloseTo(9683.66, 6);
    }
    expect(a.marginUsd).toBe(4000);
  });
  test("only an active challenge or a passed (funded) account is an active account; the journal's sync reads them all, the challenge first", async () => {
    const funded = { accountId: "urn:prp-account:FUNDED", status: "passed", initialBalance: "50000" };
    const challenge = { accountId: "urn:prp-account:CHALLENGE", status: "active", initialBalance: "25000" };
    const lists = { "/positions": [], "/orders": [], "/trades": [] };
    const both = paged({ ...lists, "/challenge-attempts": [funded, challenge] });
    expect((await both.c.activeAttempts()).map((x) => x.accountId).sort()).toEqual(["urn:prp-account:CHALLENGE", "urn:prp-account:FUNDED"]);
    const none = paged({ ...lists, "/challenge-attempts": [{ accountId: "urn:prp-account:OLD", status: "failed" }] });
    expect(await none.c.activeAttempts()).toEqual([]);
    const sync = await readPropr({ PROPR_API_KEY: KEY }, NOW, undefined, both.f);
    expect(sync.accounts.map((a) => a.live.accountId)).toEqual(["urn:prp-account:CHALLENGE", "urn:prp-account:FUNDED"]);
    await expect(readPropr({ PROPR_API_KEY: KEY }, NOW, undefined, none.f)).rejects.toThrow("no active Propr account");
  });
  test("an API that ignores offset does not hand the same rows back ten times: a stop is counted once", async () => {
    // A stop for a tenth of the position among a hundred orders. Ten identical pages would add up to full cover.
    const stop = { orderId: "S", type: "stop_market", status: "open", base: "BTC", positionSide: "long", reduceOnly: true, quantity: "0.002", triggerPrice: "67000" };
    const fills = (k: number) => Array.from({ length: k }, (_, i) => ({ tradeId: `T${i}`, orderId: "one order, many fills", executedAt: new Date(NOW - i * 1000).toISOString(), realizedPnl: "-1", fee: "0" }));
    const { c, urls } = paged(
      {
        "/challenge-attempts": [{ accountId: "urn:prp-account:TEST", status: "active", initialBalance: "25000" }],
        "/positions": [{ positionId: "P", base: "BTC", positionSide: "long", quantity: "0.02", entryPrice: "68900", markPrice: "68900", status: "open" }],
        "/orders": [stop, ...filler(150)],
        "/trades": fills(99),
      },
      true,
    );
    expect(await c.orders("urn:prp-account:TEST")).toHaveLength(100);
    // The second page brought nothing new, so there is no third; the orders still working are then asked for by status.
    expect(urls.filter((u) => u.includes("/orders?") && !u.includes("status="))).toHaveLength(2);
    expect(urls.filter((u) => u.includes("status="))).toHaveLength(3);
    const a = await readAccount(c, "urn:prp-account:TEST", NOW, FIRM);
    expect(a.positions[0]!.stop).toBeNull();
    expect(openRisk(a)).toBe(Infinity); // an open position without a stop reads as unbounded risk
    // Trades are told apart by their own id, not their order's: the day's loss is counted once, fill by fill.
    expect(a.dayStartBalance).toBe(25_099);
    // A hundred and fifty: the second page repeats the first, so fifty losses are missing. An error, never a short list.
    const since = NOW - 86_400_000;
    await expect(paged({ "/trades": fills(150) }, true).c.trades("A", since)).rejects.toThrow(/more than 100 trades since .*not read whole/);
    await expect(paged({ "/trades": fills(150) }, true).c.trades("A")).rejects.toThrow(/not read whole/);
    // A first page that already reaches back far enough is whole, and an API that pages is not affected.
    expect(await paged({ "/trades": fills(150) }, true).c.trades("A", NOW - 50_000)).toHaveLength(100);
    for (const k of [100, 150, 200]) expect(await paged({ "/trades": fills(k) }).c.trades("A", since)).toHaveLength(k);
  });
  test("the journal's sync reads trades back to the start of the day or its oldest open row, not every page", async () => {
    const trades = Array.from({ length: 450 }, (_, i) => ({ tradeId: `T${i}`, executedAt: new Date(NOW - i * 3 * 60_000).toISOString(), realizedPnl: "-1", fee: "0" }));
    const lists = { "/challenge-attempts": [{ accountId: "urn:prp-account:TEST", status: "active", initialBalance: "25000" }], "/positions": [], "/orders": [], "/trades": trades };
    const row = (over: Record<string, unknown>) => ({ account: "propr", status: "open", propr_key: "P", opened: new Date(NOW - 3_600_000).toISOString(), ...over }) as unknown as Parameters<typeof fillsSince>[0][number];
    const midnight = Date.UTC(2026, 10, 14);
    expect(fillsSince([], NOW)).toBe(midnight);
    expect(fillsSince([row({})], NOW)).toBe(midnight);
    const twoDays = NOW - 2 * 86_400_000;
    expect(fillsSince([row({ opened: new Date(twoDays).toISOString() }), row({ status: "closed", opened: "2026-01-01T00:00:00Z" })], NOW)).toBe(twoDays);
    expect(fillsSince([row({ opened: null })], NOW)).toBeUndefined();
    const bounded = paged(lists);
    await readPropr({ PROPR_API_KEY: KEY }, NOW, fillsSince([], NOW), bounded.f);
    expect(bounded.urls.filter((u) => u.includes("/trades?"))).toHaveLength(2);
    const unbounded = paged(lists);
    await readPropr({ PROPR_API_KEY: KEY }, NOW, undefined, unbounded.f);
    expect(unbounded.urls.filter((u) => u.includes("/trades?"))).toHaveLength(5);
  });
  test("pages are bounded at ten, and trades stop at the start of the day", async () => {
    const many = paged({ "/orders": filler(1500) });
    expect(await many.c.orders("A")).toHaveLength(1000);
    expect(many.urls.filter((u) => !u.includes("status="))).toHaveLength(10);
    const day = Date.UTC(2026, 10, 14);
    const trades = Array.from({ length: 450 }, (_, i) => ({ executedAt: new Date(NOW - i * 3 * 60_000).toISOString(), realizedPnl: "-1", fee: "0" }));
    const t = paged({ "/trades": trades });
    const got = await t.c.trades("A", day);
    // 09:13 back to midnight at one trade every three minutes is 185 trades: two pages, not five.
    expect(t.urls).toHaveLength(2);
    expect(estimateDayStart(25_000, {}, got, NOW)).toBe(25_185);
  });
});
