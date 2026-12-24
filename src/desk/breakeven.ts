// Breakeven plans, ported from propr-desk (agent/src/breakeven.ts). Once the mark crosses a plan's price, the stop of ONE
// position moves to its entry, as a move_stop through manage() (so the account's broker and its mode decide what happens:
// a ticket for the owner, a logged setup in dry mode, an API call on an auto account).
//
// A plan made with an entry ticket (propose_order's breakeven_at, or DESK_BREAKEVEN_R) waits for the position that ticket
// fills into (OpenPosition.ticketId); it never inherits a position by coin and side alone. One made with set_breakeven
// belongs to a position from the start. The clusters are read when the plan fires (src/market-read.ts): an entry that sits
// at one puts the stop past its far side, or leaves the stop where it is when that is no tighter. A failed move backs off 1, 2, 5, then 10 minutes and is dropped after the 4th.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tightRound } from "../guard/upkeep.ts";
import { clearOf, edgeOf, type MarketRead } from "../market-read.ts";
import type { AccountState, Intent, OpenPosition, Side, Ticket } from "./types.ts";

const MIN = 60_000;
export const BACKOFF_MIN = [1, 2, 5, 10];
/** A plan held back by a cluster looks at the maps again after this long. */
const HELD_MIN = 15;

export interface BePlan {
  id: string; coin: string; side: Side; at: number;
  ticketId?: string; positionId?: string;
  failures: number; nextTryAt: number;
  /** Said once that it waits: the entry sits at a cluster and no clear stop is tighter. */
  held?: boolean;
}
export type BeMap = Record<string, BePlan>;

export interface BreakevenStore { all(): BeMap; add(p: BePlan): void; replace(next: BeMap): void }

/** Persisted in `file` (null: memory only). A corrupt file is moved aside and the plans start empty, loudly. */
export function breakevenStore(file: string | null): BreakevenStore {
  let m: BeMap = {};
  if (file && existsSync(file)) {
    try {
      const raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
      if (raw && typeof raw === "object" && !Array.isArray(raw) && Object.values(raw).every((p) => p && typeof (p as BePlan).at === "number")) m = raw as BeMap;
      else throw new Error("unexpected shape");
    } catch (e) {
      console.error(`breakeven plans unreadable (${(e as Error).message}): moved aside, starting empty`);
      try { renameSync(file, `${file}.corrupt`); } catch {}
    }
  }
  const save = () => { try { if (file) writeFileSync(file, JSON.stringify(m)); } catch (e) { console.error("could not save breakevens:", (e as Error).message); } };
  return { all: () => ({ ...m }), add(p) { m = { ...m, [p.id]: p }; save(); }, replace(next) { m = next; save(); } };
}

/** Is a breakeven price on the profit side of the entry, and not already crossed? Null when fine. */
export function breakevenError(side: Side, entry: number, at: number, mid?: number): string | null {
  if (!(at > 0)) return "breakeven price must be positive";
  if (side === "long" ? !(at > entry) : !(at < entry)) return `breakeven ${at} must be ${side === "long" ? "above" : "below"} the entry ${entry}`;
  if (mid !== undefined && (side === "long" ? mid >= at : mid <= at)) return `price ${mid} has already crossed ${at}: use move_stop to move the stop now`;
  return null;
}

/** The price r risk units into profit from the entry. */
export const atR = (side: Side, entry: number, stop: number, r: number) => +(entry + (side === "long" ? 1 : -1) * r * Math.abs(entry - stop)).toPrecision(8);

export const planForTicket = (t: Pick<Ticket, "id">, coin: string, side: Side, at: number): BePlan => ({ id: `ticket:${t.id}`, coin, side, at, ticketId: t.id, failures: 0, nextTryAt: 0 });
export const planForPosition = (p: Pick<OpenPosition, "id" | "coin" | "side">, at: number): BePlan => ({ id: `position:${p.id}`, coin: p.coin, side: p.side, at, positionId: p.id, failures: 0, nextTryAt: 0 });

export interface BeEval { due: Array<{ plan: BePlan; position: OpenPosition }>; next: BeMap; dropped: Array<{ plan: BePlan; why: string }> }

/** Pure: what the plans do now. A ticket's plan waits while the ticket is pending, attaches to the position it filled
 * into, and is dropped when the ticket is gone with no position. A plan is dropped when its position is gone or its stop is
 * already at or past the entry; otherwise it is due once the mark crosses its price, unless backing off after a failure. */
