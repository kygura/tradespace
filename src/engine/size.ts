// Size one intent for one account. Pure: the account's figures, its profile and the intent in, a Sizing out.
//
// Reused, not copied: sizeRungs / worstCaseLoss (orders/sizing.ts, the kernel the executor and the agent API share),
// roundPx / riskBase (exec/guards.ts), givenRungs (core/risk.ts), qtyDecimals / rrSizeScale (desk/risk.ts), riskCap
// (journal/engine.ts), rrScale (journal/limits.ts), tierOf / firmCaps (journal/firms.ts).
//
// How the paths are merged: every path that sets a risk budget or a notional ceiling contributes a candidate in
// dollars and the smallest wins; the winner is named in the result. Multipliers that only ever shrink the trade (the
// desk's and the journal's R:R ramps, a read's riskScale) all apply, the smaller ramp first.
import { givenRungs } from "../core/risk.ts";
import { qtyDecimals, rrSizeScale } from "../desk/risk.ts";
import { riskBase, roundPx } from "../exec/guards.ts";
import { DD, firmCaps, tierOf } from "../journal/firms.ts";
import { riskCap } from "../journal/engine.ts";
import { rrScale as journalRrScale } from "../journal/limits.ts";
import { sizeRungs, worstCaseLoss } from "../orders/sizing.ts";
import { buffersOf, dailyFloor, drawdownFloor, openRiskUsd, sameSideRiskUsd } from "./room.ts";
import { tightest, wonBy, type Candidate } from "./tight.ts";
import type { AccountSnapshot, EntryLeg, Intent, RiskProfile, Sizing } from "./types.ts";

const r2 = (v: number) => Math.round(v * 100) / 100;
const usd = (v: number) => `$${r2(v)}`;

/** The firm's leverage cap for a coin: Propr's live answer when the snapshot has it, else the firm table. */
export const firmLeverageOf = (a: AccountSnapshot, coin: string) => firmCaps(a.firm, coin, a.firmLeverage ?? null).lev;

/** The firm's position-size cap for a coin, USD: the profile's own table first, else the firm table; null = none. */
export const positionCapOf = (a: AccountSnapshot, p: RiskProfile, coin: string): number | null => p.firm.maxPositionUsdByCoin?.[coin] ?? firmCaps(a.firm, coin).capUsd;

/** Fee per side as a fraction: the largest any path assumes. */
export const feeRateOf = (p: RiskProfile) => Math.max(p.firm.feePct, p.exec?.feePct ?? 0, p.api?.feePct ?? 0) / 100;

/** The raw rungs of an intent: its ladder, else its entry (a market entry fills at the mid). Null when there are none. */
export function rawLegs(i: Intent): EntryLeg[] | null {
  if (i.ladder?.length) return i.ladder;
  const px = i.orderType === "market" ? i.market?.mid : (i.entry ?? i.market?.mid);
  return px != null ? [{ price: px, weight: 1 }] : null;
}

const refused = (i: Intent, reason: string): Sizing => ({
  ok: false, reason, legs: [], qty: 0, avgEntry: 0, stop: i.stop, targets: i.targets, notionalUsd: 0, riskUsd: 0, riskWithFeesUsd: 0, worstLossUsd: 0,
  budgetUsd: 0, budgetSource: "", budgetCandidates: [], rrScale: 0, rr: 0, sizedBy: "risk", ceilingUsd: null, ceilingSource: null, leverage: 0, setLeverage: 0, riskPct: 0, shrink: null, warnings: [],
});

/** The dollar risk each source allows for this trade before any R:R ramp or riskScale. */
export function riskCandidates(a: AccountSnapshot, p: RiskProfile, coin: string, i?: Pick<Intent, "riskCap">): Candidate[] {
  const base = riskBase(a);
  const c: Candidate[] = [];
  // A cap the caller asked for: one more limit, so it can only lower the size. The same cap applies to every account.
  if (i?.riskCap?.pct != null) c.push({ source: "requested %", value: (base * i.riskCap.pct) / 100 });
  if (i?.riskCap?.usd != null) c.push({ source: "requested $", value: i.riskCap.usd });
  if (p.desk) c.push({ source: "desk", value: (a.balance * p.desk.riskPct) / 100 });
  if (p.exec) c.push({ source: "exec", value: (base * p.exec.riskPct) / 100 });
  if (p.api) c.push({ source: "api", value: (base * p.api.maxRiskPct) / 100 });
  if (p.journal) {
    const halved = Math.min(a.balance, a.equity) <= a.startBalance * 0.96;
    c.push({ source: "journal", value: (a.startBalance * riskCap(p.journal, a.firm, coin, halved)) / 100 });
    c.push({ source: "journal plan", value: (a.startBalance * p.journal.planRiskPct) / 100 });
  }
  if (p.guard) c.push({ source: "guard", value: guardCap(a, p.guard, coin) });
  return c;
}

