// Chase entries, ported from propr-desk (agent/src/chase.ts) for the desk's ticket model. A chase goes WITH the thesis
// (the BIAS for the coin) while a volatility window is open: the ticket's limit sits at the touch (the mid, slipPct through
// it), and every poll the runner re-prices it to the new touch (withdraw, then a fresh entry through the execution engine
// that skips the level anchoring, but keeps every check and the sizing), until it fills, price runs maxPct from the first
// chase price, or maxMin passes. Then it ends with a journal line and a soft "chase" wake for the decider.
//
// What a chase withdraws is only what it placed itself: a hand-listed account's ledger ticket (cancelled by id), a Propr
// account's own orders (cancelled one by one by order id, the entry first; never every order on the symbol). If the
// entry cannot be cancelled it has probably filled: the chase ends and leaves the stop and the targets alone. In dry mode
// nothing is placed, so a chase is proposed once and the re-pricing is described in its warning, not run.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { roundPx } from "../exec/guards.ts";
import { ENTRY_THROUGH_MID_PCT, throughMidPct } from "../engine/checks.ts";
import type { StopAtCluster } from "../gates.ts";
import type { AccountState, Intent, Side } from "./types.ts";
import type { Timeframe } from "../timeframe.ts";

const MIN = 60_000;

export interface ChaseCfg { slipPct: number; maxPct: number; maxMin: number }
export const DEFAULT_CHASE: ChaseCfg = { slipPct: 0.05, maxPct: 0.4, maxMin: 20 };

type Env = Record<string, string | undefined>;
export function chaseConfig(env: Env, parseTf: (s: string) => number | null): ChaseCfg {
  const n = (k: string, d: number, lo: number, hi: number) => { const v = Number(env[k]?.trim()); return env[k]?.trim() && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d; };
  const tf = env.DESK_CHASE_MAX_TIME?.trim() ? parseTf(env.DESK_CHASE_MAX_TIME) : null;
  // The limit sits at the touch, never further through the mid than the engine allows (entry_distance): a larger setting is held to that.
  return { slipPct: n("DESK_CHASE_SLIP_PCT", DEFAULT_CHASE.slipPct, 0, ENTRY_THROUGH_MID_PCT), maxPct: n("DESK_CHASE_MAX_PCT", DEFAULT_CHASE.maxPct, 0.05, 3), maxMin: tf != null ? Math.min(240, Math.max(5, tf)) : DEFAULT_CHASE.maxMin };
}

/** The chase limit: the mid, slipPct through it on the marketable side. */
export const chasePrice = (side: Side, mid: number, slipPct: number) => +(mid * (1 + (side === "long" ? 1 : -1) * (slipPct / 100))).toPrecision(6);

/** The limit price a chase sends: the touch (the mid, slipPct through it), at most the engine's tolerance through the mid, and
 * rounded to the venue's tick the way the engine rounds it, stepping back toward the mid when the rounding would carry it over. */
export function chaseEntry(side: Side, mid: number, slipPct: number, szDecimals: number): number {
  let slip = Math.min(slipPct, ENTRY_THROUGH_MID_PCT);
  for (let k = 0; k < 40; k++) {
    const px = roundPx(chasePrice(side, mid, slip), szDecimals);
    if (throughMidPct(side, px, mid) <= ENTRY_THROUGH_MID_PCT + 1e-9) return px;
    slip *= 0.8;
  }
  return roundPx(mid, szDecimals);
}

export interface ChaseJob { id: string;
  /** How many times it has been re-priced: each re-price's orders carry it in their ids (Intent.idSalt). */
  n?: number; coin: string; side: Side; stop: number; targets: number[]; reason: string; /** why the stop belongs at its cluster, for each re-price */ stopAtCluster?: StopAtCluster; /** the chart the stop is drawn on, for each re-price's stop check */ timeframe?: Timeframe; /** what the first entry rested on (OpenIn.origin): a re-price goes out on the same */ origin?: "setup" | "conjecture"; firstPx: number; startedAt: number; ticketIds: string[]; px: number;
  /** A Propr account's own orders for this chase (entry first), by desk account id. */
  orders?: Array<{ accountId: string; orderIds: string[] }> }
export interface ChaseStore { all(): ChaseJob[]; add(j: ChaseJob): void; remove(id: string): void }

export function chaseStore(file: string | null): ChaseStore {
  let jobs: ChaseJob[] = [];
  try { if (file && existsSync(file)) { const raw = JSON.parse(readFileSync(file, "utf8")); if (Array.isArray(raw)) jobs = raw as ChaseJob[]; } } catch {}
  const save = () => { try { if (file) writeFileSync(file, JSON.stringify(jobs)); } catch (e) { console.error("could not save chases:", (e as Error).message); } };
  return { all: () => [...jobs], add(j) { jobs = [...jobs.filter((x) => x.id !== j.id), j]; save(); }, remove(id) { jobs = jobs.filter((x) => x.id !== id); save(); } };
}

export type ChaseStep =
  | { kind: "filled"; job: ChaseJob; positionId: string }
  | { kind: "gone"; job: ChaseJob }
  | { kind: "end"; job: ChaseJob; why: string }
  | { kind: "reprice"; job: ChaseJob; to: number }
  | { kind: "hold"; job: ChaseJob };

