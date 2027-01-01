// Alerts on the owner's own open positions (ported from hypertrade's src/server/desk/triggers.ts): a position with no
// stop, and one with 25% or less of its entry-to-stop distance left. They concern positions already open at the firm,
// not orders, so they go out in dry mode too (TRADING_ENABLED not true: the desk places nothing, the owner places everything).
//
// Positions come from Propr's API for accounts read from it (GET positions every poll, GET orders for the stops when
// the positions change or every DESK_PROPR_ORDERS_EVERY), from Hyperliquid for an account there (src/hyperliquid/venue.ts
// answers the same reads), and from the desk's ledger for the rest (positions the owner reported). An account the desk
// can't size for now is still watched: its positions are open all the same. Read only: the reader's type holds GETs and
// nothing else.
//
// Each key has a cooldown (DESK_POSITION_ALERT_COOLDOWN, 3h as in hypertrade) so a condition that persists does not
// spam, and the keys already sent are kept in a small JSON file in the desk's state dir so a restart does not resend.
// The same file holds the upkeep alerts' "sent once" keys (loop.ts upkeepAlerts).
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import type { Fetch } from "../http.ts";
import { tradeClient } from "../exec/client.ts";
import { isHlAccount } from "../hyperliquid/ids.ts";
import { accountShut, scrub, type ProprClient } from "../exec/propr.ts";
import type { Kv } from "../journal/store.ts";
import { toLivePositions, type LivePosition } from "../journal/propr-sync.ts";
import { tfEnv } from "../timeframe.ts";
import type { UpkeepAlert } from "./loop.ts";
import type { AccountState, DeskAccount, Side } from "./types.ts";

type Env = Record<string, string | undefined>;
const MIN = 60_000;
const HOUR = 60 * MIN;

/** Near its stop: this share of the entry-to-stop distance or less is left (hypertrade's 25%). */
export const NEAR_STOP_LEFT = 0.25;
export const POSITION_ALERT_COOLDOWN_DEFAULT_MIN = 180;
export const PROPR_ORDERS_EVERY_DEFAULT_MIN = 5;
/** "Sent once" keys older than this are forgotten (a condition still true after a week is sent again). */
const ONCE_KEEP_MS = 7 * 24 * HOUR;

/** One open position as the alerts see it. `mark`: the firm's own mark when read from it, else null (the mid is used). */
export interface WatchedPosition { accountId: string; label: string; key: string; coin: string; side: Side; qty: number; entry: number; stop: number | null; mark: number | null; source: "propr" | "ledger" }

const sig = (x: number, d = 6) => String(Number(x.toPrecision(d)));

/** The alerts these positions call for right now, before the cooldown. Pure. */
export function positionAlerts(ps: WatchedPosition[], mids: Record<string, number>): UpkeepAlert[] {
  const out: UpkeepAlert[] = [];
  for (const p of ps) {
    const where = `${p.label} · ${p.coin} ${p.side}`;
    if (p.stop == null) {
      out.push({ key: `nostop:${p.accountId}:${p.key}`, title: `${where} has no stop`, body: `${p.side} ${sig(p.qty)} ${p.coin} from ${sig(p.entry)} is open without a stop covering the whole position.`, priority: "urgent", tags: ["warning"], coin: p.coin, kind: "manual_order", scope: "position" });
      continue;
    }
    const m = mids[p.coin] ?? p.mark;
    if (!m) continue;
    const full = Math.abs(p.entry - p.stop);
    const left = p.side === "long" ? m - p.stop : p.stop - m;
    if (full > 0 && left > 0 && left / full <= NEAR_STOP_LEFT) {
      out.push({ key: `nearstop:${p.accountId}:${p.key}:${p.stop}`, title: `${where} near its stop`, body: `Mark ${sig(m)}, stop ${sig(p.stop)}, entry ${sig(p.entry)}: ${Math.round((left / full) * 100)}% of the stop distance left.`, priority: "high", tags: ["warning"], coin: p.coin, kind: "manual_order", scope: "position" });
    }
  }
  return out;
}

// ---------- memory of what was sent ----------

/** The Set operations upkeepAlerts uses; a plain Set fits. */
export interface OnceSet { has(k: string): boolean; add(k: string): unknown; delete(k: string): unknown }

export interface AlertMemory {
  /** Upkeep alerts sent once until their condition clears. */
  once: OnceSet;
  /** True (and remembered) when `key` was not sent within `cooldownMs`. Claim, then send: a send that throws does not
   * fire again next poll. */
  claim(key: string, cooldownMs: number): boolean;
}

type MemFile = { once: Record<string, number>; cooldown: Record<string, number> };