/** The most the live guard lets one trade risk (judge() in src/guard/propr-guard.ts), without its tolerance. */
function guardCap(a: AccountSnapshot, g: NonNullable<RiskProfile["guard"]>, coin: string): number {
  const start = a.guard?.start ?? a.startBalance;
  const floorPct = a.guard?.floorPct ?? Math.min(...Object.values(DD));
  const cap = (g.riskPct / 100) * start * tierOf(coin);
  return g.roomLosses == null ? cap : Math.min(cap, Math.max(0, a.balance - (a.guard?.floorUsd ?? start * (1 - floorPct / 100))) / g.roomLosses);
}

/** The notional (USD) each source lets the whole entry reach. */
export function ceilingCandidates(a: AccountSnapshot, p: RiskProfile, i: Intent): Candidate[] {
  const c: Candidate[] = [];
  const cap = firmLeverageOf(a, i.coin);
  c.push({ source: "firm leverage", value: cap * a.equity });
  if (p.exec) c.push({ source: "exec", value: p.exec.maxLeverage * a.equity });
  if (p.api) c.push({ source: "api", value: p.api.maxLeverage * a.equity });
  if (i.regimeMaxLeverage != null && i.regimeMaxLeverage > 0) c.push({ source: "regime", value: i.regimeMaxLeverage * a.equity });
  if (i.maxLeverage != null) c.push({ source: "requested leverage", value: i.maxLeverage * a.equity });
  if (i.maxQty != null) {
    const legs = rawLegs(i) ?? [];
    const w = legs.reduce((t, l) => t + l.weight, 0);
    // A hair over, so that rounding down to the size step gives the size that was asked for and not one step less.
    if (w > 0) c.push({ source: "requested size", value: i.maxQty * (legs.reduce((t, l) => t + roundPx(l.price, i.market?.szDecimals ?? qtyDecimals(i.coin, l.price)) * l.weight, 0) / w) * (1 + 1e-9) });
  }
  if (p.desk) {
    // margin of every open position (and every resting ticket of a hand-listed account) at its coin's cap leaves what is free for the next one;
    // a position held at less than the cap locks more, so the firm's own figure wins when it is higher
    const used = Math.max(a.lockedMarginUsd ?? 0, a.positions.reduce((t, x) => t + (x.qty * x.entry) / Math.max(1, firmLeverageOf(a, x.coin)), 0)) + (a.pendingMarginUsd ?? 0);
    c.push({ source: "desk free margin", value: Math.max(0, a.equity - used) * cap });
  }
  const pc = positionCapOf(a, p, i.coin);
  if (pc != null) {
    const held = a.positions.filter((x) => x.coin === i.coin).reduce((t, x) => t + x.qty * x.entry, 0);
    c.push({ source: "firm position cap", value: Math.max(0, pc - held) });
  }
  return c;
}

