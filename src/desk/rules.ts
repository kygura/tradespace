// Firm rules per account and the account list. Figures come from src/journal/firms.ts (read from the firms' own pages on
// 14 Nov 2026). breakoutprop.com and propr.xyz were NOT reachable from the build sandbox on 3 Dec 2026, so they were not
// re-verified: re-check them before trusting a limit to the last dollar.
import { parseRungs } from "./confidence.ts";
import { readFileSync } from "node:fs";
import { BLEV, CAPS, DAILY_PCT, DD, RESET_OFFSET, TGT, firmCaps, type Plan } from "../journal/firms.ts";
import type { BrokerKind, DeskAccount, EvalRules, Platform, Stage } from "./types.ts";

export const ACCOUNTS_PATH = "radar/desk-accounts.json";
/** Accounts with no API (Breakout), listed by hand only when the owner says so. Propr accounts never go here. */
export const MANUAL_ACCOUNTS_PATH = "radar/manual-accounts.json";
const planOf = (p: string): Plan => (p in DD ? (p as Plan) : "classic");

/** Breakout 1-Step Pro: static floor, daily limit on equity from the 00:30 UTC balance, fixed leverage per coin. */
export function breakoutProRules(stage: Stage = "eval"): EvalRules {
  const maxPositionUsdByCoin: Record<string, number> = {};
  for (const [c, v] of Object.entries(CAPS)) if (v.b_cap != null) maxPositionUsdByCoin[c] = v.b_cap;
  return {
    targetPct: stage === "eval" ? TGT.pro : null,
    maxDdPct: DD.pro,
    ddType: "static",
    dailyLossPct: DAILY_PCT,
    resetOffsetMin: RESET_OFFSET.breakout / 60_000,
    leverage: { mode: "fixed", byCoin: { ...BLEV }, default: firmCaps("breakout", "?").lev },
    maxPositionUsdByCoin,
    minTradingDays: 0,
    consistencyPct: null,
    source: `Verified 3 Dec 2026 on breakoutprop.com (home, /how-it-works, /pricing): Pro 1-Step 12% target, 5% static max drawdown, 3% daily loss recalculated at 00:30 UTC, equity-based; auto-upgrade to funded on hitting the target even with positions open; same two limits once funded. No consistency rule, minimum trading days, time limit, news or weekend restriction; hedging across separate accounts banned. Payouts on demand 24/7, $50 minimum after split, USDC on Ethereum (ERC-20), balance resets on request; split 80% (90% add-on; owner is on 80%). Funded capital capped at $200K across all Breakout accounts. Leverage up to 10x (BTC, S&P, Nasdaq), up to 5x most others; per-coin table from firms.ts. Breakout has no API: orders are placed by hand.`,
  };
}

/** Propr 1-Step evaluation for a plan (classic | pro | turbo): leverage is chosen per position up to the coin's cap. */
export function proprRules(plan: string = "classic", stage: Stage = "eval"): EvalRules {
  const p = planOf(plan);
  const byCoin: Record<string, number> = {};
  for (const c of Object.keys(CAPS)) byCoin[c] = firmCaps("propr", c).lev;
  const maxPositionUsdByCoin: Record<string, number> = {};
  for (const [c, v] of Object.entries(CAPS)) maxPositionUsdByCoin[c] = v.p_cap;
  return {
    targetPct: stage === "eval" ? TGT[p] : null,
    maxDdPct: DD[p],
    ddType: "static",
    dailyLossPct: DAILY_PCT,
    resetOffsetMin: RESET_OFFSET.propr / 60_000,
    leverage: { mode: "chosen", byCoin, default: firmCaps("propr", "?").lev },
    maxPositionUsdByCoin,
    minTradingDays: 0,
    consistencyPct: null,
    source: `Verified 3 Dec 2026 on propr.xyz/rules (rulebook v1.0) and /facts: 1-Step daily loss 3% of the 00:00 UTC start-of-day balance, equity-based, no grace; static floor (Classic 6%, Pro 5%, Turbo 3%) measured on equity, open positions included, targets Classic 10%, Pro 12%, Turbo 9%; target counts equity; no time limit. Pro is what Propr sells as Explorer 1-Step Pro (the owner's 10K, bought 7 Dec 2026: 12% target, 5% static drawdown on equity, 3% daily from the closed balance, no time limit). Funded: same limits, 80% split, on-demand USDC payouts ($20 min, within 24h), all positions closed first, full sweep resets balance. Leverage chosen up to BTC/ETH/SOL 10x, other crypto 2x. Banned: opposite hedging across Propr accounts or against outside venues (correlated assets included), account cycling, multi-account use from one household/IP by different people. Aggregate caps per trader: challenge accounts $200K of account value, funded accounts $300K of balance (rulebook section 17).`,
  };
}

export function rulesFor(platform: Platform, plan: string, stage: Stage): EvalRules {
  return platform === "breakout" ? breakoutProRules(stage) : proprRules(plan, stage);
}

