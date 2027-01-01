import { describe, expect, test } from "bun:test";
import { ProprError } from "../src/exec/propr.ts";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { balanceOf, ledgerKey, readDeskBalances } from "../src/desk/balances.ts";
import { KeyStore } from "../src/core/auth.ts";
import { inboxFeedToken } from "../src/agent/api.ts";
import { accountsSource, publicAccounts } from "../src/desk/accounts.ts";
import type { ProprReader } from "../src/desk/propr-accounts.ts";
import { loadState, setBalance } from "../src/desk/ledger.ts";
import { loadAccounts } from "../src/desk/rules.ts";
import { handPropr } from "./fixtures/propr-hand.ts";
import type { DeskAccount } from "../src/desk/types.ts";
import { createApp } from "../src/journal/app.ts";
import { Journal, MemoryKv, type Kv } from "../src/journal/store.ts";

// The repo lists Breakout by hand; the Propr 10K is the old hand-listed copy, for the seed paths.
const accounts = [...loadAccounts("test/fixtures/desk-accounts.json"), handPropr()];
const by = (id: string) => accounts.find((a) => a.id === id)!;
const NOW = Date.parse("2026-12-08T10:00:00Z");

describe("desk balances: the ledger first, then the seed, then the size", () => {
  test("the ledger's copy in the store wins, and says so", () => {
    const b = balanceOf(by("breakout-10k-pro"), { accountId: "breakout-10k-pro", balance: 9900, equity: 9850, dayStartBalance: 9800, positions: [{}], updatedAt: "2026-12-08T09:00:00.000Z" });
    expect([b.balance, b.equity, b.dayStartBalance, b.openPositions, b.source, b.at]).toEqual([9900, 9850, 9800, 1, "ledger", "2026-12-08T09:00:00.000Z"]);
    expect(b.from).toBe("the desk ledger, written 2026-12-08T09:00:00.000Z");
  });

  test("without a ledger, the owner's dashboard read (the seed); without one, the starting size", () => {
    const seed = balanceOf(by("breakout-25k-pro"), null);
    expect([seed.balance, seed.source, seed.at]).toEqual([24496.65, "seed", "2026-12-09T11:05:00.000Z"]);
    expect(seed.from).toContain("radar/desk-accounts.json lastRead");
    const read = balanceOf(by("propr-10k-pro"), null);
    expect([read.balance, read.equity, read.dayStartBalance, read.source, read.at]).toEqual([10_000, 10_000, 10_000, "seed", "2026-12-09T11:06:00.000Z"]);
    const { lastRead: _, ...noRead } = by("propr-10k-pro");
    const fresh = balanceOf(noRead, null);
    expect([fresh.balance, fresh.equity, fresh.dayStartBalance, fresh.source, fresh.at]).toEqual([10_000, 10_000, 10_000, "size", null]);
    // Another account's ledger, or a broken one, is not taken.
    expect(balanceOf(noRead, { accountId: "breakout-10k-pro", balance: 1, equity: 1 }).source).toBe("size");
    expect(balanceOf(noRead, { accountId: "propr-10k-pro", balance: "x", equity: 1 }).source).toBe("size");
  });

  test("what the ledger mirrors is what the readers show", async () => {
    const kv = new MemoryKv();
    const ctx = { dir: mkdtempSync(join(tmpdir(), "desk-")), now: () => NOW, accounts, mirror: kv };
    loadState("propr-10k-pro", ctx);
    setBalance("breakout-10k-pro", 9812.5, undefined, ctx);
    await Bun.sleep(0); // the mirror write is not awaited by the ledger
    const got = Object.fromEntries((await readDeskBalances(kv, accounts)).map((b) => [b.id, [b.balance, b.source]]));
    expect(got).toEqual({ "breakout-10k-pro": [9812.5, "ledger"], "breakout-25k-pro": [24496.65, "seed"], "propr-10k-pro": [10_000, "ledger"] });
    expect(await kv.get(ledgerKey("propr-10k-pro"))).toMatchObject({ accountId: "propr-10k-pro", balance: 10_000 });
  });

  test("a store that can't be read falls back to the seed and says why", async () => {
    const broken = { kind: "memory", get: async () => { throw new Error("down"); } } as unknown as Kv;
    const [b] = await readDeskBalances(broken, [by("breakout-10k-pro")]);
    expect([b!.source, b!.balance]).toEqual(["seed", 9773.96]);
    expect(b!.from).toContain("store not read (down)");
  });

  test("the account list: the active hand-listed ones plus Propr's API; a bad file gives the reason", async () => {
    const fx = await accountsSource({ DESK_ACCOUNTS_PATH: "test/fixtures/desk-accounts.json" }, { reader: null })();
    expect(fx.accounts.map((a) => a.id)).toEqual(["breakout-10k-pro", "breakout-25k-pro"]);
    expect(fx.notes).toContain("Propr accounts: no PROPR_API_KEY, none read");
    const bad = await accountsSource({ DESK_ACCOUNTS_PATH: "/nonexistent.json" }, { reader: null })();
    expect(bad.accounts).toEqual([]);
    expect(bad.error).toContain("nonexistent");
  });
});

