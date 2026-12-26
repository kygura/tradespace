// The floor the owner chose for a Hyperliquid account, which has none of its own: once trading has cost `pct` percent of the
// account's value, nothing new opens there until the owner resets it. Closing is never stopped.
//
// It follows a performance index (1 when the key was added), the way a fund prices a share, so money moved in or out changes
// neither the loss already made nor how far the floor is: after a 5% loss and a withdrawal of half, the account is still 5%
// down; after a 9% loss and a big deposit, still 9%. A change of value counts as trading unless Hyperliquid's own records
// show money moving in that stretch (its ledger, or a spot trade in a unified account). Then the fills and the funding say
// what trading made, and the rest is the move.
import type { Kv } from "../journal/store.ts";
import { fillsSince, isSpot, readMoney, type HlApi, type Money } from "./api.ts";
import { FLOOR_PCT } from "./ids.ts";

export type Floor = {
  pct: number;
  /** Value per unit of what it was when the count began: 0.9 is a 10% loss. */
  index: number;
  equity: number;
  upnl: number;
  /** Hyperliquid's time of that read (ms). */
  at: number;
  mode: Money["mode"];
  since: string;
  lockedAt: string | null;
};
const keyOf = (id: string) => `hl:floor:${id}`;
/** Under this there is no performance to measure. */
const DUST = 1;
/** A change of value under this share of the account needs no explaining. */
const UNEXPLAINED = 0.01;
const SETTLE_MS = 2 * 60_000;
/** Read again no sooner than this, unless an entry is about to go out. */
const EVERY_MS = 10_000;

const start = (m: Money, now: number, pct: number): Floor => ({ pct, index: 1, equity: m.equity, upnl: m.upnl, at: m.at, mode: m.mode, since: new Date(now).toISOString(), lockedAt: null });
const lock = (f: Floor, now: number): Floor => (!f.lockedAt && f.index <= 1 - f.pct / 100 + 1e-9 ? { ...f, lockedAt: new Date(now).toISOString() } : f);

/** `before`, `after`: what trading made on each side of the last move of money; null when none moved. Pure. */
export function advance(f: Floor, m: Money, moved: { before: number; after: number } | null, now: number): Floor {
  const next = { ...f, equity: m.equity, upnl: m.upnl, at: m.at, mode: m.mode };
  // Another account mode measures something else: the count goes on from the new figure.
  if (f.equity < DUST || m.mode !== f.mode) return next;
  if (!moved) return lock({ ...next, index: f.index * Math.max(0, m.equity / f.equity) }, now);
  const first = f.equity + moved.before;
  const second = m.equity - moved.after;
  const g1 = Math.max(0, first / f.equity);
  const g2 = second >= DUST ? Math.max(0, m.equity / second) : 1;
  return lock({ ...next, index: f.index * g1 * g2 }, now);
}

/** What moved between two reads. `unsettled`: the value changed by more than the records explain so far. */
type Moved = { before: number; after: number } | null | "unsettled";
async function movedSince(api: HlApi, owner: string, f: Floor, m: Money): Promise<Moved> {
  const span = { user: owner, startTime: f.at + 1, endTime: m.at };
  const [ledger, all] = await Promise.all([api.info<Array<{ time: number; delta?: { type?: string } }>>({ type: "userNonFundingLedgerUpdates", ...span }, { fresh: true }), m.mode === "unified" ? fillsSince(api, owner, f.at + 1, true) : null]);
  const liquidated = ledger.some((x) => x.delta?.type === "liquidation");
  const times = [...ledger.filter((x) => x.delta?.type !== "liquidation").map((x) => x.time), ...(all ?? []).filter((x) => isSpot(x.coin)).map((x) => x.time)].filter((t) => t > f.at && t <= m.at);
  // A small change with no record of a move is trading: no need to add it up.
  if (!times.length && (liquidated || Math.abs(m.equity - f.equity) <= f.equity * UNEXPLAINED)) return null;
  const last = times.length ? Math.max(...times) : Infinity;
  const [fills, funding] = await Promise.all([all ?? fillsSince(api, owner, f.at + 1, true), api.info<Array<{ time: number; delta?: { usdc?: string } }>>({ type: "userFunding", ...span }, { fresh: true })]);
  const n = (v: unknown) => Number(v) || 0;
  const made = [
    // Another dex's perps share a unified account's USDC, not a standard one's.
    ...fills.filter((x) => !isSpot(x.coin) && (m.mode === "unified" || !x.coin.includes(":"))).map((x) => ({ t: x.time, usd: n(x.closedPnl) - (x.feeToken && x.feeToken !== "USDC" ? 0 : n(x.fee)) })),
    ...funding.map((x) => ({ t: x.time, usd: n(x.delta?.usdc) })),
  ].filter((x) => x.t > f.at && x.t <= m.at);
  const sum = (after: boolean) => made.filter((x) => x.t > last === after).reduce((t, x) => t + x.usd, 0);
  // When the open P&L moved is not known: before the money did, so a deposit never waters a loss down.
  const moved = { before: sum(false) + (m.upnl - f.upnl), after: sum(true) };
  if (times.length) return moved;
  if (Math.abs(m.equity - f.equity - moved.before) <= f.equity * UNEXPLAINED) return null;
  // The balance can run ahead of the records. Given time, what they still do not explain is money that moved.
  return m.at - f.at < SETTLE_MS ? "unsettled" : moved;
}

