// Account state readers with stubbed Propr and store: nothing here touches the network, the env or the disk.
import { describe, expect, test } from "bun:test";
import type { AccountsRead } from "../../desk/accounts.ts";
import { INBOX_KEY } from "../../desk/inbox-store.ts";
import { MODES_KEY, setMode } from "../modes.ts";
import { ledgerKey } from "../../desk/balances.ts";
import { PROPR_POLICY } from "../../desk/propr-accounts.ts";
import { rulesFor } from "../../desk/rules.ts";
import type { DeskAccount } from "../../desk/types.ts";
import { GUARD_KEY } from "../../guard/propr-guard.ts";
import { MemoryKv } from "../../journal/store.ts";
import { evaluateAll, type Intent } from "../index.ts";
import { modeFor, readAccounts, type ProprSource, type StateDeps } from "./index.ts";

const NOW = Date.UTC(2026, 11, 16, 12, 0); // Wednesday noon UTC
const iso = (ms: number) => new Date(ms).toISOString();
const H = 3_600_000;

const proprAcct = (short: string, size: number, o: Partial<DeskAccount> = {}): DeskAccount => ({
  id: `propr-${short}`, label: `Propr ${size} ${short}`, platform: "propr", broker: "propr", plan: "classic", size, stage: "eval",
  rules: rulesFor("propr", "classic", "eval"), policy: PROPR_POLICY, status: "active", enabled: true, proprAccountId: `urn:prp-account:${short}`, ...o,
});
const manualAcct = (o: Partial<DeskAccount> = {}): DeskAccount => ({
  id: "breakout-10k-pro", label: "Breakout 10K Pro", platform: "breakout", broker: "manual", plan: "pro", size: 10_000, stage: "eval",
  rules: rulesFor("breakout", "pro", "eval"), policy: PROPR_POLICY, status: "active", enabled: true, ...o,
});
const read = (accounts: DeskAccount[], manual: AccountsRead["manual"] = []): (() => Promise<AccountsRead>) => async () => ({ accounts, manual, notes: [], error: null, at: iso(NOW) });

/** A Propr stub: per account id, its balance and rows. Counts calls so a test can see which ids were read. */
type Row = Record<string, unknown>;
function stubPropr(per: Record<string, { balance: number; start: number; orders?: Row[]; positions?: Row[]; trades?: Row[]; fail?: string }>) {
  const calls: string[] = [];
  const src: ProprSource = {
    activeAttempts: async () => Object.entries(per).map(([id, p]) => ({ accountId: id, status: "active", initialBalance: p.start })),
    account: async (id) => {
      calls.push(id);
      if (per[id]?.fail) throw new Error(per[id]!.fail);
      return { balance: per[id]!.balance, totalUnrealizedPnl: 0 };
    },
    positions: async (id) => (per[id]?.positions ?? []) as never,
    orders: async (id) => per[id]?.orders ?? [],
    trades: async (id) => (per[id]?.trades ?? []) as never,
  };
  return { src, calls };
}

const deps = (o: Partial<StateDeps> & Pick<StateDeps, "accounts">): StateDeps => ({ propr: null, kv: new MemoryKv(), ...o });

