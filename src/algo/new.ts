// A new algo from an accepted decision: the engine has sized and checked the whole trade, and this is what the runner works.
import type { AcceptedDecision, Intent } from "../engine/types.ts";
import { DEFAULT_EXEC } from "../exec/config.ts";
import { decimalsOf } from "../engine/orders.ts";
import { newAlgoId, type Algo } from "./store.ts";

/** Propr publishes no minimum order: the one the rest of the desk uses. */
export const MIN_ORDER_USD = DEFAULT_EXEC.ladder.minRungUsd;

type Start = Pick<Algo, "accountId" | "proprId" | "coin" | "side" | "reduce" | "spec" | "qty" | "by" | "szDecimals"> & Partial<Pick<Algo, "intent" | "decision" | "approved" | "peak">>;
export const freshAlgo = (x: Start, now: number): Algo => ({
  ...x,
  id: newAlgoId(),
  filled: 0,
  cost: 0,
  status: x.spec.trigger || x.spec.trail ? "waiting" : "running",
  createdAt: now,
  startedAt: now,
  minUsd: MIN_ORDER_USD,
  n: 0,
  live: [],
  stops: [],
  sweeps: 0,
  issued: 0,
  owed: 0,
  owedBefore: 0,
  rejects: 0,
  nextAt: 0,
  lastSendAt: 0,
  lastFillAt: 0,
  folds: 0,
  odd: 0,
  note: "",
  rev: 0,
  updatedAt: now,
});

export function entryAlgo(d: AcceptedDecision, intent: Intent, o: { proprId: string; approved: boolean; by: Algo["by"]; now: number }): Algo {
  // The market facts are read again for every clip, and the account by then.
  const { algo, accounts: _a, ownerApproved: _o, ...rest } = intent;
  return freshAlgo(
    {
      accountId: d.accountId, proprId: o.proprId, coin: d.coin, side: d.side, reduce: false, spec: algo!, qty: d.qty, by: o.by, szDecimals: decimalsOf(d, intent), intent: rest,
      decision: { ...d, checks: [], warnings: [] }, ...(o.approved ? { approved: true as const } : {}),
    },
    o.now,
  );
}
