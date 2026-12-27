// Plan before button: a written plan (coin, side, ladder, stop, target) is checked here before it can become a journal
// trade. The calm checks come first (a stop, risk under `planRiskPct`, the day's possible loss inside the own day stop
// and the firm's daily limit, no cooldown), then the gate's own reasons for that account. Pure: the app passes the
// journal's rows and stats, the cooldown and the time.
import { liquidationPrice } from "../desk/risk.ts";
import { ACCOUNT_DEFAULT, FEE, NAME, firmCaps, type AcctId, type Side } from "./firms.ts";
import { gateCheck, type GateResult, type ProprLive, type RegimeFit, type Row, type Stats } from "./engine.ts";
import type { Limits } from "./limits.ts";
import { blendedTarget, cleanLadder, cleanTargets, planMath, stopValid, targetBlocks, type PlanMath, type PlanTarget, type Rung } from "./plan-math.ts";
import { cooldownBlocks, type CooldownView } from "./cooldown.ts";
import { ACCT_ROOM_EPS, parseNum } from "./util.ts";
import { thesisFit, type Thesis, type ThesisFit } from "./thesis.ts";
import type { PlanResearch, PlanResearchStatus } from "../research/types.ts";

/** `thesis`: how the plan sits against his own thesis for the coin. Advice only: never in `blocks`, never changes `ok`. */
export type PlanChecks = { math: PlanMath | null; blocks: string[]; ok: boolean; gate: GateResult | null; thesis: ThesisFit; limit: PlanLimit | null; fees: PlanFees | null };

/** Where this size meets the first of the account's limits, the open trades at their stops counted in. */
export type PlanLimit = { price: number; by: "today" | "floor" | "liquidation"; /** The stop is on the far side of it. */ beyond: boolean };
/** At the account's own rate, on the whole size: getting in at the average entry and out at the stop. */
export type PlanFees = { pct: number; entryUsd: number; exitUsd: number };

/** The price at which a loss of `room` is reached, or the estimated liquidation at `leverage`, whichever comes first. */
export function limitPrice(p: Pick<PlanInput, "side" | "stop">, m: Pick<PlanMath, "avgEntry" | "totalSize">, room: { today: number; floor: number }, leverage: number | null): PlanLimit | null {
  const s = p.side === "short" ? -1 : 1;
  const at = (usd: number) => m.avgEntry - (s * Math.max(0, usd)) / m.totalSize;
  const all: Array<Omit<PlanLimit, "beyond">> = [{ price: at(room.today), by: "today" }, { price: at(room.floor), by: "floor" }];
  if (leverage != null && leverage > 0) all.push({ price: liquidationPrice(p.side, m.avgEntry, leverage), by: "liquidation" });
  const first = all.filter((x) => Number.isFinite(x.price)).sort((a, b) => s * (b.price - a.price))[0];
  // Under zero there is no price: a long this small can't reach it.
  if (!first || first.price <= 0) return null;
  return { ...first, beyond: p.stop != null && s * (first.price - p.stop) > first.price * 1e-9 };
}

export type PlanInput = { account: AcctId; pair: string; side: Side; ladder: Rung[]; stop: number | null; target: number | null; leverage?: number | null } & Targets;

/** `target` is the first one reached. Absent on a plan with that one target for the whole position. */
/** Plans written together for several accounts share `group`. */
export type Targets = { group?: string; targets?: PlanTarget[] | null; restByHand?: boolean };

export type Plan = Targets & {
  id: string;
  created: string;
  account: AcctId;
  pair: string;
  side: Side;
  ladder: Rung[];
  stop: number | null;
  target: number | null;
  note: string;
  status: "draft" | "placed" | "refused";
  trade_id: string | null;
  /** The checks as they stood when the plan was saved or last placed. */
  checks: PlanChecks;
  /** Claude's research of this plan (src/research/plan.ts): advice only, once per plan. */
  research: PlanResearch | null;
  research_status: PlanResearchStatus;
  /** Why the last attempt failed (status "failed"), else null. */
  research_error: string | null;
  /** Attempts started (at most 2: the first and one retry). */
  research_attempts: number;
  /** When the current or last attempt started (ISO); a "running" one older than 6 minutes counts as failed. */
  research_started: string | null;
  /** When a running attempt counts as failed, when that is not 6 minutes after its start (the routine takes longer). */
  research_until?: string | null;
};

/** The research fields of a plan that has none yet. */
export const NO_RESEARCH = { research: null, research_status: "none", research_error: null, research_attempts: 0, research_started: null } as const satisfies Pick<Plan, "research" | "research_status" | "research_error" | "research_attempts" | "research_started">;

const STATUSES: readonly PlanResearchStatus[] = ["none", "running", "done", "failed"];

/** Stored plans with the research fields filled in (older plans have none). */
export function normalizePlans(raw: unknown): Plan[] {
  if (!Array.isArray(raw)) return [];
  return (raw as Array<Partial<Plan> | null>).filter((p): p is Partial<Plan> => !!p && typeof p === "object").map((p) => {
    const research = p.research && typeof p.research === "object" ? p.research : null;
    let status: PlanResearchStatus = STATUSES.includes(p.research_status as PlanResearchStatus) ? p.research_status! : "none";
    if (status === "done" && !research) status = "none";
    return {
      ...(p as Plan),
      research,
      research_status: status,
      research_error: typeof p.research_error === "string" ? p.research_error : null,
      research_attempts: typeof p.research_attempts === "number" && p.research_attempts >= 0 ? Math.floor(p.research_attempts) : status === "none" ? 0 : 1,
      research_started: typeof p.research_started === "string" ? p.research_started : null,
    };
  });
}