describe("the account sources", () => {
  const reader = (balance: number): ProprReader => ({
    activeAttempts: async () => [{ accountId: "urn:prp-account:abcdef0123456789", status: "active", initialBalance: 10_000, challenge: { name: "Explorer 1-Step Pro" } }],
    account: async () => ({ balance, marginBalance: balance, totalUnrealizedPnl: 0 }),
  }) as unknown as ProprReader;

  test("the repo's own hand list is empty: with no Propr key there is no account at all", async () => {
    const r = await accountsSource({}, { reader: null })();
    expect([r.accounts, r.manual, r.error]).toEqual([[], [], null]);
  });

  test("Propr comes from the API with its live balance; breached hand-listed accounts are never sized", async () => {
    const p = join(mkdtempSync(join(tmpdir(), "acc-")), "a.json");
    const policy = { riskPctPerTrade: 0.5, maxOpenTrades: 2, bufferPct: 0.5, minRR: 2, protectNearTargetPct: 2 };
    await Bun.write(p, JSON.stringify({ propr: { fromApi: true }, accounts: [
      { id: "bo-a", label: "Breakout A", platform: "breakout", broker: "manual", plan: "pro", stage: "eval", size: 10_000, status: "active", policy },
      { id: "bo-b", label: "Breakout B", platform: "breakout", broker: "manual", plan: "pro", stage: "eval", size: 25_000, status: "breached", policy },
    ] }));
    const r = await accountsSource({ DESK_ACCOUNTS_PATH: p }, { reader: reader(10_250) })();
    expect(r.accounts.map((a) => a.id)).toEqual(["propr-23456789", "bo-a"]);
    const pub = await publicAccounts(r, new MemoryKv());
    expect(pub.accounts.map((x) => [x.id, x.source, x.balance, x.riskUsdPerTrade, x.floorEquity, x.targetEquity])).toEqual([
      ["propr-23456789", "propr-api", 10_250, 51.25, 9_500, 11_200],
      ["bo-a", "manual", 10_000, 50, 9_500, 11_200],
    ]);
    expect(pub.breached).toEqual([{ id: "bo-b", label: "Breakout B", platform: "breakout", size: 25_000 }]);
    expect(JSON.stringify(pub)).not.toContain("urn:prp-account");
  });

  test("an account Propr lists but refuses to open (ended) is never sized; any other failure keeps it", async () => {
    const with403 = (code: number) => accountsSource({}, { reader: { ...reader(0), account: async () => { throw new ProprError(403, code, "403 forbidden"); } } as unknown as ProprReader })();
    const r = await with403(10010);
    expect([r.accounts, r.exitOnly!.map((a) => [a.id, a.enabled])]).toEqual([[], [["propr-23456789", false]]]);
    expect(r.notes.join()).toContain("refuses to open it");
    expect((await with403(1)).accounts.map((a) => a.id)).toEqual(["propr-23456789"]);
  });

  test("a failed Propr read keeps the last good list and says so", async () => {
    let fail = false;
    const r0 = reader(10_000);
    const flaky = { ...r0, activeAttempts: async () => { if (fail) throw new Error("503"); return r0.activeAttempts(); } } as unknown as ProprReader;
    const src = accountsSource({}, { reader: flaky, ttlMs: 0 });
    expect((await src()).accounts.map((a) => a.id)).toEqual(["propr-23456789"]);
    fail = true;
    const again = await src();
    expect(again.accounts.map((a) => a.id)).toEqual(["propr-23456789"]);
    expect(again.error).toContain("showing the last good read");
  });
});

