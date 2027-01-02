// When a resting entry stops being wanted. Propr takes only GTC limits, so an entry left alone rests until it fills,
// days after the plan it came from ran out. The executor records each limit entry it is about to send with the time it
// may rest until (kv engine:resting), before the send, so a crash halfway still leaves the record; the desk loop pulls
// what is past its time. Orders are found by the ids the engine gave them, so nothing else on the account is touched.
//
// Two more reasons to pull an entry come through here: a send with no clear answer (recorded as due at once and watched
// for a while, since the order can show up late), and an account put in dry mode (askWithdraw): every resting entry this
// system placed there is withdrawn. Dry mode stops new orders, never a withdrawal; the owner's own orders are left alone.
import { accountLock } from "../exec/lock.ts";
import { isEntry, isOpen } from "../exec/match.ts";
import { scrub, type ProprClient } from "../exec/propr.ts";
import { isAgentId, isLadderId } from "../exec/ulid.ts";
import type { Kv } from "../journal/store.ts";
import { switchesFromEnv } from "../orders/state.ts";
import { appendItems, deskItem } from "../watch/queue.ts";
import { modeOf, readModes } from "./modes.ts";
import { isEngineId } from "./orders.ts";
import type { Intent } from "./types.ts";

export const RESTING_KEY = "engine:resting";
/** Accounts whose resting entries are to be withdrawn: { <desk account id>: { at, noted? } }. */
export const WITHDRAW_KEY = "engine:withdraw";
/** How long an entry whose send got no clear answer is looked for. */
export const UNSURE_WATCH_MS = 15 * 60_000;
const KEPT = 300;

export interface RestingEntry {
  accountId: string;
  proprId: string;
  coin: string;
  side: "long" | "short";
  /** When it was about to be sent (ms). */
  at: number;
  /** Pulled once this has passed (ms). */
  until: number;
  /** The entries' intent ids. */
  ids: string[];
  /** The trade's setup name (Intent.setup), so a plan's own entries can be asked back. */
  tag?: string;
  /** A running algo's clip: only its latest is kept, since it rests one at a time. */
  algo?: string;
  /** Its send got no clear answer: looked for until then (ms), and withdrawn when it shows. */
  watchUntil?: number;
  /** Said once that it could not be pulled, and why. */
  noted?: string;
}

/** Until when this intent's limit entries may rest; null when it names no time. */
export const restUntilOf = (i: Pick<Intent, "restUntil" | "expiryMin">, now: number): number | null =>
  i.restUntil ?? (i.expiryMin != null && i.expiryMin > 0 ? now + i.expiryMin * 60_000 : null);

const list = (v: unknown): RestingEntry[] => (Array.isArray(v) ? (v as RestingEntry[]).filter((x) => x && Array.isArray(x.ids) && Number.isFinite(x.until)) : []);

async function change(kv: Kv, fn: (l: RestingEntry[]) => RestingEntry[]): Promise<void> {
  for (let i = 0; i < 6; i++) {
    const { value, version } = await kv.getVersioned(RESTING_KEY);
    if (await kv.setIfVersion(RESTING_KEY, version, fn(list(value)))) return;
  }
  throw new Error("the resting-entry record kept moving");
}

const same = (a: RestingEntry, b: RestingEntry) => a.proprId === b.proprId && (a.algo != null ? a.algo === b.algo : a.ids.join() === b.ids.join());

export async function noteResting(kv: Kv, e: RestingEntry): Promise<void> {
  await change(kv, (l) => {
    const next = [e, ...l.filter((x) => !same(x, e))];
    if (next.length > KEPT) throw new Error(`${KEPT} resting entries are already waiting for their expiry`);
    return next;
  });
}

/** Bring the expiry of what went out for this trade since `since` forward to now, so the next sweep pulls it. */
export const expireNow = (kv: Kv, q: { coin: string; side: "long" | "short"; since: number; except?: string[] }, now: number): Promise<void> =>
  change(kv, (l) => l.map((x) => (x.coin === q.coin && x.side === q.side && x.at >= q.since && !q.except?.includes(x.accountId) ? { ...x, until: Math.min(x.until, now) } : x)));