describe("a Propr account", () => {
  test("is read by its own id: balance, start, day start, positions with stops, resting entries, today's pnl", async () => {
    const id = "urn:prp-account:aaaa1111";
    const other = "urn:prp-account:bbbb2222";
    const { src, calls } = stubPropr({
      [other]: { balance: 50_000, start: 50_000 },
      [id]: {
        balance: 10_200, start: 10_000,
        positions: [{ positionId: "p1", base: "btc", positionSide: "long", quantity: "0.05", entryPrice: "100000", markPrice: "101000", status: "open" }],
        orders: [
          { orderId: "s1", base: "BTC", type: "stop_market", reduceOnly: true, status: "open", positionSide: "long", positionId: "p1", quantity: "0.05", triggerPrice: "98000" },
          { orderId: "e1", orderGroupId: "g1", base: "ETH", type: "limit", reduceOnly: false, status: "open", price: "4000", quantity: "1", cumulativeQuantity: "0", createdAt: iso(NOW - H) },
          { orderId: "e1s", orderGroupId: "g1", base: "ETH", type: "stop_market", reduceOnly: true, status: "open", triggerPrice: "3900", quantity: "1" },
        ],
        trades: [
          { tradeId: "t1", positionId: "x1", base: "SOL", realizedPnl: "-80", fee: "2", executedAt: iso(NOW - 2 * H) },
          { tradeId: "t2", positionId: "x2", base: "ETH", realizedPnl: "40", fee: "1", executedAt: iso(NOW - 30 * H) },
        ],
      },
    });
    const kv = new MemoryKv();
    await kv.set(GUARD_KEY, { accounts: { [id]: { seen: {}, entries: { day: "", keys: [] }, probation: { since: iso(NOW - H), until: iso(NOW + H) }, belowHalf: true } } });
    const r = await readAccounts(deps({ accounts: read([proprAcct("aaaa1111", 10_000, { proprAccountId: id })]), propr: src, kv }), NOW);
    expect(r.errors).toEqual([]);
    expect(calls).toEqual([id]); // only this account's own id was read, never the 50K one
    const s = r.snapshots[0]!;
    expect(s).toMatchObject({ id: "propr-aaaa1111", source: "propr", firm: "propr", plan: "classic", active: true, mode: "dry", balance: 10_200, startBalance: 10_000 });
    expect(s.positions).toEqual([{ coin: "BTC", side: "long", qty: 0.05, entry: 100_000, mark: 101_000, stop: 98_000 }]);
    expect(s.working).toEqual(["ETH"]);
    expect(s.pendingEntries).toBe(1);
    expect(s.pendingRiskUsd).toBeCloseTo(100, 6); // 1 ETH, 4000 to 3900
    expect(s.entriesToday).toBe(1);
    expect(s.realisedPnlToday).toBeCloseTo(-82, 6);
    expect(s.losses).toEqual([{ coin: "SOL", at: NOW - 2 * H }]);
    expect(s.weekStartBalance).toBeCloseTo(10_200 - (-82 + 39), 6); // both trades fall in this week
    expect(s.probationUntil).toBe(NOW + H);
    expect(s.floorUsd).toBeCloseTo(9_400, 6); // classic: 6% under the start
    expect(s.targetEquity).toBeCloseTo(11_000, 6);
    expect(r.profiles["propr-aaaa1111"]!.firm.maxDdPct).toBe(6);
  });

  test("one account that errors gives an error entry and the others still return", async () => {
    const ok = "urn:prp-account:okok0001";
    const bad = "urn:prp-account:badd0002";
    const { src } = stubPropr({ [ok]: { balance: 10_000, start: 10_000 }, [bad]: { balance: 1, start: 10_000, fail: "boom pk_live_SECRET123" } });
    const r = await readAccounts(deps({ accounts: read([proprAcct("okok0001", 10_000, { proprAccountId: ok }), proprAcct("badd0002", 10_000, { proprAccountId: bad }), manualAcct()]), propr: src }), NOW);
    expect(r.snapshots.map((s) => s.id)).toEqual(["propr-okok0001", "breakout-10k-pro"]);
    expect(r.errors).toHaveLength(1);
    expect(r.errors[0]!.accountId).toBe("propr-badd0002");
    expect(r.errors[0]!.reason).toContain("boom");
  });

  test("an account Propr no longer lists, and a missing client, are errors not crashes", async () => {
    const { src } = stubPropr({});
    const gone = await readAccounts(deps({ accounts: read([proprAcct("gone0001", 10_000)]), propr: src }), NOW);
    expect(gone.errors[0]!.reason).toContain("no longer lists");
    const none = await readAccounts(deps({ accounts: read([proprAcct("gone0001", 10_000)]), propr: null }), NOW);
    expect(none.errors[0]!.reason).toContain("no Propr client");
  });
});