export interface DeskConfig {
  /** The active hand-listed accounts (radar/manual-accounts.json). Propr accounts are added from its API at run time. */
  accounts: DeskAccount[];
  /** Every hand-listed account with its status, breached ones included (for the public account list). */
  manual: ManualEntry[];
  profiles: Record<string, RiskProfile>;
  proprEvalPrices: Record<string, number | null>;
  payoutSplitPct: number;
  /** Propr accounts come from its API (src/desk/propr-accounts.ts) when fromApi; policy overrides the defaults. */
  propr: { fromApi: boolean; policy: Partial<DeskAccount["policy"]> };
}

const fail = (m: string): never => {
  throw new Error(`desk-accounts: ${m}`);
};
const num = (v: unknown, what: string, min = 0): number => (typeof v === "number" && Number.isFinite(v) && v > min ? v : fail(`${what} must be a number > ${min}, got ${JSON.stringify(v)}`));
const str = (v: unknown, what: string): string => (typeof v === "string" && v.trim() ? v : fail(`${what} must be a non-empty string`));

/** A named risk profile (desk-accounts.json "profiles"): defaults an account takes with `"profile": "<name>"`. Fields an
 * account sets itself win. Profiles are data, not code paths: Breakout evals, Propr evals and funded accounts all run
 * the same desk with different numbers. */
export type RiskProfile = Record<string, unknown> & { policy?: Record<string, unknown> };

/** An account with its profile's defaults filled in (policy merged field by field). Throws on an unknown profile. */
export function withProfile(raw: unknown, profiles: Record<string, RiskProfile> = {}): Record<string, unknown> {
  const r = (raw ?? {}) as Record<string, unknown>;
  if (r.profile === undefined) return r;
  const name = str(r.profile, `${String(r.id ?? "?")}.profile`);
  const p = profiles[name] ?? fail(`${String(r.id ?? "?")}.profile: no profile "${name}" (have ${Object.keys(profiles).join(", ") || "none"})`);
  const { policy: pPolicy, description: _d, ...pRest } = p;
  return { ...pRest, ...r, policy: { ...(pPolicy ?? {}), ...((r.policy ?? {}) as Record<string, unknown>) } };
}

/** Validate one raw account object into a DeskAccount (rules derived from platform and plan). */
export function parseAccount(raw0: unknown, profiles: Record<string, RiskProfile> = {}): DeskAccount {
  const r = withProfile(raw0, profiles);
  const id = str(r.id, "id");
  const w = (s: string) => `${id}.${s}`;
  const platform = r.platform === "breakout" || r.platform === "propr" ? r.platform : fail(`${w("platform")} must be breakout or propr`);
  const broker: BrokerKind = r.broker === "manual" || r.broker === "propr" ? r.broker : fail(`${w("broker")} must be manual or propr`);
  if (platform === "breakout" && broker !== "manual") fail(`${w("broker")}: Breakout has no API, broker must be manual`);
  const stage: Stage = r.stage === "eval" || r.stage === "funded" ? r.stage : fail(`${w("stage")} must be eval or funded`);
  const p = (r.policy ?? {}) as Record<string, unknown>;
  const policy = {
    riskPctPerTrade: num(p.riskPctPerTrade, w("policy.riskPctPerTrade")),
    maxOpenTrades: num(p.maxOpenTrades, w("policy.maxOpenTrades")),
    bufferPct: num(p.bufferPct, w("policy.bufferPct"), -1),
    minRR: num(p.minRR, w("policy.minRR")),
    protectNearTargetPct: num(p.protectNearTargetPct, w("policy.protectNearTargetPct"), -1),
    ...(p.riskRungs === undefined ? {} : { riskRungs: rungsOf(p.riskRungs, w("policy.riskRungs")) }),
    ...(p.eventBlackout === undefined ? {} : { eventBlackout: p.eventBlackout === true ? true : p.eventBlackout === false ? false : fail(`${w("policy.eventBlackout")} must be true or false`) }),
  };
  if (policy.riskPctPerTrade > 2) fail(`${w("policy.riskPctPerTrade")} ${policy.riskPctPerTrade}% is too high for a prop account (eval or funded: the same daily limit and floor apply)`);
  const plan = str(r.plan, w("plan"));
  const lastRead = parseLastRead(r.lastRead, w("lastRead"));
  return { id, label: str(r.label, w("label")), platform, broker, plan, size: num(r.size, w("size")), stage, rules: rulesFor(platform, plan, stage), policy, enabled: r.enabled !== false, ...(lastRead ? { lastRead } : {}) };
}

/** Five fractions in (0, 1], R1..R5, not decreasing. */
function rungsOf(raw: unknown, what: string): number[] {
  const v = Array.isArray(raw) ? raw.join(",") : typeof raw === "string" ? raw : "";
  return parseRungs(v) ?? fail(`${what} must be five fractions in (0, 1], R1 to R5, not decreasing (for example [0.5, 0.75, 1, 1, 1])`);
}

/** `lastRead` as the owner copied it from the firm's dashboard: balance, equity (defaults to balance), the day-start
 * balance the firm's daily limit is measured from (defaults to balance) and when it was read. Absent: none. */