export function evalBreakevens(map: BeMap, states: AccountState[], mids: Record<string, number | undefined>, now: number): BeEval {
  const positions = states.flatMap((s) => s.positions), pending = new Set(states.flatMap((s) => s.pending.map((t) => t.id)));
  const next: BeMap = {}, due: BeEval["due"] = [], dropped: BeEval["dropped"] = [];
  for (const p0 of Object.values(map)) {
    let plan = p0;
    if (!plan.positionId) {
      const filled = positions.find((x) => x.ticketId && x.ticketId === plan.ticketId);
      if (filled) plan = { ...plan, positionId: filled.id };
      else if (plan.ticketId && pending.has(plan.ticketId)) { next[plan.id] = plan; continue; }
      else { dropped.push({ plan, why: "its entry ticket is gone and no position came of it" }); continue; }
    }
    const pos = positions.find((x) => x.id === plan.positionId);
    if (!pos) { dropped.push({ plan, why: "its position is gone" }); continue; }
    if (pos.stop != null && (pos.side === "long" ? pos.stop >= pos.entry : pos.stop <= pos.entry)) { dropped.push({ plan, why: `the stop ${pos.stop} is already at or past the entry ${pos.entry}` }); continue; }
    const mid = mids[pos.coin];
    const crossed = mid !== undefined && Number.isFinite(mid) && (pos.side === "long" ? mid >= plan.at : mid <= plan.at);
    if (crossed && now >= plan.nextTryAt) due.push({ plan, position: pos });
    else next[plan.id] = plan;
  }
  return { due, next, dropped };
}

export interface BreakevenDeps {
  store: BreakevenStore;
  /** manage() with a move_stop: the account's broker and mode decide what is sent. */
  manage: (intent: Extract<Intent, { kind: "move_stop" }>) => Promise<string>;
  journal: (line: string) => void;
  now: () => number;
  /** The market around the coin (src/market-read.ts). Absent or failing: the stop goes to the entry. */
  around?: (coin: string, mark: number | null) => Promise<MarketRead>;
}

/** Where the stop goes: the entry, or past the cluster it sits at. Null when that would not tighten the stop. */
async function placeOf(d: BreakevenDeps, p: OpenPosition, mark: number | null): Promise<{ stop: number | null; at: string }> {
  const read = d.around ? await d.around(p.coin, mark).catch(() => null) : null;
  const { px, past } = clearOf(read, p.side, p.entry, edgeOf(p.entry, null));
  if (!past.length) return { stop: p.entry, at: "" };
  const stop = tightRound(px, p.side === "long" ? "short" : "long");
  return { stop: p.stop == null || (p.side === "long" ? stop > p.stop : stop < p.stop) ? stop : null, at: past.map((z) => z.name).join(" and ") };
}

/** One pass per poll. Returns how many stops were moved (or proposed). */
export async function runBreakevens(d: BreakevenDeps, states: AccountState[], mids: Record<string, number | undefined>): Promise<number> {
  const map = d.store.all();
  if (!Object.keys(map).length) return 0;
  const now = d.now();
  const { due, next, dropped } = evalBreakevens(map, states, mids, now);
  for (const x of dropped) d.journal(`BREAKEVEN plan dropped (${x.plan.coin} ${x.plan.side} at ${x.plan.at}): ${x.why}`);
  let moved = 0;
  for (const { plan, position: p } of due) {
    const to = await placeOf(d, p, mids[p.coin] ?? null);
    if (to.stop == null) {
      // The entry sits at a cluster and past it is no tighter: the stop stays, and the plan looks again later.
      if (!plan.held) d.journal(`BREAKEVEN ${p.coin} ${p.side} ${p.id} waits: the entry ${p.entry} sits at ${to.at}, and a stop past it is no tighter than ${p.stop}`);
      next[plan.id] = { ...plan, positionId: p.id, held: true, nextTryAt: now + HELD_MIN * MIN };
      continue;
    }
    const where = to.at ? `${to.stop}, past ${to.at} where the entry sits` : `entry ${p.entry}`;
    const out = await d.manage({ kind: "move_stop", positionId: p.id, stop: to.stop, reason: `breakeven: price crossed ${plan.at}${to.at ? `, stop past ${to.at}` : ""}` }).catch((e) => `REFUSED: ${(e as Error).message}`);
    if (!out.startsWith("REFUSED")) { d.journal(`BREAKEVEN ${p.coin} ${p.side} ${p.id}: price crossed ${plan.at}, stop to ${where}: ${out}`); moved++; continue; }
    const failures = plan.failures + 1;
    if (failures > BACKOFF_MIN.length) { d.journal(`BREAKEVEN gave up on ${p.coin} ${p.side} ${p.id} after ${plan.failures} tries: ${out}`); continue; }
    const wait = BACKOFF_MIN[failures - 1]!;
    next[plan.id] = { ...plan, positionId: p.id, failures, nextTryAt: now + wait * MIN };
    d.journal(`BREAKEVEN move failed (attempt ${failures}) for ${p.coin} ${p.side} ${p.id}: ${out}; retry in ${wait}m`);
  }
  d.store.replace(next);
  return moved;
}