/** Pure: what one job does this poll. */
export function chaseStep(j: ChaseJob, states: AccountState[], mids: Record<string, number | undefined>, now: number, c: ChaseCfg): ChaseStep {
  const pos = states.flatMap((s) => s.positions).find((p) => p.ticketId && j.ticketIds.includes(p.ticketId));
  if (pos) return { kind: "filled", job: j, positionId: pos.id };
  const live = states.flatMap((s) => s.pending).filter((t) => j.ticketIds.includes(t.id) && t.status === "sent");
  if (!live.length && !j.orders?.some((o) => o.orderIds.length)) return { kind: "gone", job: j };
  const mid = mids[j.coin];
  if (!mid) return { kind: "hold", job: j };
  const ran = j.side === "long" ? mid >= j.firstPx * (1 + c.maxPct / 100) : mid <= j.firstPx * (1 - c.maxPct / 100);
  if (ran) return { kind: "end", job: j, why: `price ${mid} ran ${c.maxPct}% from the first chase price ${j.firstPx}` };
  if (now - j.startedAt >= c.maxMin * MIN) return { kind: "end", job: j, why: `${c.maxMin} minutes passed` };
  const to = chasePrice(j.side, mid, c.slipPct);
  return Math.abs(to - j.px) / to >= Math.max(c.slipPct, 0.02) / 100 ? { kind: "reprice", job: j, to } : { kind: "hold", job: j };
}

export interface ChaseDeps {
  store: ChaseStore;
  cfg: ChaseCfg;
  cancel: (ticketId: string, reason: string) => Promise<string>;
  /** Withdraw the job's own Propr orders by id (entry first). `ok: false`: the entry could not be cancelled. */
  cancelOrders?: (j: ChaseJob, reason: string) => Promise<{ ok: boolean; note: string }>;
  /** A fresh entry at `entry` on the job's accounts; returns the new ticket ids and the Propr orders it placed. */
  repropose: (j: ChaseJob, entry: number) => Promise<{ ticketIds: string[]; orders: Array<{ accountId: string; orderIds: string[] }> }>;
  journal: (line: string) => void;
  /** A soft wake for the decider (the chase ended without a fill). */
  wake: (key: string, reason: string, coin: string) => void;
  now: () => number;
}

export async function runChases(d: ChaseDeps, states: AccountState[], mids: Record<string, number | undefined>): Promise<void> {
  for (const j of d.store.all()) {
    const s = chaseStep(j, states, mids, d.now(), d.cfg);
    const tag = `${j.coin} ${j.side} SL ${j.stop}`;
    if (s.kind === "filled") { d.store.remove(j.id); d.journal(`CHASE FILLED ${tag}: position ${s.positionId}`); continue; }
    if (s.kind === "gone") { d.store.remove(j.id); d.journal(`CHASE ended ${tag}: the ticket is gone and no position came of it`); continue; }
    if (s.kind === "end") {
      d.store.remove(j.id);
      for (const id of j.ticketIds) await d.cancel(id, `chase ended: ${s.why}`).catch(() => "");
      const gone = j.orders?.length && d.cancelOrders ? await d.cancelOrders(j, `chase ended: ${s.why}`).catch((e) => ({ ok: false, note: (e as Error).message })) : null;
      if (gone) d.journal(`CHASE orders ${gone.ok ? "withdrawn" : "NOT all withdrawn"} ${tag}: ${gone.note}`);
      d.journal(`CHASE ABANDONED ${tag}: ${s.why}; the thesis entry is unfilled`);
      d.wake(`chase:${j.id}`, `chase ended (${s.why}): ${j.coin} ${j.side}, thesis entry unfilled`, j.coin);
      continue;
    }
    if (s.kind === "reprice") {
      for (const id of j.ticketIds) await d.cancel(id, `chase re-price to ${s.to}`).catch(() => "");
      if (j.orders?.length) {
        const gone = d.cancelOrders ? await d.cancelOrders(j, `chase re-price to ${s.to}`).catch((e) => ({ ok: false, note: (e as Error).message })) : { ok: false, note: "no way to cancel orders here" };
        if (!gone.ok) {
          // The entry could not be withdrawn: it has most likely filled. The stop and the targets are left exactly as placed.
          d.store.remove(j.id);
          d.journal(`CHASE ended ${tag}: the entry order could not be withdrawn (${gone.note}); it may have filled, its stop and targets are left as placed`);
          d.wake(`chase:${j.id}`, `chase ended (entry not withdrawable, may have filled): ${j.coin} ${j.side}`, j.coin);
          continue;
        }
      }
      const re = await d.repropose(j, s.to).catch(() => ({ ticketIds: [] as string[], orders: [] as NonNullable<ChaseJob["orders"]> }));
      const ids = re.ticketIds;
      if (!ids.length && !re.orders.length) { d.store.remove(j.id); d.journal(`CHASE ended ${tag}: the re-priced entry at ${s.to} was refused`); d.wake(`chase:${j.id}`, `chase ended (re-price refused): ${j.coin} ${j.side}`, j.coin); continue; }
      d.store.add({ ...j, n: (j.n ?? 0) + 1, ticketIds: ids, px: s.to, ...(re.orders.length ? { orders: re.orders } : { orders: undefined }) });
      d.journal(`CHASE re-priced ${tag}: ${j.px} -> ${s.to} (mid ${mids[j.coin]})`);
    }
  }
}

export type CancelIntent = Extract<Intent, { kind: "cancel" }>;
