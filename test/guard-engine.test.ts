// The engine and the live account guard agree: what the engine opens while PROPR_GUARD=live is inside the guard's limits.
import { describe, expect, test } from "bun:test";
import type { AccountsRead } from "../src/desk/accounts.ts";
import { PROPR_POLICY } from "../src/desk/propr-accounts.ts";
import { rulesFor } from "../src/desk/rules.ts";
import type { DeskAccount } from "../src/desk/types.ts";
import { evaluate } from "../src/engine/engine.ts";
import { liveDeps, readAccounts } from "../src/engine/readers/accounts.ts";
import type { ProprSource } from "../src/engine/readers/propr.ts";
import type { Intent } from "../src/engine/types.ts";
import { guardConfig, judge, remember, type AcctState } from "../src/guard/propr-guard.ts";
import { LIMITS_DEFAULT as L } from "../src/journal/limits.ts";
import { MemoryKv } from "../src/journal/store.ts";

const NOW = Date.UTC(2026, 11, 16, 12, 0);
const PID = "urn:prp-account:live0001";
type Row = Record<string, unknown>;
const at = (hoursAgo: number) => new Date(NOW - hoursAgo * 3_600_000).toISOString();
const intent = (o: Partial<Intent> = {}): Intent => ({ coin: "BTC", side: "long", entry: 100_000, stop: 98_500, targets: [105_000], reason: "test", market: { mid: 100_200, atr1h: 600, szDecimals: 5 }, ...o });

async function decide(o: { guard: string; plan?: string; balance?: number; orders?: Row[]; positions?: Row[]; trades?: Row[]; own?: DeskAccount["own"]; memo?: Partial<AcctState> }, i = intent()) {
  const kv = new MemoryKv();
  if (o.memo) await kv.set("guard:propr", { accounts: { [PID]: { seen: {}, entries: { day: "", keys: [] }, probation: null, belowHalf: false, ...o.memo } } });
  const env = { TRADING_ENABLED: "true", PROPR_GUARD: o.guard };
  const acct: DeskAccount = { id: "propr-live0001", label: "x", platform: "propr", broker: "propr", plan: "classic", size: 10_000, stage: "eval", rules: rulesFor("propr", "classic", "eval"), policy: PROPR_POLICY, status: "active", enabled: true, proprAccountId: PID, ...(o.own ? { own: o.own } : {}) };
  const src: ProprSource = {
    activeAttempts: async () => [{ accountId: PID, status: "active", initialBalance: 10_000, ...(o.plan ? { challenge: { name: o.plan } } : {}) }],
    account: async () => ({ balance: o.balance ?? 10_000, totalUnrealizedPnl: 0 }),
    positions: async () => (o.positions ?? []) as never, orders: async () => o.orders ?? [], trades: async () => (o.trades ?? []) as never,
  };
  const st = await readAccounts({ ...liveDeps(env, kv), accounts: async (): Promise<AccountsRead> => ({ accounts: [acct], manual: [], notes: [], error: null, at: "" }), propr: src }, NOW);
  expect(st.errors).toEqual([]);
  const snap = st.snapshots[0]!;
  return { snap, d: evaluate(i, { ...snap, mode: "auto" }, st.profiles[snap.id]!, NOW) };
}
const failed = (r: Awaited<ReturnType<typeof decide>>) => (r.d.accepted ? [] : r.d.failed.map((c) => c.name));
const filled = (n: number, hours = 1): Row[] => Array.from({ length: n }, (_, k) => ({ orderId: `e${k}`, base: `C${k}`, type: "limit", reduceOnly: false, status: "filled", cumulativeQuantity: "1", createdAt: at(hours) }));

describe("with the guard live", () => {
  test("the day's entry cap applies; orders that ended unfilled do not count, ones resting from yesterday do", async () => {
    expect(failed(await decide({ guard: "live", orders: filled(3) }))).toContain("max_entries_per_day");
    expect(failed(await decide({ guard: "live", orders: filled(2) }))).not.toContain("max_entries_per_day");
    const pulled = filled(4).map((o) => ({ ...o, status: "cancelled", cumulativeQuantity: "0" }));
    expect(failed(await decide({ guard: "live", orders: pulled }))).not.toContain("max_entries_per_day");
    const stop = { orderId: "s", orderGroupId: "g", base: "SOL", type: "stop_market", reduceOnly: true, status: "open", triggerPrice: "99", quantity: "1" };
    const old = { orderId: "o", orderGroupId: "g", base: "SOL", type: "limit", reduceOnly: false, status: "open", price: "100", quantity: "1", createdAt: at(20) };
    expect(failed(await decide({ guard: "live", orders: [...filled(2), old, stop] }))).toContain("max_entries_per_day");
    expect(failed(await decide({ guard: "live", memo: { entries: { day: "2026-12-16", keys: ["a", "b", "c"] } } }))).toContain("max_entries_per_day");
  });

  test("its cooldowns and loss count apply", async () => {
    const loss = (coin: string, h: number, id = coin): Row => ({ positionId: id, base: coin, realizedPnl: "-5", fee: "0", executedAt: at(h) });
    expect(failed(await decide({ guard: "live", trades: [loss("SOL", 0.01)] }))).toContain("journal_cooldown");
    expect(failed(await decide({ guard: "live", trades: [loss("BTC", L.coinCooldownHours - 0.5)] }))).toContain("coin_cooldown");
    expect(failed(await decide({ guard: "live", trades: Array.from({ length: L.dayLosses }, (_, k) => loss("SOL", 11, `p${k}`)) }))).toContain("journal_day_losses");
  });

  test("its probation applies whatever the account's own setting", async () => {
    const memo = { probation: { since: at(1), until: at(-1) } };
    expect(failed(await decide({ guard: "live", memo, own: { probation: false } }))).toContain("probation");
    expect(failed(await decide({ guard: "dry", memo, own: { probation: false } }))).not.toContain("probation");
  });

  test("a trade the engine sizes is one the guard keeps, on every floor and at every balance", async () => {
    const cfg = guardConfig({ PROPR_GUARD: "live" });
    let sized = 0;
    for (const plan of [undefined, "Classic", "Turbo", "Pace"])
      for (const balance of [10_300, 10_000, 9_900, 9_800])
        for (const coin of ["BTC", "SOL"]) {
          const { snap, d } = await decide({ guard: "live", plan, balance }, intent({ coin }));
          if (!d.accepted) continue;
          sized++;
          const key = "p1", s: AcctState = { seen: {}, entries: { day: "", keys: [] }, probation: null, belowHalf: false };
          const v = { accountId: PID, start: snap.guard!.start, floorPct: snap.guard!.floorPct, balance, equity: balance, dayStart: balance, weekStart: balance, entryOrders: [], losses: [], positions: [{ key, coin, side: "long" as const, qty: d.qty, entry: d.legs[0]!.price, mark: 100_000, stop: d.stop, target: null, opened: at(0) }] };
          remember(v, s, cfg, NOW);
          expect(judge(v, s, L, cfg, NOW).actions).toEqual([]);
        }
    expect(sized).toBeGreaterThan(8);
  });
});

test("with the guard dry or off the count and time limits stay off, as before", async () => {
  for (const guard of ["dry", "off"]) {
    const r = await decide({ guard, orders: filled(5), trades: [{ positionId: "x", base: "BTC", realizedPnl: "-5", fee: "0", executedAt: at(0.01) }] });
    for (const n of ["max_entries_per_day", "journal_cooldown", "coin_cooldown", "journal_day_losses"]) expect(failed(r)).not.toContain(n);
  }
});
