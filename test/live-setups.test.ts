// Which setups are still alive (src/desk/live-setups.ts, GET /api/setups?state=): lapsed, stopped, reached, replaced and
// closed-account setups end with a word; one setup on several accounts is one row.
import { describe, expect, test } from "bun:test";
import { closedFirms } from "../src/desk/accounts.ts";
import { lapsedEntry } from "../src/desk/chart-levels.ts";
import { INBOX_KEY } from "../src/desk/inbox.ts";
import { accountClosed, groupSetups, priceEnded, setupsByState } from "../src/desk/live-setups.ts";
import { SETUPS_KEY, type SetupEntry } from "../src/desk/setups.ts";
import { createApp } from "../src/journal/app.ts";
import { Journal, MemoryKv } from "../src/journal/store.ts";
import type { Bar } from "../src/types.ts";

const H = 3_600_000;
const NOW = Date.parse("2026-12-10T12:30:00Z");
const iso = (h: number) => new Date(NOW + h * H).toISOString();
const entry = (id: string, over: Partial<SetupEntry> = {}): SetupEntry => ({
  id, at: iso(-6.5), source: "routine", status: "dry", accountId: "propr-a", accountLabel: "Propr A", platform: "propr", coin: "BTC", side: "long", orderType: "limit", entry: 100, stop: 95, targets: [110],
  setup: null, trigger: "t", reason: "r", invalidation: "i", checks: [], warnings: [], expiresAt: iso(10), ...over,
});
/** Hourly bars over the last day at `px`, with the running hour as given. */
const bars = (px: number, last: Partial<Bar> = {}): Bar[] => Array.from({ length: 25 }, (_, i) => {
  const t = Date.parse("2026-12-10T12:00:00Z") - (24 - i) * H;
  return { t, o: px, h: px + 0.5, l: px - 0.5, c: px, v: 1, ...(i === 24 ? last : {}) };
});
const account = (id: string, platform = "propr") => ({ id, platform }) as never;
const accounts = { accounts: [account("propr-a"), account("propr-b")], listed: ["propr", "breakout"] as Array<"propr" | "breakout">, error: null };

describe("one setup against the price", () => {
  test("alive at 103, stopped by the running hour, reached after a fill, for both sides", () => {
    const e = entry("a");
    expect(priceEnded(e, bars(103), NOW)).toBeNull();
    expect(priceEnded(e, bars(103, { l: 94, c: 96 }), NOW)).toBe("stopped");
    const filled = bars(103).map((b, i) => (i === 20 ? { ...b, l: 99 } : i === 22 ? { ...b, h: 111 } : b));
    expect(priceEnded(e, filled, NOW)).toBe("target");
    const short = entry("s", { side: "short", entry: 100, stop: 105, targets: [90] });
    expect(priceEnded(short, bars(97), NOW)).toBeNull();
    expect(priceEnded(short, bars(97, { h: 106 }), NOW)).toBe("stopped");
  });
  test("a touch before it was built doesn't count; a price past the stop in the hour it was built does", () => {
    const old = bars(103).map((b, i) => (i < 10 ? { ...b, l: 90 } : b));
    expect(priceEnded(entry("a"), old, NOW)).toBeNull();
    expect(priceEnded(entry("a", { at: iso(-0.2) }), bars(103, { l: 93, c: 94 }), NOW)).toBe("stopped");
  });
  test("the target passed with no fill is not a target reached", () => {
    expect(priceEnded(entry("a"), bars(112), NOW)).toBeNull();
  });
});

test("the time rule is the chart's: its expiry, else a day", () => {
  expect(lapsedEntry({ at: iso(-100), expiresAt: iso(1) }, NOW)).toBe(false);
  expect(lapsedEntry({ at: iso(-1), expiresAt: iso(-0.1) }, NOW)).toBe(true);
  expect(lapsedEntry({ at: iso(-23) }, NOW)).toBe(false);
  expect(lapsedEntry({ at: iso(-25) }, NOW)).toBe(true);
});

