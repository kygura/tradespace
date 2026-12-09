// The setup gate: deterministic checks every planned setup passes before the hourly brief, Live Trading Read or the
// desk may show or use it. Pure, no I/O.
//
// Rules (his, 9 Dec 2026: "These kinda things can't happen"):
// 1. Reward:risk to TP1 after fees is at least MIN_RR, on every account the setup is sized for, at the full fill AND at
//    every partial fill of the ladder (rung 1 alone, rungs 1-2, ...): a ladder that only half fills must still pay 2:1.
// 2. One live plan per asset: a setup from an older plan is superseded as soon as a newer plan covers the same asset.
// 3. Expired setups, setups without a target or with the stop on the wrong side are never live.
import { FEE, type AcctId } from "../journal/firms.ts";

/** The floor no setup may go under, whatever a plan, an env var or a setup's own min_rr says. */
export const MIN_RR = 2;

export type Side = "long" | "short";

export interface AccountSize {
  /** Desk account id (radar/desk-accounts.json). */
  id: string;
  platform: AcctId;
  /** Quantity per rung, same order as the setup's entries. */
  qty: number[];
  unit: string;
  /** Stated risk at the stop with every rung filled, fees in (checked against the computed one). */
  riskUsd: number;
}

export interface PlanSetup {
  id: string;
  asset: string;
  side: Side;
  name: string;
  /** Limit entries, nearest to the price first (the fill order). */
  entries: number[];
  stop: number;
  targets: number[];
  expiresAt: string;
  invalidation: string;
  note: string;
  /** Where each figure came from and when it was read. */
  src: string;
  accounts: AccountSize[];
  /** Stated R:R to TP1 after fees at the full fill (lowest across accounts); the gate recomputes it. */
  rr: number;
}

export interface Plan {
  id: string;
  /** When the plan was published (ISO UTC); the newest plan per asset wins. */
  publishedAt: string;
  doc: string;
  setups: PlanSetup[];
}

export interface Registry {
  plans: Plan[];
}

const r2 = (x: number) => Math.round(x * 100) / 100;
const feeOf = (p: AcctId) => FEE[p] / 100;

/** qty-weighted average of the first `n` rungs. */
export function avgEntry(entries: number[], qty: number[], n = entries.length): number {
  let w = 0, t = 0;
  for (let i = 0; i < n; i++) {
    w += qty[i]!;
    t += entries[i]! * qty[i]!;
  }
  return t / w;
}

/** Reward:risk to `tp` from `entry` after round-trip fees at `feeRate` (a fraction, 0.0008 = 0.08% per side). Same maths
 * as the desk sizer (src/desk/risk.ts sizeOpen). */
export function rrAfterFees(side: Side, entry: number, stop: number, tp: number, feeRate: number): number {
  const perUnit = Math.abs(entry - stop) + feeRate * (entry + stop);
  const reward = (side === "short" ? entry - tp : tp - entry) - feeRate * (entry + tp);
  return reward / perUnit;
}

/** Risk at the stop in USD, fees in, for the filled rungs. */
export function riskUsd(side: Side, entries: number[], qty: number[], stop: number, feeRate: number): number {
  let t = 0;
  for (let i = 0; i < entries.length; i++) t += (Math.abs(entries[i]! - stop) + feeRate * (entries[i]! + stop)) * qty[i]!;
  return t;
}

export interface AccountCheck {
  id: string;
  /** R:R at the full fill. */
  full: number;
  /** Lowest R:R over every partial fill (rung 1 alone, rungs 1-2, ..., all). */
  worst: number;
  worstAt: number;
  riskUsd: number;
}

export interface SetupCheck {
  id: string;
  asset: string;
  ok: boolean;
  /** Lowest full-fill R:R across accounts (what the page shows). */
  rr: number;
  /** Lowest R:R across accounts and partial fills. */
  worst: number;
  accounts: AccountCheck[];
  reasons: string[];
}