/** The floor as of now, with the account read for it. Begins the count on the first look. */
export async function observe(kv: Kv, id: string, api: HlApi, owner: string, now: number, fresh = false): Promise<{ floor: Floor; money: Money }> {
  for (let i = 0; i < 5; i++) {
    const { value, version } = await kv.getVersioned(keyOf(id));
    const kept = value as Floor | null;
    const money = await readMoney(api, owner, fresh || i > 0);
    if (kept && (money.at <= kept.at || (!fresh && money.at - kept.at < EVERY_MS))) return { floor: kept, money };
    // Another account mode measures something else, so there is nothing to compare.
    const moved = kept && kept.mode === money.mode && kept.equity >= DUST ? await movedSince(api, owner, kept, money) : null;
    if (moved === "unsettled") {
      if (fresh) throw new Error("the account's value just changed and Hyperliquid's records do not show why yet: try again in a minute or two");
      return { floor: kept!, money };
    }
    const next = kept ? advance(kept, money, moved, now) : start(money, now, FLOOR_PCT.default);
    if (await kv.setIfVersion(keyOf(id), version, next)) return { floor: next, money };
  }
  throw new Error("the floor's record kept changing");
}

export const readFloor = async (kv: Kv, id: string): Promise<Floor | null> => (await kv.getVersioned(keyOf(id))).value as Floor | null;

/** The owner's change: another percentage, a new start from today's value, or both. Only src/providers/keys.ts calls it,
 * behind the owner's session. A changed percentage never lifts a lock: only a reset does. */
export async function changeFloor(kv: Kv, id: string, c: { pct?: number; reset?: boolean }, now: number): Promise<Floor | null> {
  for (let i = 0; i < 6; i++) {
    const { value, version } = await kv.getVersioned(keyOf(id));
    if (!value) return null;
    const f = value as Floor;
    const next = lock({ ...f, pct: c.pct ?? f.pct, ...(c.reset ? { index: 1, since: new Date(now).toISOString(), lockedAt: null } : {}) }, now);
    if (await kv.setIfVersion(keyOf(id), version, next)) return next;
  }
  throw new Error("the floor's record kept changing");
}

/** The value the loss is measured from today, with money moved in and out counted. 0 when the account is empty. */
export const startOf = (f: Floor): number => (f.equity >= DUST && f.index > 0 ? f.equity / f.index : 0);

export const floorView = (id: string, f: Floor) => ({
  account: id, pct: f.pct, equity: Math.round(f.equity * 100) / 100, change_pct: Math.round((f.index - 1) * 10_000) / 100,
  floor_usd: Math.round(startOf(f) * (100 - f.pct)) / 100, since: f.since, locked_at: f.lockedAt,
});
export type FloorView = ReturnType<typeof floorView>;
export const lockedWhy = (f: Floor): string | null => (f.lockedAt ? `the account fell ${f.pct}% below its start (${f.lockedAt.slice(0, 16)}Z): nothing new opens there until the owner resets the floor on the Exchange keys page. Closing still works` : null);