/** Make every recorded entry under `tag` due now, so the next sweep pulls it. Returns how many. */
export async function expireTagged(kv: Kv, tag: string, now: number): Promise<number> {
  let n = 0;
  await change(kv, (l) => ((n = l.filter((x) => x.tag === tag).length), l.map((x) => (x.tag === tag ? { ...x, until: Math.min(x.until, now) } : x))));
  return n;
}

/** Whether this system placed the order: the engine's ids, the agent API's and the ladder's. */
export const isOurs = (o: { intentId?: unknown }): boolean => isEngineId(o.intentId) || isAgentId(o.intentId) || isLadderId(o.intentId);

type Asked = Record<string, { at: number; noted?: string }>;
const asked = (v: unknown): Asked => (v && typeof v === "object" && !Array.isArray(v) ? (v as Asked) : {});

async function changeAsked(kv: Kv, fn: (m: Asked) => void): Promise<void> {
  for (let i = 0; i < 6; i++) {
    const { value, version } = await kv.getVersioned(WITHDRAW_KEY);
    const m = { ...asked(value) };
    fn(m);
    if (await kv.setIfVersion(WITHDRAW_KEY, version, m)) return;
  }
  throw new Error("the withdrawal record kept moving");
}

/** The account was put in dry mode: the next sweep withdraws every resting entry this system placed on it. */
export const askWithdraw = (kv: Kv, accountId: string, now: number): Promise<void> => changeAsked(kv, (m) => void (m[accountId] = { at: now }));

type Client = Pick<ProprClient, "orders" | "cancelOrder">;
type Order = Awaited<ReturnType<Client["orders"]>>[number];

export interface ExpiryDeps {
  kv: Kv;
  env: Record<string, string | undefined>;
  client: Client;
  now: number;
  /** The desk's accounts, to find the Propr account of one put in dry mode. */
  accounts?: Array<{ id: string; proprAccountId?: string }>;
}

/** Cancel these entries and the bracket of each that never filled. Returns how many went unfilled, and those that had
 * filled, even in part (they keep their stop and targets). Throws when one is still working after its cancel. */
export async function pull(client: Client, proprId: string, entries: Order[]): Promise<{ pulled: number; filled: number }> {
  for (const o of entries) await client.cancelOrder(proprId, String(o.orderId));
  const after = await client.orders(proprId);
  let pulled = 0, filled = 0;
  for (const o of entries) {
    const now = after.find((x) => x.orderId === o.orderId);
    if (now && isOpen(now)) throw new Error(`${String(o.orderId)} is still working after its cancel`);
    if (!now) continue; // no longer listed: its bracket is left alone
    if (hasFill(now)) {
      filled++;
      continue;
    }
    pulled++;
    if (!o.orderGroupId) continue;
    for (const b of after.filter((x) => x.orderGroupId === o.orderGroupId && x.reduceOnly === true && isOpen(x) && x.orderId)) await client.cancelOrder(proprId, String(b.orderId));
  }
  return { pulled, filled };
}
const hasFill = (o: Order) => o.status === "filled" || Math.abs(Number(o.cumulativeQuantity ?? 0)) > 0;
const why = (e: unknown) => scrub(e instanceof Error ? e.message : String(e));

/** Pull every recorded entry whose time has passed, and those of an account put in dry mode, with the bracket of one that
 * never filled. TRADING_ENABLED off sends nothing: it is reported once and tried again. Neither dry mode nor the kill
 * switch stops it, as they stop no withdrawal of the system's own entries. Returns lines for the desk's journal. */