describe("a hand-listed account", () => {
  test("reads the ledger's copy: balance, positions, pending ticket, today's and the week's closes", async () => {
    const kv = new MemoryKv();
    const dayMs = Date.UTC(2026, 11, 16, 0, 30);
    await kv.set(ledgerKey("breakout-10k-pro"), {
      accountId: "breakout-10k-pro", balance: 10_300, equity: 10_300, dayStartBalance: 10_400, highWater: 10_500, dayStartMs: dayMs,
      positions: [{ id: "o1", accountId: "breakout-10k-pro", coin: "ETH", side: "short", qty: 2, entry: 4000, stop: 4100, target: null, openedAt: iso(NOW - H) }],
      pending: [{ id: "T1", accountId: "breakout-10k-pro", intent: { kind: "open", coin: "BTC", side: "long", orderType: "limit", entry: 100_000, stop: 99_000, targets: [], reason: "x" }, qty: 0.1, riskUsd: 100, checks: [], warnings: [], createdAt: iso(NOW - H), expiresAt: iso(NOW + H), status: "sent" }],
      history: [],
      closed: [
        { positionId: "c1", accountId: "breakout-10k-pro", coin: "SOL", side: "long", qty: 1, entry: 1, exit: 1, pnl: -100, fees: 1, closedAt: iso(NOW - 3 * H) },
        { positionId: "c2", accountId: "breakout-10k-pro", coin: "BTC", side: "long", qty: 1, entry: 1, exit: 1, pnl: 300, fees: 1, closedAt: iso(NOW - 26 * H) },
      ],
      updatedAt: iso(NOW - 60_000),
    });
    const r = await readAccounts(deps({ accounts: read([manualAcct()]), kv }), NOW);
    expect(r.errors).toEqual([]);
    const s = r.snapshots[0]!;
    expect(s).toMatchObject({ source: "manual", firm: "breakout", plan: "pro", balance: 10_300, startBalance: 10_000, dayStartBalance: 10_400, highWater: 10_500, pendingEntries: 1, pendingRiskUsd: 100, working: ["BTC"], entriesToday: 1 });
    expect(s.positions).toEqual([{ coin: "ETH", side: "short", qty: 2, entry: 4000, mark: 4000, stop: 4100 }]);
    expect(s.realisedPnlToday).toBe(-100);
    expect(s.weekStartBalance).toBe(10_300 - 200);
    expect(s.losses).toEqual([{ coin: "SOL", at: NOW - 3 * H }]);
    expect(s.floorUsd).toBeCloseTo(9_500, 6); // pro: 5%
    expect(s.probationUntil).toBeUndefined();
  });

  test("with no ledger it falls back to the seed or size, and says so", async () => {
    const r = await readAccounts(deps({ accounts: read([manualAcct({ lastRead: { balance: 10_150, equity: 10_150, dayStartBalance: 10_100, readAt: iso(NOW - H) } })]) }), NOW);
    expect(r.snapshots[0]).toMatchObject({ balance: 10_150, dayStartBalance: 10_100, positions: [] });
    expect(r.notes.join(" ")).toContain("no ledger");
  });
});

