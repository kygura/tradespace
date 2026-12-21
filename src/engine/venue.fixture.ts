// A mutable Propr venue for tests: what the client sends is what the next read of the account shows. Orders can be filled,
// partly filled or cancelled by id, as Propr would answer.
import type { AccountsRead } from "../desk/accounts.ts";
import { PROPR_POLICY } from "../desk/propr-accounts.ts";
import { rulesFor } from "../desk/rules.ts";
import type { DeskAccount } from "../desk/types.ts";
import { MemoryKv } from "../journal/store.ts";
import type { OrderPort } from "./executor.ts";
import { setMode } from "./modes.ts";
import type { StateDeps } from "./readers/accounts.ts";
import type { ProprSource } from "./readers/index.ts";
import type { Intent } from "./index.ts";

export const NOW = Date.UTC(2026, 11, 16, 12, 0);
export const LIVE = { TRADING_ENABLED: "true" };
export const PA = "urn:prp-account:conc0001";
export const PB = "urn:prp-account:conc0002";
export const A = "propr-conc0001";
export const B = "propr-conc0002";

export const acct = (id: string, pid: string): DeskAccount => ({
  id, label: `Propr 10K Classic (${id.slice(-8)})`, platform: "propr", broker: "propr", plan: "classic", size: 10_000, stage: "eval",
  rules: rulesFor("propr", "classic", "eval"), policy: PROPR_POLICY, status: "active", enabled: true, proprAccountId: pid,
});
export const BTC = (o: Partial<Intent> = {}): Intent => ({ coin: "BTC", side: "long", entry: 100_000, stop: 98_500, targets: [105_000], reason: "test", market: { mid: 100_200, atr1h: 600, szDecimals: 5 }, ...o });
export const ETH = (o: Partial<Intent> = {}): Intent => ({ coin: "ETH", side: "long", entry: 3_000, stop: 2_900, targets: [3_300], reason: "test", market: { mid: 3_010, atr1h: 20, szDecimals: 4 }, ...o });

type Row = Record<string, unknown>;

/** A venue whose orders are what the clients sent. `readDelay` makes every read of an account wait (so two runs overlap). */
export function venue(o: { accounts?: Array<[string, string]>; down?: Set<string>; delay?: number } = {}) {
  const accounts = o.accounts ?? [[A, PA]];
  const orders = new Map<string, Row[]>(accounts.map(([, pid]) => [pid, []]));
  const shorts = new Map<string, Row[]>();
  const down = o.down ?? new Set<string>();
  let seq = 0;
  let inflight = 0;
  let maxInflight = 0;
  const wait = () => (o.delay ? new Promise<void>((r) => setTimeout(r, o.delay)) : Promise.resolve());
  const src: ProprSource = {
    activeAttempts: async () => accounts.map(([, pid]) => ({ accountId: pid, status: "active", initialBalance: 10_000 })),
    account: async (id) => {
      await wait();
      if (down.has(id)) throw new Error("Propr is down");
      return { balance: 10_000, totalUnrealizedPnl: 0 };
    },
    positions: async (id) => (shorts.get(id) ?? []) as never,
    orders: async (id) => [...(orders.get(id) ?? [])],
    trades: async () => [] as never,
  };
  const calls: Array<{ accountId: string; orders: Row[] }> = [];
  const cancels: string[] = [];
  const port = {
    createOrders: async (accountId: string, body: { orders: Row[] }) => {
      calls.push({ accountId, orders: body.orders });
      await wait();
      const g = `g${++seq}`;
      inflight++;
      maxInflight = Math.max(maxInflight, inflight);
      const rows = body.orders.map((x) => ({ ...x, orderId: `o${++seq}`, status: "open", orderGroupId: g, createdAt: new Date(NOW).toISOString(), base: x.base ?? x.asset }));
      orders.get(accountId)!.push(...rows);
      inflight--;
      return rows;
    },
    orders: async (id: string) => [...(orders.get(id) ?? [])],
    marginConfig: async () => ({ configId: "cfg", leverage: "7", marginMode: "cross" }),
    setLeverage: async () => ({}),
    cancelOrder: async (accountId: string, orderId: string) => {
      cancels.push(orderId);
      const o = (orders.get(accountId) ?? []).find((x) => x.orderId === orderId);
      if (!o || o.status !== "open") return false; // filled, cancelled or unknown: Propr refuses
      o.status = "cancelled";
      return true;
    },
  } as unknown as OrderPort;
  const entries = (pid: string) => (orders.get(pid) ?? []).filter((r) => r.reduceOnly === false);
  const riskOf = (pid: string) => entries(pid).reduce((t, e) => t + Number(e.quantity) * Math.abs(Number(e.price) - Number((orders.get(pid) ?? []).find((s) => s.type === "stop_market" && s.base === e.base)!.triggerPrice)), 0);
  /** A resting entry with its stop that is already on the account (its own risk counts against the room). */
  const seed = (pid: string, coin: string, px: number, stop: number, qty: number) => {
    const g = `seed-${coin}`;
    orders.get(pid)!.push({ orderId: `s-${coin}`, intentId: `seed-${coin}`, type: "limit", base: coin, positionSide: "long", price: String(px), quantity: String(qty), reduceOnly: false, status: "open", orderGroupId: g, createdAt: new Date(NOW).toISOString() });
    orders.get(pid)!.push({ orderId: `s-${coin}-stop`, intentId: `seed-${coin}-s`, type: "stop_market", base: coin, positionSide: "long", triggerPrice: String(stop), quantity: String(qty), reduceOnly: true, status: "open", orderGroupId: g, createdAt: new Date(NOW).toISOString() });
  };
  return { src, port, calls, cancels, orders, shorts, down, entries, riskOf, seed, maxInflight: () => maxInflight };
}

export const list = (accounts: DeskAccount[]) => async (): Promise<AccountsRead> => ({ accounts, manual: [], notes: [], error: null, at: new Date(NOW).toISOString() });

export async function setup(o: { accounts?: Array<[string, string]>; delay?: number; down?: string[] } = {}) {
  const accounts = o.accounts ?? [[A, PA]];
  const kv = new MemoryKv();
  for (const [id] of accounts) await setMode(kv, NOW, id, "auto");
  const v = venue({ ...o, down: new Set(o.down ?? []) });
  const state: StateDeps = { accounts: list(accounts.map(([id, pid]) => acct(id, pid))), propr: v.src, kv, switches: { tradingEnabled: true, killed: false } };
  return { kv, v, state, deps: { state, env: LIVE, kv, client: v.port, now: () => NOW } };
}