export function sizeIntent(i: Intent, a: AccountSnapshot, p: RiskProfile): Sizing {
  const raw = rawLegs(i);
  if (!raw) return refused(i, "no entry price: give entry or ladder (a market entry needs market.mid)");
  if (raw.some((l) => !(l.price > 0) || !(l.weight > 0))) return refused(i, "rungs need positive prices and weights");
  if (!(i.stop > 0)) return refused(i, "the stop must be a positive price");
  if (!(a.equity > 0) || !(a.balance > 0) || !(a.startBalance > 0)) return refused(i, "account figures unreadable");
  const cap = i.riskCap;
  if (cap && ((cap.pct != null && !(cap.pct > 0)) || (cap.usd != null && !(cap.usd > 0)))) return refused(i, "riskCap needs a positive pct and/or usd");
  if (i.maxLeverage != null && !(i.maxLeverage > 0)) return refused(i, "maxLeverage must be positive");

  if (i.maxQty != null && !(i.maxQty > 0)) return refused(i, "maxQty must be positive");

  const long = i.side === "long";
  const avgRaw = raw.reduce((t, l) => t + l.price * l.weight, 0) / raw.reduce((t, l) => t + l.weight, 0);
  const sz = i.market?.szDecimals ?? qtyDecimals(i.coin, avgRaw);
  const { prices, weights } = givenRungs(raw, sz);
  const stop = roundPx(i.stop, sz);
  const targets = i.targets.map((t) => roundPx(t, sz));
  if (prices.some((px) => (long ? px <= stop : px >= stop))) return refused(i, `the stop ${stop} is not beyond every rung for a ${i.side}`);

  const f = feeRateOf(p);
  const wsum = weights.reduce((t, w) => t + w, 0);
  const avg = prices.reduce((t, px, k) => t + px * weights[k]!, 0) / wsum;
  const perUnit = Math.abs(avg - stop) + f * (avg + stop);
  const worstFill = long ? Math.max(...prices) : Math.min(...prices);

  // R:R three ways, the lowest is the one the checks use: fees in to the first target from the average entry (desk),
  // the mean over the targets from the average entry (journal), from the worst fill (executor).
  let rr = 0;
  let scale = 1;
  const warnings: string[] = [];
  if (targets.length) {
    const rrFee = (Math.abs(targets[0]! - avg) - f * (avg + targets[0]!)) / perUnit;
    const rrMean = targets.reduce((t, x) => t + Math.abs(x - avg) / Math.abs(avg - stop), 0) / targets.length;
    const rrWorst = Math.abs(targets[0]! - worstFill) / Math.abs(worstFill - stop);
    rr = Math.min(rrFee, rrMean, rrWorst);
    if (!(rrFee > 0)) return { ...refused(i, `R:R ${rrFee.toFixed(2)}: no reward after fees to the first target`), rr: r2(rr), targets, stop };
    const d = p.desk ? rrSizeScale(rrFee, p.desk.minRR) : 1;
    const j = p.journal ? journalRrScale(rrMean, p.journal) : 1;
    scale = Math.min(d, j);
    if (scale < 1) warnings.push(`size ${Math.round(scale * 100)}% at R:R ${rr.toFixed(2)} (desk ramp ${Math.round(d * 100)}%, journal ramp ${Math.round(j * 100)}%)`);
  }

  // Risk budget: the tightest source, then the shrink-only multipliers.
  const cands = riskCandidates(a, p, i.coin, i);
  const tb = tightest("min", cands);
  if (!tb) return refused(i, "no risk limit in the profile");
  const read = i.riskScale != null && i.riskScale > 0 ? Math.min(1, i.riskScale) : 1;
  if (read < 1) warnings.push(`riskScale ${read} from the read`);
  let budget = tb.value * scale * read;
  let budgetSource = tb.source;
  if (a.targetEquity != null && p.desk && rr > 0) {
    const toTarget = Math.max(0, a.targetEquity - a.equity);
    if (toTarget > 0 && toTarget <= (a.startBalance * p.desk.protectNearTargetPct) / 100 && toTarget / rr < budget) {
      budget = toTarget / rr;
      budgetSource = "desk near target";
      warnings.push(`near target (${usd(toTarget)} left): risk cut to ${usd(budget)}`);
    }
  }

  // Notional ceiling: the tightest source.
  const tc = tightest("min", ceilingCandidates(a, p, i));
  const ceilingUsd = tc ? tc.value : undefined;
  const sizeAt = (b: number) => sizeRungs({ prices, stop, budgetUsd: b, szDecimals: sz, ceilingUsd, weights });
  const feeRisk = (qtys: number[]) => qtys.reduce((t, q, k) => t + q * (Math.abs(prices[k]! - stop) + f * (prices[k]! + stop)), 0);
  // The size is held to the budget with round-trip fees in (the desk's measure): scale down once if over, by the fee
  // share of the rounded size's own risk (scaling by the budget alone can land over it again when rounding took a lot).
  const build = (b: number) => {
    let z = sizeAt(b);
    const fr = feeRisk(z.qtys);
    if (fr > b && fr > 0 && z.riskUsd > 0) z = sizeAt((b * z.riskUsd) / fr);
    return z;
  };
  let sized = build(budget);

  // Room: when the worst case would eat into a floor (daily or drawdown, buffer kept) or the open-risk cap, shrink the
  // size to fit instead of refusing. A shrink below the minimum order is then refused by min_order_size.
  const slip = Math.max(p.exec?.stopSlipFactor ?? 1, 1);
  const worstOf = (z: typeof sized) => worstCaseLoss(z.riskUsd, z.notionalUsd, { stopSlipFactor: slip, feePct: f * 100 });
  const others = openRiskUsd(a) + a.pendingRiskUsd;
  const sameSide = sameSideRiskUsd(a, i.side);
  let shrink: Sizing["shrink"] = null;
  if (Number.isFinite(others) && sized.riskUsd > 0) {
    const { dBuf, fBuf } = buffersOf(a, p);
    const df = dailyFloor(a, p);
    const ff = drawdownFloor(a, p);
    const fromRisk = sized.riskUsd;
    for (let it = 0; it < 6; it++) {
      const w = worstOf(sized);
      const lims: Array<{ by: string; k: number }> = [];
      if (w > 0) {
        lims.push({ by: `daily floor ${usd(df.usd)} (${df.source})`, k: (a.equity - others - df.usd - (dBuf?.value ?? 0)) / w });
        lims.push({ by: `drawdown floor ${usd(ff.usd)} (${ff.source})`, k: (a.equity - others - ff.usd - (fBuf?.value ?? 0)) / w });
      }
      if (p.journal) lims.push({ by: `open-risk cap ${usd((p.journal.openRisk / 100) * a.startBalance)} (journal)`, k: ((p.journal.openRisk / 100) * a.startBalance - others) / sized.riskUsd });
      if (p.journal) lims.push({ by: `same-direction cap ${usd((p.journal.sameSideRisk / 100) * a.startBalance)} (journal)`, k: ((p.journal.sameSideRisk / 100) * a.startBalance - sameSide) / sized.riskUsd });
      const bind = lims.reduce((m, x) => (x.k < m.k ? x : m), { by: "", k: Infinity });
      if (!(bind.k < 1 - 1e-9)) break;
      shrink ??= { by: bind.by, fromRiskUsd: r2(fromRisk), toRiskUsd: 0 };
      shrink.by = bind.by;
      budget = Math.max(0, budget * bind.k * 0.9995);
      sized = build(budget);
      if (!(sized.riskUsd > 0)) break;
    }
    if (shrink) {
      shrink.toRiskUsd = r2(sized.riskUsd);
      warnings.push(`size cut from ${usd(shrink.fromRiskUsd)} to ${usd(shrink.toRiskUsd)} at the stop to fit the room under the ${shrink.by}`);
    }
  }
  const riskWithFees = feeRisk(sized.qtys);

  const capped = sized.sizedBy !== "risk";
  const sizedBy: Sizing["sizedBy"] = capped ? (tc?.source === "firm position cap" ? "position_cap" : "ceiling") : "risk";
  if (capped && tc) warnings.push(`size limited by the ${wonBy(tc, usd)} notional ceiling`);

  const legs = prices.map((px, k) => ({ price: px, qty: sized.qtys[k]!, notionalUsd: r2(sized.qtys[k]! * px), riskUsd: r2(sized.qtys[k]! * Math.abs(px - stop)) }));
  const zero = legs.some((l) => !(l.qty > 0));
  const qty = sized.qty;
  const notional = sized.notionalUsd;
  const worst = worstOf(sized);
  const avgFilled = qty > 0 ? prices.reduce((t, px, k) => t + px * sized.qtys[k]!, 0) / sized.qtys.reduce((t, q) => t + q, 0) : avg;
  const lev = notional / a.equity;
  const firmLev = firmLeverageOf(a, i.coin);
  const base = riskBase(a);
  return {
    ok: qty > 0 && !zero,
    ...(qty > 0 && !zero ? {} : { reason: shrink ? `size shrunk to fit the room under the ${shrink.by} rounds to zero` : "size rounds to zero on at least one rung (stop too wide for the budget, or a rung's share too small)" }),
    legs,
    qty,
    avgEntry: roundPx(avgFilled, sz),
    stop,
    targets,
    notionalUsd: r2(notional),
    riskUsd: r2(sized.riskUsd),
    riskWithFeesUsd: r2(riskWithFees),
    worstLossUsd: r2(worst),
    budgetUsd: r2(budget),
    budgetSource: shrink ? `room (${shrink.by})` : budgetSource,
    budgetCandidates: cands.map((x) => ({ source: x.source, value: r2(x.value) })),
    rrScale: scale,
    rr: r2(rr),
    sizedBy,
    ceilingUsd: tc ? r2(tc.value) : null,
    ceilingSource: tc?.source ?? null,
    leverage: r2(lev),
    setLeverage: p.firm.leverageMode === "fixed" ? firmLev : Math.max(1, Math.min(Math.floor(firmLev), Math.ceil(lev))),
    riskPct: Math.round((sized.riskUsd / base) * 100 * 1000) / 1000,
    shrink,
    warnings,
  };
}