export function parseLastRead(raw: unknown, what = "lastRead"): DeskAccount["lastRead"] | undefined {
  if (raw == null) return undefined;
  const r = raw as Record<string, unknown>;
  const balance = num(r.balance, `${what}.balance`);
  const readAt = str(r.readAt, `${what}.readAt`);
  if (!Number.isFinite(Date.parse(readAt))) fail(`${what}.readAt must be a date, got ${JSON.stringify(readAt)}`);
  const equity = r.equity == null ? balance : num(r.equity, `${what}.equity`);
  const dayStartBalance = r.dayStartBalance == null ? balance : num(r.dayStartBalance, `${what}.dayStartBalance`);
  return { balance, equity, dayStartBalance, readAt: new Date(Date.parse(readAt)).toISOString() };
}

export type ManualStatus = "active" | "breached";
export interface ManualEntry {
  id: string;
  label: string;
  platform: Platform;
  size: number;
  status: ManualStatus;
  breachedAt: string | null;
}

/** radar/manual-accounts.json: every hand-listed account, active or breached. A missing file is an empty list. Throws
 * on a bad entry, a duplicate id, or a Propr entry while Propr accounts come from the API. */
export function loadManual(path: string, profiles: Record<string, RiskProfile>, proprFromApi: boolean): { active: DeskAccount[]; entries: ManualEntry[] } {
  let j: Record<string, unknown>;
  try {
    j = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { active: [], entries: [] };
    throw new Error(`desk-accounts: ${path}: ${(e as Error).message}`);
  }
  if (!Array.isArray(j.accounts)) fail(`${path}: accounts must be an array (empty when there are none)`);
  const active: DeskAccount[] = [];
  const entries: ManualEntry[] = [];
  const ids = new Set<string>();
  for (const raw of j.accounts as unknown[]) {
    const a = parseAccount(raw, profiles);
    if (ids.has(a.id)) fail(`duplicate id ${a.id}`);
    ids.add(a.id);
    if (a.platform === "propr" && proprFromApi) fail(`${a.id}: Propr accounts come from Propr's API (propr.fromApi), not from ${path}`);
    const r = raw as Record<string, unknown>;
    const status: ManualStatus = r.status === undefined || r.status === "active" ? "active" : r.status === "breached" ? "breached" : fail(`${a.id}.status must be active or breached`);
    entries.push({ id: a.id, label: a.label, platform: a.platform, size: a.size, status, breachedAt: typeof r.breachedAt === "string" ? r.breachedAt : null });
    if (status === "active" && a.enabled) active.push(a);
  }
  return { active, entries };
}

/** Read the desk settings (radar/desk-accounts.json) and the active hand-listed accounts (radar/manual-accounts.json,
 * or MANUAL_ACCOUNTS_PATH). Propr accounts are added at run time from Propr's API, never from a file. Throws on any bad
 * field or duplicate id; no accounts at all is fine. */
export function loadDeskConfig(path = ACCOUNTS_PATH, manualPath = process.env.MANUAL_ACCOUNTS_PATH?.trim() || MANUAL_ACCOUNTS_PATH): DeskConfig {
  const j = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  if (j.accounts !== undefined) fail(`accounts are not listed in ${path}: Propr comes from its API, hand-listed accounts go in ${MANUAL_ACCOUNTS_PATH}`);
  const profiles = (j.profiles && typeof j.profiles === "object" ? j.profiles : {}) as Record<string, RiskProfile>;
  const prices: Record<string, number | null> = {};
  for (const [k, v] of Object.entries((j.proprEvalPrices ?? {}) as Record<string, unknown>)) prices[k] = typeof v === "number" && v > 0 ? v : null;
  const split = j.payoutSplitPct === undefined ? 80 : num(j.payoutSplitPct, "payoutSplitPct");
  const pr = (j.propr ?? {}) as Record<string, unknown>;
  const pp = (pr.policy ?? {}) as Record<string, unknown>;
  const policy: Partial<DeskAccount["policy"]> = {};
  for (const key of ["riskPctPerTrade", "maxOpenTrades", "bufferPct", "minRR", "protectNearTargetPct"] as const) if (pp[key] !== undefined) policy[key] = num(pp[key], `propr.policy.${key}`, key === "bufferPct" || key === "protectNearTargetPct" ? -1 : 0);
  if (pp.eventBlackout !== undefined) policy.eventBlackout = pp.eventBlackout === true;
  if (pp.riskRungs !== undefined) policy.riskRungs = rungsOf(pp.riskRungs, "propr.policy.riskRungs");
  if ((policy.riskPctPerTrade ?? 0) > 2) fail(`propr.policy.riskPctPerTrade ${policy.riskPctPerTrade}% is too high for an evaluation`);
  const fromApi = pr.fromApi === true;
  const manual = loadManual(manualPath, profiles, fromApi);
  return { accounts: manual.active, manual: manual.entries, profiles, proprEvalPrices: prices, payoutSplitPct: split, propr: { fromApi, policy } };
}

export const loadAccounts = (path = ACCOUNTS_PATH): DeskAccount[] => loadDeskConfig(path).accounts;