describe("the journal's /api/state", () => {
  test("carries each desk account's balance from the ledger next to the journal's legacy per-firm stats", async () => {
    const kv = new MemoryKv();
    await kv.set(ledgerKey("breakout-25k-pro"), { accountId: "breakout-25k-pro", balance: 24_600, equity: 24_600, dayStartBalance: 24_500, positions: [], updatedAt: "2026-12-08T09:30:00.000Z" });
    const list: DeskAccount[] = [by("breakout-25k-pro"), by("propr-10k-pro")];
    const app = createApp({ env: {}, journal: new Journal(kv), readRegimeFn: async (_e, at) => ({ at, m: null, error: null }), deskAccounts: () => ({ accounts: list, error: null }) });
    const s = (await (await app(new Request("http://x/api/state"))).json()) as { desk: { accounts: Array<{ id: string; balance: number; source: string }>; error: string | null }; stats: unknown };
    expect(s.desk.error).toBeNull();
    expect(s.desk.accounts.map((b) => [b.id, b.balance, b.source])).toEqual([["breakout-25k-pro", 24_600, "ledger"], ["propr-10k-pro", 10_000, "seed"]]);
    expect(s.stats).toBeDefined();
  });

  test("GET /api/public/accounts: keyless, only the accounts setups are sized for", async () => {
    const kv = new MemoryKv();
    await kv.set(ledgerKey("breakout-25k-pro"), { accountId: "breakout-25k-pro", balance: 24_600, equity: 24_600, dayStartBalance: 24_500, positions: [], updatedAt: "2026-12-08T09:30:00.000Z" });
    const app = createApp({ env: {}, journal: new Journal(kv), readRegimeFn: async (_e, at) => ({ at, m: null, error: null }), deskAccounts: () => ({ accounts: [by("breakout-25k-pro")], error: null, manual: [{ id: "bo-x", label: "Breakout X", platform: "breakout", size: 10_000, status: "breached" }] }) });
    const res = await app(new Request("http://x/api/public/accounts"));
    expect(res.status).toBe(200);
    const b = (await res.json()) as { accounts: Array<{ id: string; source: string; balance: number; riskUsdPerTrade: number; dailyLossEquity: number }>; breached: Array<{ id: string }> };
    expect(b.accounts.map((x) => [x.id, x.source, x.balance, x.riskUsdPerTrade, x.dailyLossEquity])).toEqual([["breakout-25k-pro", "manual", 24_600, 123, 23_765]]);
    expect(b.breached.map((x) => x.id)).toEqual(["bo-x"]);
    expect((await app(new Request("http://x/api/public/accounts", { method: "POST" }))).status).toBe(405);
  });

  test("GET /api/public/accounts: no balance or dollar limit without a key; a read key, the routine's key and the feed token get them", async () => {
    const kv = new MemoryKv(), KEY = "k".repeat(40), now = Date.now();
    const app = createApp({ env: { APP_PASSWORD: "pw", AGENT_KEY: KEY }, journal: new Journal(kv), readRegimeFn: async (_e, at) => ({ at, m: null, error: null }), deskAccounts: () => ({ accounts: [by("breakout-25k-pro")], error: null, manual: [] }) });
    const get = async (q = "", auth?: string) => {
      const r = await app(new Request(`http://x/api/public/accounts${q}`, auth ? { headers: { authorization: `Bearer ${auth}` } } : {}));
      expect(r.headers.get("cache-control")).toBe("private, no-store");
      return (await r.json()) as { figures: boolean; accounts: Array<Record<string, unknown>> };
    };
    const open = await get();
    expect(open.figures).toBe(false);
    expect(open.accounts[0]).toMatchObject({ id: "breakout-25k-pro", riskPctPerTrade: 0.5 });
    expect(Object.keys(open.accounts[0]!).filter((k) => /balance|equity|usd/i.test(k))).toEqual([]);
    const ks = new KeyStore(kv);
    const read = (await ks.create("r", ["journal:read"])).key, trade = (await ks.create("t", ["trade:read"])).key;
    expect(await Promise.all([get("", KEY), get("", read), get(`?feed=${inboxFeedToken(KEY, now)}`), get("", "nope"), get("", trade), get("?feed=nope")]).then((x) => x.map((r) => r.figures))).toEqual([true, true, true, false, false, false]);
  });
});