const fx = (x: number, d = 2) => x.toFixed(d).replace(/\.?0+$/, "");

const numOrNull = (v: unknown) => {
  if (v == null || v === "") return null;
  const x = parseNum(v);
  return Number.isFinite(x) ? x : null;
};

/** A plan from a request body; anything unusable comes back empty or null, for the checks to name. */
export function parsePlanInput(b: Record<string, unknown>): PlanInput {
  const ladder = cleanLadder(Array.isArray(b.ladder) ? b.ladder.map((r) => ({ price: numOrNull((r as Rung | null)?.price), size: numOrNull((r as Rung | null)?.size) })) : []);
  const side = b.side === "short" ? "short" : "long";
  const targets = cleanTargets(Array.isArray(b.targets) ? b.targets.map((r) => ({ price: numOrNull((r as PlanTarget | null)?.price), share: numOrNull((r as PlanTarget | null)?.share) })) : [], side);
  return {
    account: b.account === "breakout" ? "breakout" : "propr",
    pair: String(b.pair ?? "").toUpperCase().replace(/[^A-Z0-9]/g, ""),
    side,
    ladder,
    stop: numOrNull(b.stop),
    target: targets[0]?.price ?? numOrNull(b.target),
    ...(targets.length ? { targets, restByHand: b.restByHand === true } : {}),
  };
}

export type PlanCtx = { rows: Row[]; stats: Stats; G: Limits; now: number; regime: RegimeFit | null; propr: ProprLive | null; cooldown: CooldownView; theses?: Thesis[] };

/** The calm checks, then the gate's reasons for the plan's account. `ok` = no blocks. The thesis line is advice. */
export function checkPlan(p: PlanInput, ctx: PlanCtx): PlanChecks {
  const { stats, G, now } = ctx;
  const st = stats[p.account];
  const size = st?.size ?? ACCOUNT_DEFAULT[p.account].size;
  const ownDayRoomUsd = (st.own_day_room / 100) * size;
  const math = planMath({ side: p.side, ladder: p.ladder, stop: p.stop, target: p.target, targets: p.targets }, { account: size, dayRoomUsd: Math.min(st.daily_room_usd, ownDayRoomUsd), ddRoomUsd: st.floor_room_usd });
  const blocks: string[] = [];
  if (!p.pair) blocks.push("No coin. Name the coin first.");
  if (!math) blocks.push("No entries. Add at least one price and size to the ladder.");
  const hasStop = stopValid(p.side, p.ladder, p.stop);
  if (p.stop == null || !Number.isFinite(p.stop)) blocks.push("No stop. Write one before this can be placed.");
  else if (math && !hasStop) blocks.push(`The stop is on the wrong side of the entries for a ${p.side}.`);
  blocks.push(...targetBlocks(p.side, p.ladder, p.targets ?? [], p.restByHand === true));
  if (math?.lossPct != null && math.lossPct > G.planRiskPct + 1e-9) blocks.push(`Risk ${fx(math.lossPct)}% is over your ${G.planRiskPct}% per-trade cap.`);
  if (math?.lossUsd != null) {
    // Same wording as the gate's, so the two collapse into one line.
    if (math.lossUsd > ownDayRoomUsd + ACCT_ROOM_EPS) blocks.push(`Its stop would take your day past −${G.dayLossPct}%.`);
    if (math.lossUsd > st.daily_room_usd + ACCT_ROOM_EPS) blocks.push(`Its stop would break ${NAME[p.account]}'s daily loss limit ($${Math.round(Math.max(0, st.daily_room_usd)).toLocaleString("en-US")} left).`);
  }
  if (p.pair) blocks.push(...cooldownBlocks(ctx.cooldown, p.pair, now));
  let gate: GateResult | null = null;
  if (math && p.pair) {
    gate = gateCheck(
      { account: p.account, pair: p.pair, side: p.side, entry: math.avgEntry, stop: p.stop, target: blendedTarget(math.avgEntry, p.targets, p.target), risk_pct: math.lossPct, leverage: p.leverage ?? null },
      { rows: ctx.rows, stats, G, now, regime: ctx.regime, propr: ctx.propr },
    );
    // The stop is already named above; the gate's own stop line would only repeat it.
    const stopLine = (r: string) => r.startsWith("No stop.") || r.startsWith("The stop is on the wrong side");
    blocks.push(...gate.per[p.account].blocks.filter((r) => !(stopLine(r) && blocks.some(stopLine))));
  }
  const lev = p.account === "breakout" ? firmCaps("breakout", p.pair).lev : (gate?.per.propr.setLev ?? null);
  const limit = math ? limitPrice(p, math, { today: Math.min(st.daily_room_usd, ownDayRoomUsd), floor: st.floor_room_usd }, lev) : null;
  if (limit?.beyond && limit.by === "liquidation" && hasStop) blocks.push(`The stop is past the estimated liquidation at ${fx(limit.price, limit.price < 1 ? 6 : 2)}${lev ? `, at ${fx(lev, 1)}x` : ""}. A smaller size or a closer stop fixes it.`);
  const fee = FEE[p.account];
  const fees = math ? { pct: fee, entryUsd: (math.notional * fee) / 100, exitUsd: (math.totalSize * (hasStop ? p.stop! : math.avgEntry) * fee) / 100 } : null;
  const uniq = [...new Set(blocks)];
  return { math, limit, fees, blocks: uniq, ok: uniq.length === 0, gate, thesis: thesisFit(ctx.theses ?? [], p.pair, p.side, now) };
}