export async function sweepExpired(d: ExpiryDeps): Promise<string[]> {
  const out = await sweepDry(d);
  const all = list((await d.kv.getVersioned(RESTING_KEY)).value);
  const due = all.filter((x) => x.until <= d.now);
  if (!due.length) return out;
  const live = switchesFromEnv(d.env).tradingEnabled;
  for (const e of due) {
    const what = `${e.side} ${e.coin} entry on ${e.accountId}`;
    const stuck = async (reason: string) => {
      if (e.noted === reason) return;
      out.push(`${what} is ${e.watchUntil ? "unconfirmed" : "past its expiry"} and still recorded: ${reason}`);
      await change(d.kv, (l) => l.map((x) => (same(x, e) ? { ...x, noted: reason } : x)));
    };
    try {
      if (!live) {
        await stuck("TRADING_ENABLED is not true, nothing cancelled");
        continue;
      }
      const r = await accountLock(
        d.env,
        async () => {
          const ids = new Set(e.ids);
          const mine = (await d.client.orders(e.proprId)).filter((o) => ids.has(String(o.intentId)));
          const entries = mine.filter((o) => isEntry(o) && isOpen(o) && o.orderId);
          if (entries.length) return { seen: true, ...(await pull(d.client, e.proprId, entries)) };
          return { seen: mine.length > 0, pulled: 0, filled: mine.filter((o) => isEntry(o) && hasFill(o)).length };
        },
        { kv: d.kv, reduce: true, accountId: e.proprId },
      );
      // A send nobody confirmed can still land: keep looking until its watch is over.
      if (e.watchUntil && !r.seen && d.now < e.watchUntil) continue;
      await change(d.kv, (l) => l.filter((x) => !same(x, e)));
      if (!e.watchUntil) {
        if (r.pulled) out.push(`${what} expired unfilled: ${r.pulled} order(s) cancelled`);
        continue;
      }
      if (r.filled) {
        const text = `${what}: its send was not confirmed, and it FILLED at Propr. The position is open with the order's own stop and no plan follows it: check it`;
        out.push(text);
        const at = new Date(d.now).toISOString();
        await appendItems(d.kv, [deskItem({ id: `engine-unsure-filled-${e.accountId}-${e.ids[0]}`, kind: "order_failed", severity: "high", coin: e.coin, at, text, detail: { kind: "engine_unsure_filled", accountId: e.accountId, ids: e.ids } })], at).catch(() => {});
      } else out.push(r.seen ? `${what}: its send was not confirmed; Propr had it, unfilled, and it is withdrawn` : `${what}: its send was not confirmed; nothing of it is at Propr`);
    } catch (err) {
      await stuck(why(err)).catch(() => {});
    }
  }
  return out;
}

/** The accounts put in dry mode since the last pass. One the owner has switched back on keeps its entries. */
async function sweepDry(d: ExpiryDeps): Promise<string[]> {
  if (!d.accounts) return [];
  const todo = Object.entries(asked((await d.kv.getVersioned(WITHDRAW_KEY)).value));
  if (!todo.length) return [];
  const out: string[] = [];
  const modes = await readModes(d.kv);
  const live = switchesFromEnv(d.env).tradingEnabled;
  for (const [id, ask] of todo) {
    // Asked again meanwhile: the newer request stays.
    const drop = () => changeAsked(d.kv, (m) => void (m[id]?.at === ask.at && delete m[id]));
    const stuck = async (reason: string) => {
      if (ask.noted === reason) return;
      out.push(`${id} is in dry mode and its resting entries are not withdrawn yet: ${reason}`);
      await changeAsked(d.kv, (m) => void (m[id]?.at === ask.at && (m[id] = { ...ask, noted: reason })));
    };
    try {
      const a = d.accounts.find((x) => x.id === id);
      if (modeOf(modes, id) !== "dry" || (a && !a.proprAccountId)) {
        await drop();
        continue;
      }
      if (!a || !live) {
        await stuck(a ? "TRADING_ENABLED is not true, nothing cancelled" : "the account is not on the desk's list");
        continue;
      }
      const proprId = a.proprAccountId!;
      const r = await accountLock(
        d.env,
        async () => pull(d.client, proprId, (await d.client.orders(proprId)).filter((o) => isEntry(o) && isOpen(o) && o.orderId && isOurs(o))),
        { kv: d.kv, reduce: true, accountId: proprId },
      );
      await drop();
      if (r.pulled || r.filled) out.push(`${id} was put in dry mode: ${r.pulled} resting entry order(s) withdrawn${r.filled ? `, ${r.filled} had filled and keep their stop` : ""}`);
    } catch (err) {
      await stuck(why(err)).catch(() => {});
    }
  }
  return out;
}