/** The memory, kept in `file` (null: in memory only, for --once). A file that does not parse is moved aside. */
export function alertMemory(file: string | null, now: () => number = Date.now): AlertMemory {
  let m: MemFile = { once: {}, cooldown: {} };
  if (file && existsSync(file)) {
    try {
      const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<MemFile>;
      const ok = (o: unknown): o is Record<string, number> => !!o && typeof o === "object" && !Array.isArray(o) && Object.values(o).every((v) => typeof v === "number");
      if (!ok(raw.once) || !ok(raw.cooldown)) throw new Error("unexpected shape");
      m = { once: raw.once, cooldown: raw.cooldown };
    } catch (e) {
      console.error(`alert memory unreadable (${(e as Error).message}): moved aside, starting empty`);
      try { renameSync(file, `${file}.corrupt`); } catch {}
    }
  }
  const t0 = now();
  for (const [k, at] of Object.entries(m.once)) if (t0 - at > ONCE_KEEP_MS) delete m.once[k];
  const save = () => { try { if (file) writeFileSync(file, JSON.stringify(m)); } catch (e) { console.error("could not save alert memory:", (e as Error).message); } };
  const once: OnceSet = {
    has: (k) => k in m.once,
    add(k) { if (!(k in m.once)) { m.once[k] = now(); save(); } },
    delete(k) { if (!(k in m.once)) return false; delete m.once[k]; save(); return true; },
  };
  return {
    once,
    claim(key, cooldownMs) {
      const t = now();
      for (const [k, at] of Object.entries(m.cooldown)) if (t - at > Math.max(24 * HOUR, cooldownMs)) delete m.cooldown[k];
      const last = m.cooldown[key];
      if (last != null && t - last < cooldownMs) return false;
      m.cooldown[key] = t;
      save();
      return true;
    },
  };
}

// ---------- Propr's live positions ----------

/** What the alerts read from Propr. Only GETs. */
export type ProprPositionsReader = Pick<ProprClient, "positions" | "orders">;

export function proprPositionsReader(env: Env, f: Fetch = fetch, kv?: Kv | null): ProprPositionsReader | null {
  return tradeClient(env, f, kv);
}

/** The Propr account id an account trades on: its own, read from Propr's API. A hand-listed account has none. */
export const proprIdOf = (a: DeskAccount): string | null => a.proprAccountId ?? null;

export interface PositionWatch {
  mem: AlertMemory;
  reader: ProprPositionsReader | null;
  cooldownMs: number;
  ordersEveryMs: number;
  /** Per Propr account: the orders as last read, when, and the positions they were read for. */
  orders: Map<string, { rows: Array<Record<string, unknown>>; at: number; keys: string }>;
  /** Accounts watched and nothing more, as last listed (discoverPropr's exitOnly): the desk places nothing on them. */
  only: DeskAccount[];
  /** Accounts Propr refuses to open, named in the notes once until a read works again. */
  shut: Set<string>;
}

export function positionWatch(env: Env, file: string | null, now: () => number = Date.now, reader: ProprPositionsReader | null = proprPositionsReader(env)): PositionWatch {
  return {
    mem: alertMemory(file, now),
    reader,
    cooldownMs: tfEnv(env, ["DESK_POSITION_ALERT_COOLDOWN"], POSITION_ALERT_COOLDOWN_DEFAULT_MIN, 15, 24 * 60) * MIN,
    ordersEveryMs: tfEnv(env, ["DESK_PROPR_ORDERS_EVERY"], PROPR_ORDERS_EVERY_DEFAULT_MIN, 1, 60) * MIN,
    orders: new Map(),
    only: [],
    shut: new Set(),
  };
}

/** One Propr account's open positions with their stops. Positions every call; the orders (for the stops) again when the
 * set of positions changed or the last read is older than `ordersEveryMs`. Throws on a failed read. */
export async function readProprPositions(w: PositionWatch, proprId: string, now: number): Promise<LivePosition[]> {
  if (!w.reader) return [];
  const pos = await w.reader.positions(proprId);
  const keys = pos.map((p) => String(p.positionId ?? `${p.base ?? p.asset}:${p.positionSide}`)).sort().join(",");
  if (!keys) return [];
  let o = w.orders.get(proprId);
  if (!o || o.keys !== keys || now - o.at >= w.ordersEveryMs) {
    o = { rows: await w.reader.orders(proprId), at: now, keys };
    w.orders.set(proprId, o);
  }
  return toLivePositions(pos, o.rows);
}

/** Every position to watch: Propr's own read for accounts read from it, the ledger for the rest. An account whose
 * Propr read failed is skipped this poll (stale stops would raise false alarms) and named in `notes`. */
export async function watchedPositions(w: PositionWatch, accounts: DeskAccount[], states: AccountState[], now: number): Promise<{ positions: WatchedPosition[]; notes: string[] }> {
  const positions: WatchedPosition[] = [];
  const notes: string[] = [];
  // A Hyperliquid account goes off the desk's list whenever one read of it fails, and comes back an hour later at best.
  const watched = accounts.filter((x) => x.enabled || (x.proprAccountId && isHlAccount(x.proprAccountId)));
  for (const a of [...watched, ...w.only.filter((x) => !watched.some((y) => y.id === x.id))]) {
    const pid = w.reader ? proprIdOf(a) : null;
    if (pid) {
      try {
        for (const p of await readProprPositions(w, pid, now)) positions.push({ accountId: a.id, label: a.label, key: p.key, coin: p.coin, side: p.side, qty: p.qty, entry: p.entry, stop: p.stop, mark: p.mark, source: "propr" });
        w.shut.delete(pid);
      } catch (e) {
        if (accountShut(e)) {
          if (w.shut.has(pid)) continue;
          w.shut.add(pid);
        }
        notes.push(`${a.id}: positions unreadable (${scrub(e instanceof Error ? e.message : String(e)).slice(0, 160)})`);
      }
      continue;
    }
    for (const p of states.find((s) => s.accountId === a.id)?.positions ?? []) positions.push({ accountId: a.id, label: a.label, key: p.id, coin: p.coin, side: p.side, qty: p.qty, entry: p.entry, stop: p.stop, mark: null, source: "ledger" });
  }
  return { positions, notes };
}
