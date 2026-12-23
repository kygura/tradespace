// When a resting entry stops being wanted. Propr takes only GTC limits, so an entry left alone rests until it fills,
// days after the plan it came from ran out. The executor records each limit entry it is about to send with the time it
// may rest until (kv engine:resting), before the send, so a crash halfway still leaves the record; the desk loop pulls
// what is past its time. Orders are found by the ids the engine gave them, so nothing else on the account is touched.
import { accountLock } from "../exec/lock.ts";
import { isEntry, isOpen } from "../exec/match.ts";
import { scrub, type ProprClient } from "../exec/propr.ts";
import type { Kv } from "../journal/store.ts";
import { switchesFromEnv } from "../orders/state.ts";
import { modeOf, readModes } from "./modes.ts";
import type { Intent } from "./types.ts";

export const RESTING_KEY = "engine:resting";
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

const same = (a: RestingEntry, b: RestingEntry) => a.proprId === b.proprId && a.ids.join() === b.ids.join();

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

export interface ExpiryDeps {
  kv: Kv;
  env: Record<string, string | undefined>;
  client: Pick<ProprClient, "orders" | "cancelOrder">;
  now: number;
}

/** Pull every recorded entry whose time has passed, with the bracket of one that never filled. An account in dry mode, or
 * TRADING_ENABLED off, sends nothing: the entry is reported once and tried again. The kill switch does not stop it, as it
 * stops no cancel. Returns lines for the desk's journal. */
export async function sweepExpired(d: ExpiryDeps): Promise<string[]> {
  const all = list((await d.kv.getVersioned(RESTING_KEY)).value);
  const due = all.filter((x) => x.until <= d.now);
  if (!due.length) return [];
  const out: string[] = [];
  const modes = await readModes(d.kv);
  const live = switchesFromEnv(d.env).tradingEnabled;
  for (const e of due) {
    const what = `${e.side} ${e.coin} entry on ${e.accountId}`;
    const stuck = async (why: string) => {
      if (e.noted === why) return;
      out.push(`${what} is past its expiry and still recorded: ${why}`);
      await change(d.kv, (l) => l.map((x) => (same(x, e) ? { ...x, noted: why } : x)));
    };
    try {
      const mode = modeOf(modes, e.accountId);
      if (!live || mode === "dry") {
        await stuck(live ? "the account is in dry mode, nothing cancelled" : "TRADING_ENABLED is not true, nothing cancelled");
        continue;
      }
      const pulled = await accountLock(
        d.env,
        async () => {
          const mine = new Set(e.ids);
          const entries = (await d.client.orders(e.proprId)).filter((o) => mine.has(String(o.intentId)) && isEntry(o) && isOpen(o) && o.orderId);
          if (!entries.length) return 0;
          for (const o of entries) await d.client.cancelOrder(e.proprId, String(o.orderId));
          // Read back: one that filled, even in part, keeps its stop and targets.
          const after = await d.client.orders(e.proprId);
          let n = 0;
          for (const o of entries) {
            const now = after.find((x) => x.orderId === o.orderId);
            if (now && isOpen(now)) throw new Error(`${String(o.orderId)} is still working after its cancel`);
            if (!now || now.status === "filled" || Math.abs(Number(now.cumulativeQuantity ?? 0)) > 0) continue;
            n++;
            if (!o.orderGroupId) continue;
            for (const b of after.filter((x) => x.orderGroupId === o.orderGroupId && x.reduceOnly === true && isOpen(x) && x.orderId)) await d.client.cancelOrder(e.proprId, String(b.orderId));
          }
          return n;
        },
        { kv: d.kv, reduce: true, accountId: e.proprId },
      );
      await change(d.kv, (l) => l.filter((x) => !same(x, e)));
      if (pulled) out.push(`${what} expired unfilled: ${pulled} order(s) cancelled`);
    } catch (err) {
      await stuck(scrub(err instanceof Error ? err.message : String(err))).catch(() => {});
    }
  }
  return out;
}