test("an account is closed only when its firm's list was read without it", () => {
  const e = { accountId: "propr-z", platform: "propr" };
  expect(accountClosed(e, accounts)).toBe(true);
  expect(accountClosed(e, { ...accounts, listed: ["breakout"] })).toBe(false);
  expect(accountClosed({ accountId: "propr-a", platform: "propr" }, accounts)).toBe(false);
  expect(accountClosed({ accountId: null, platform: null }, accounts)).toBe(false);
  expect(accountClosed({ accountId: "paper", platform: "paper" }, accounts)).toBe(false);
  expect(closedFirms(accounts)).toEqual(["breakout"]);
  expect(closedFirms({ accounts: [], listed: [] })).toEqual([]);
});

test("one setup for several accounts is one row with each size", () => {
  const rows = groupSetups([{ e: entry("a", { qty: 1 }) }, { e: entry("b", { accountId: "propr-b", qty: 2 }) }, { e: entry("c", { at: iso(-9), qty: 9 }) }], "live");
  expect(rows).toHaveLength(1);
  expect(rows[0]!.sizes.map((s) => [s.accountId, s.qty])).toEqual([["propr-a", 1], ["propr-b", 2]]);
});

describe("GET /api/setups?state=", () => {
  const seed = async () => {
    const kv = new MemoryKv();
    const inbox = { id: "x1", coin: "BTC", side: "long", state: "cancelled", replacedBy: "x2", entries: [], targets: [], accounts: [], events: [] };
    await kv.set(INBOX_KEY, { items: [inbox] });
    const log = [
      entry("live-a"), entry("live-b", { accountId: "propr-b" }), entry("live-gone", { accountId: "propr-z" }),
      entry("stopped", { stop: 102.8, entry: 104 }),
      entry("reached", { entry: 103, targets: [103.4], stop: 90 }),
      entry("lapsed", { at: iso(-200), expiresAt: iso(-150), entry: 80, stop: 70, targets: [90] }),
      entry("closed", { accountId: "propr-z", entry: 81, stop: 70, targets: [90] }),
      entry("old", { setup: "inbox_x1", entry: 82, stop: 70, targets: [90] }),
      entry("no", { status: "refused", refusal: "Too close to the floor." }),
    ];
    for (const e of [...log].reverse()) await kv.push(SETUPS_KEY, e, 500);
    return kv;
  };
  const app = (kv: MemoryKv, candles = async () => bars(103)) =>
    createApp({ env: {}, journal: new Journal(kv), agent: { now: () => NOW }, verdictCandles: candles, deskAccounts: () => accounts as never });
  const read = async (state: string, kv?: MemoryKv, candles?: () => Promise<Bar[]>) => {
    const r = await app(kv ?? (await seed()), candles)(new Request(`http://x/api/setups?state=${state}`));
    return { status: r.status, body: (await r.json()) as Awaited<ReturnType<typeof setupsByState>> };
  };

  test("live: one row, sized for the two accounts that are active", async () => {
    const { body } = await read("live");
    expect(body.items.map((x) => x.id)).toEqual(["live-a"]);
    expect(body.items[0]!.sizes.map((s) => s.accountId)).toEqual(["propr-a", "propr-b"]);
    expect(body.live).toBe(1);
  });
  test("ended: each with its word, and not the live setup's closed account", async () => {
    const { body } = await read("ended");
    expect(Object.fromEntries(body.items.map((x) => [x.id, x.ended]))).toEqual({ stopped: "stopped", reached: "target", closed: "account_closed", old: "replaced", lapsed: "lapsed" });
  });
  test("refused, and a wrong state", async () => {
    expect((await read("refused")).body.items.map((x) => [x.id, x.state])).toEqual([["no", "refused"]]);
    expect((await read("all")).status).toBe(400);
  });
  test("the chart draws what Live lists, and nothing that ended", async () => {
    const r = await app(await seed())(new Request("http://x/api/levels?coin=btc"));
    expect(((await r.json()) as { setups: { id: string }[] }).setups.map((s) => s.id)).toEqual(["log:live-a"]);
  });
  test("no candles: still listed, and marked unchecked", async () => {
    const { body } = await read("live", undefined, async () => { throw new Error("down"); });
    expect(body.items.find((x) => x.id === "live-a")!.unchecked).toBe(true);
  });
  test("the plain log is as it was", async () => {
    const r = await app(await seed())(new Request("http://x/api/setups?status=ready,dry"));
    expect(((await r.json()) as { items: unknown[] }).items).toHaveLength(8);
  });
});