describe("modes and which accounts are read", () => {
  test("an account with no stored mode is dry; the mode store is read, and old homes of the mode are folded in once", async () => {
    const kv = new MemoryKv();
    const id = "urn:prp-account:mode0001";
    const { src } = stubPropr({ [id]: { balance: 10_000, start: 10_000 } });
    const accounts = read([proprAcct("mode0001", 10_000, { proprAccountId: id }), manualAcct()]);
    const a = await readAccounts(deps({ accounts, propr: src, kv }), NOW);
    expect(a.snapshots.map((s) => [s.id, s.mode])).toEqual([["propr-mode0001", "dry"], ["breakout-10k-pro", "dry"]]);
    await setMode(kv, NOW, "breakout-10k-pro", "approve");
    await setMode(kv, NOW, "propr-mode0001", "auto");
    const b = await readAccounts(deps({ accounts, propr: src, kv }), NOW);
    expect(b.snapshots.map((s) => [s.id, s.mode])).toEqual([["propr-mode0001", "auto"], ["breakout-10k-pro", "approve"]]);
    const c = await readAccounts(deps({ accounts, propr: src, kv: null }), NOW);
    expect(c.snapshots.every((s) => s.mode === "dry")).toBe(true);
    expect(modeFor(proprAcct("zzzz0000", 1), { "propr-zzzz0000": "auto" })).toBe("auto");
    expect(modeFor(proprAcct("zzzz0000", 1), { "propr-other": "auto" })).toBe("dry");
    // Old homes: the inbox's modes and a legacy auto setting bound to a Propr account, folded in on the first read.
    const old = new MemoryKv();
    await old.setIfVersion(INBOX_KEY, 0, { items: [], modes: { "breakout-10k-pro": "approve" }, updatedAt: null });
    await old.set("desk:settings", { settings: { tradeMode: "auto", tradeModeAccount: id }, updatedAt: "" });
    const d = await readAccounts(deps({ accounts, propr: src, kv: old }), NOW);
    expect(d.snapshots.map((s) => [s.id, s.mode])).toEqual([["propr-mode0001", "auto"], ["breakout-10k-pro", "approve"]]);
    expect(((await old.getVersioned(MODES_KEY)).value as { migrated?: boolean }).migrated).toBe(true);
  });

  test("only reads the one account asked for", async () => {
    const id = "urn:prp-account:only0001";
    const { src } = stubPropr({ [id]: { balance: 10_000, start: 10_000 } });
    const accounts = read([proprAcct("only0001", 10_000, { proprAccountId: id }), manualAcct()]);
    const r = await readAccounts(deps({ accounts, propr: src }), NOW, { only: "breakout-10k-pro" });
    expect(r.snapshots.map((s) => s.id)).toEqual(["breakout-10k-pro"]);
    expect(Object.keys(r.accounts)).toEqual(["breakout-10k-pro"]);
  });

  test("breached accounts are not read and are listed as skipped", async () => {
    const manual = [{ id: "breakout-old", label: "old", platform: "breakout" as const, size: 5000, status: "breached" as const }];
    const r = await readAccounts(deps({ accounts: read([manualAcct()], manual) }), NOW);
    expect(r.snapshots.map((s) => s.id)).toEqual(["breakout-10k-pro"]);
    expect(r.skipped).toEqual([{ accountId: "breakout-old", reason: "status breached" }]);
  });

  test("an unreadable account list is one error, not a throw", async () => {
    const r = await readAccounts(deps({ accounts: async () => { throw new Error("nope"); } }), NOW);
    expect(r.snapshots).toEqual([]);
    expect(r.errors[0]).toMatchObject({ accountId: "*" });
  });
});

describe("snapshots feed the engine", () => {
  test("two accounts of different balances size the same intent differently", async () => {
    const a = "urn:prp-account:small001";
    const b = "urn:prp-account:large001";
    const { src } = stubPropr({ [a]: { balance: 10_000, start: 10_000 }, [b]: { balance: 50_000, start: 50_000 } });
    const r = await readAccounts(deps({ accounts: read([proprAcct("small001", 10_000, { proprAccountId: a }), proprAcct("large001", 50_000, { proprAccountId: b })]), propr: src }), NOW);
    const intent: Intent = { coin: "BTC", side: "long", entry: 100_000, stop: 98_500, targets: [105_000], reason: "test", market: { mid: 100_200, atr1h: 600 } };
    const d = evaluateAll(intent, r.snapshots, r.profiles, NOW);
    expect(d.every((x) => x.accepted)).toBe(true);
    const [small, large] = d.map((x) => (x.accepted ? x.riskUsd : 0)) as [number, number];
    expect(small).toBeGreaterThan(0);
    expect(large).toBeGreaterThan(small * 2);
  });
});
