// Firm rules and the journal's shapes. Breakout and Propr both run 1-Step evaluations: 3% daily loss from the
// day-start balance, a static floor under the starting balance, a profit target. Figures read from each firm's own
// pages on 14 Nov 2026; Breakout's leverage is fixed per coin, Propr's is picked per coin up to its cap.

export type AcctId = "breakout" | "propr";
export type Plan = "classic" | "pro" | "turbo";
export type Side = "long" | "short";
export type Status = "planned" | "open" | "closed" | "cancelled" | "blocked";

export const ACCTS: AcctId[] = ["propr", "breakout"];
export const NAME: Record<AcctId, string> = { breakout: "Breakout", propr: "Propr" };
export const PLANS: Record<Plan, string> = { classic: "Classic", pro: "Pro", turbo: "Turbo" };
/** Static floor, % under the starting balance. */
export const DD: Record<Plan, number> = { classic: 6, pro: 5, turbo: 3 };
/** Profit target to pass, %. */
export const TGT: Record<Plan, number> = { classic: 10, pro: 12, turbo: 9 };
/** Daily loss limit, % of the balance at the firm's reset. */
export const DAILY_PCT = 3;
/** Daily reset after 00:00 UTC, in ms (Breakout resets at 00:30 UTC). */
export const RESET_OFFSET: Record<AcctId, number> = { breakout: 30 * 60_000, propr: 0 };
/** Fee per side, % of notional, used for the P&L estimate when the firm's own figure isn't given. */
export const FEE: Record<AcctId, number> = { breakout: 0.08, propr: 0.09 };
/** The same for any platform the desk trades. Hyperliquid: a taker in and out, 0.045% each. */
export const PLATFORM_FEE = { ...FEE, hyperliquid: 0.09 };
export const DAY = 86_400_000;

export type Account = {
  size: number;
  plan: Plan;
  split: number;
  stage: "eval" | "passed" | "funded";
  since: string | null;
  /** The firm's own rules for this account, in % of its size, when they differ from the plan's usual ones. Null or
   * missing = the plan's default (TGT, DD, DAILY_PCT). */
  target_pct?: number | null;
  floor_pct?: number | null;
  daily_pct?: number | null;
};

/** The rules an account runs under: what was set for it, else its plan's defaults. */
export function rulesOf(a: Pick<Account, "plan" | "target_pct" | "floor_pct" | "daily_pct">): { tgt: number; dd: number; daily: number } {
  const plan: Plan = DD[a.plan] ? a.plan : "classic";
  const own = (x: number | null | undefined, fallback: number) => (typeof x === "number" && Number.isFinite(x) && x > 0 ? x : fallback);
  return { tgt: own(a.target_pct, TGT[plan]), dd: own(a.floor_pct, DD[plan]), daily: own(a.daily_pct, DAILY_PCT) };
}
export const ACCOUNT_DEFAULT: Record<AcctId, Account> = {
  breakout: { size: 10_000, plan: "pro", split: 80, stage: "passed", since: null },
  propr: { size: 10_000, plan: "classic", split: 80, stage: "eval", since: null },
};

/** Risk tier: majors take the account's full cap, established alts 0.7 of it, everything else 0.5. */
const TIER: Record<string, number> = { BTC: 0.5, ETH: 0.5, SOL: 0.5, XRP: 0.35, BNB: 0.35, DOGE: 0.35, LINK: 0.35, AVAX: 0.35, SUI: 0.35, AAVE: 0.35 };
export const tierOf = (pair: string) => (TIER[pair] ?? 0.25) / 0.5;
export const MAJORS = ["BTC", "ETH", "SOL"];

/** Breakout's fixed leverage per coin. */
export const BLEV: Record<string, number> = {
  BTC: 10, ETH: 5, SOL: 5, XRP: 5, BNB: 5, DOGE: 5, LINK: 5, AVAX: 5, SUI: 5, AAVE: 5, TAO: 5, ASTER: 5, ADA: 5, APT: 5, ARB: 5, BCH: 5, CRV: 5, DOT: 5,
  ETC: 5, FIL: 5, HBAR: 5, INJ: 5, LDO: 5, LTC: 5, OP: 5, TRUMP: 5, TRX: 5, UNI: 5,
  HYPE: 3, ZEC: 3, XPL: 3, ENA: 3, NEAR: 3, ONDO: 3, PENGU: 3, PEPE: 3, PUMP: 3, SHIB: 3, WLD: 3, LIT: 2, LIGHTER: 2,
};
/** Leverage and position-size caps per coin (Propr's caps on the smaller coins are estimates). */
export const CAPS: Record<string, { b_cap: number | null; p_lev: number; p_cap: number }> = {
  BTC: { b_cap: 1_000_000, p_lev: 10, p_cap: 1_000_000 },
  ETH: { b_cap: 1_000_000, p_lev: 10, p_cap: 1_000_000 },
  SOL: { b_cap: 500_000, p_lev: 10, p_cap: 150_000 },
  HYPE: { b_cap: 200_000, p_lev: 2, p_cap: 150_000 },
  ZEC: { b_cap: 100_000, p_lev: 2, p_cap: 150_000 },
  XPL: { b_cap: 50_000, p_lev: 2, p_cap: 50_000 },
  LIT: { b_cap: 25_000, p_lev: 2, p_cap: 50_000 },
};
const OTHER = { b_cap: null, p_lev: 2, p_cap: 50_000 };

/** The firm's leverage cap and position-size cap for a coin. `proprLive` is Propr's own /leverage-limits answer when read. */
export function firmCaps(acct: AcctId, pair: string, proprLive?: { defaultMax: number; overrides: Record<string, number> } | null) {
  const c = CAPS[pair] ?? OTHER;
  if (acct === "propr") {
    const live = proprLive ? (proprLive.overrides[pair] ?? proprLive.defaultMax) : null;
    return { lev: live && live > 0 ? Math.min(live, 10) : c.p_lev, capUsd: c.p_cap as number | null };
  }
  return { lev: BLEV[pair] ?? 2, capUsd: c.b_cap };
}
