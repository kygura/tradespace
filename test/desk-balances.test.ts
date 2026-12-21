import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { balanceOf, deskAccountsFor, ledgerKey, readDeskBalances } from "../src/desk/balances.ts";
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

  test("the account list: the repo's file, or none and the reason", () => {
    expect(deskAccountsFor({})().accounts.map((a) => a.id)).toEqual(["breakout-10k-pro", "breakout-25k-pro"]);
    const bad = deskAccountsFor({ DESK_ACCOUNTS_PATH: "/nonexistent.json" })();
    expect(bad.accounts).toEqual([]);
    expect(bad.error).toContain("nonexistent");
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
});