/** Every rule a single setup must pass at `now` (ms). */
export function checkSetup(s: PlanSetup, now: number, minRR = MIN_RR): SetupCheck {
  const reasons: string[] = [];
  const bar = Math.max(MIN_RR, minRR);
  const short = s.side === "short";
  const tp1 = s.targets[0];
  if (!s.entries.length) reasons.push("no entries");
  if (tp1 == null) reasons.push("no target: R:R cannot be checked");
  if (!s.accounts.length) reasons.push("not sized for any account");
  if (!(Date.parse(s.expiresAt) > now)) reasons.push(`expired at ${s.expiresAt}`);
  for (const e of s.entries) if (short ? e >= s.stop : e <= s.stop) reasons.push(`entry ${e} is beyond the stop ${s.stop}`);
  for (const t of s.targets) for (const e of s.entries) if (short ? t >= e : t <= e) reasons.push(`target ${t} is on the wrong side of entry ${e}`);
  // fill order: nearest rung to the price first, i.e. the lowest entry for a short, the highest for a long
  for (let i = 1; i < s.entries.length; i++) if (short ? s.entries[i]! <= s.entries[i - 1]! : s.entries[i]! >= s.entries[i - 1]!) reasons.push("entries must be listed in fill order (nearest first)");

  const accounts: AccountCheck[] = [];
  if (tp1 != null && s.entries.length) {
    for (const a of s.accounts) {
      if (a.qty.length !== s.entries.length || a.qty.some((q) => !(q > 0))) {
        reasons.push(`${a.id}: one positive quantity per entry is needed`);
        continue;
      }
      const f = feeOf(a.platform);
      let worst = Infinity, worstAt = 0;
      for (let n = 1; n <= s.entries.length; n++) {
        const rr = rrAfterFees(s.side, avgEntry(s.entries, a.qty, n), s.stop, tp1, f);
        if (rr < worst) [worst, worstAt] = [rr, n];
      }
      const full = rrAfterFees(s.side, avgEntry(s.entries, a.qty), s.stop, tp1, f);
      const risk = riskUsd(s.side, s.entries, a.qty, s.stop, f);
      accounts.push({ id: a.id, full: r2(full), worst: r2(worst), worstAt, riskUsd: r2(risk) });
      if (full < bar) reasons.push(`${a.id}: R:R ${full.toFixed(2)} to TP1 after fees, under ${bar}`);
      else if (worst < bar) reasons.push(`${a.id}: R:R ${worst.toFixed(2)} if only ${worstAt === 1 ? "rung 1 fills" : `rungs 1-${worstAt} fill`}, under ${bar}`);
      if (Math.abs(risk - a.riskUsd) > Math.max(1, risk * 0.03)) reasons.push(`${a.id}: stated risk $${a.riskUsd} but the sizes risk $${r2(risk)}`);
    }
  }
  const rr = accounts.length ? Math.min(...accounts.map((a) => a.full)) : 0;
  const worst = accounts.length ? Math.min(...accounts.map((a) => a.worst)) : 0;
  if (accounts.length && Math.abs(rr - s.rr) > 0.02) reasons.push(`stated R:R ${s.rr} but the gate computes ${rr}`);
  return { id: s.id, asset: s.asset, ok: reasons.length === 0, rr, worst, accounts, reasons };
}

export interface GateResult {
  /** Setups that may be shown and used, newest plan first. */
  live: (PlanSetup & { plan: string; check: SetupCheck })[];
  rejected: { id: string; plan: string; asset: string; reasons: string[]; rr: number; worst: number }[];
}

/** The whole registry at `now`: supersession first, then each remaining setup's own checks. */
export function gate(reg: Registry, now: number, minRR = MIN_RR): GateResult {
  const plans = [...reg.plans].sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt));
  const owner = new Map<string, string>(); // asset -> id of the newest plan that covers it
  const live: GateResult["live"] = [];
  const rejected: GateResult["rejected"] = [];
  const ids = new Set<string>();
  for (const p of plans) {
    const assets = new Set(p.setups.map((s) => s.asset.toUpperCase()));
    for (const a of assets) if (!owner.has(a)) owner.set(a, p.id);
    for (const s of p.setups) {
      const asset = s.asset.toUpperCase();
      if (ids.has(s.id)) {
        rejected.push({ id: s.id, plan: p.id, asset, reasons: ["duplicate setup id"], rr: 0, worst: 0 });
        continue;
      }
      ids.add(s.id);
      const check = checkSetup(s, now, minRR);
      const newer = owner.get(asset);
      if (newer !== p.id) rejected.push({ id: s.id, plan: p.id, asset, reasons: [`superseded by ${newer} (newer plan for ${asset})`, ...check.reasons], rr: check.rr, worst: check.worst });
      else if (check.ok) live.push({ ...s, plan: p.id, check });
      else rejected.push({ id: s.id, plan: p.id, asset, reasons: check.reasons, rr: check.rr, worst: check.worst });
    }
  }
  // the hedge ban: two live setups on one asset must point the same way
  for (const a of new Set(live.map((s) => s.asset.toUpperCase()))) {
    const sides = new Set(live.filter((s) => s.asset.toUpperCase() === a).map((s) => s.side));
    if (sides.size > 1) {
      for (const s of live.filter((x) => x.asset.toUpperCase() === a)) rejected.push({ id: s.id, plan: s.plan, asset: a, reasons: [`long and short both live on ${a}: hedge ban`], rr: s.check.rr, worst: s.check.worst });
      for (let i = live.length - 1; i >= 0; i--) if (live[i]!.asset.toUpperCase() === a) live.splice(i, 1);
    }
  }
  return { live, rejected };
}

/** Plain lines for a terminal or a log. */
export function describe(r: GateResult): string[] {
  const out: string[] = [];
  for (const s of r.live) out.push(`LIVE ${s.id} ${s.asset} ${s.side}: R:R ${s.check.rr} full fill, ${s.check.worst} worst partial (${s.check.accounts.map((a) => `${a.id} ${a.full}`).join(", ")})`);
  for (const s of r.rejected) out.push(`OUT  ${s.id} ${s.asset} (R:R ${s.rr}, worst partial ${s.worst}): ${s.reasons.join("; ")}`);
  return out;
}
