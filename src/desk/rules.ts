// Firm rules per account and the account list. Figures come from src/journal/firms.ts (read from the firms' own pages on
// 14 Nov 2026). breakoutprop.com and propr.xyz were NOT reachable from the build sandbox on 3 Dec 2026, so they were not
// re-verified: re-check them before trusting a limit to the last dollar.
import { parseRungs } from "./confidence.ts";
import { readFileSync } from "node:fs";
import { BLEV, CAPS, DAILY_PCT, DD, RESET_OFFSET, TGT, firmCaps, type Plan } from "../journal/firms.ts";
import { FLOOR_PCT } from "../hyperliquid/ids.ts";
import type { AccountStatus, BrokerKind, DeskAccount, EvalRules, OwnLimits, Platform, Stage } from "./types.ts";

export const ACCOUNTS_PATH = "radar/desk-accounts.json";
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
  if (platform === "breakout") return breakoutProRules(stage);
  if (platform === "propr") return proprRules(plan, stage);
  // Your own account: no target and no firm limit. Its floor is yours (src/hyperliquid/floor.ts) and replaces these figures.
  return { ...proprRules(plan, stage), targetPct: null, maxDdPct: FLOOR_PCT.default, dailyLossPct: FLOOR_PCT.default, source: "The owner's floor (Exchange keys page). Leverage and position caps are the ones set for Propr." };
}

export interface DeskConfig {
  accounts: DeskAccount[];
  proprEvalPrices: Record<string, number | null>;
  payoutSplitPct: number;
  /** Propr accounts come from its API (src/desk/propr-accounts.ts) when fromApi; policy overrides the defaults. */
  propr: { fromApi: boolean; policy: Partial<DeskAccount["policy"]>; /** Per account id: its own limits. */ own?: Record<string, OwnLimits> };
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
  const status = statusOf(r, w("status"));
  return { id, label: str(r.label, w("label")), platform, broker, plan, size: num(r.size, w("size")), stage, rules: rulesFor(platform, plan, stage), policy, status, enabled: status === "active", ...(lastRead ? { lastRead } : {}) };
}

/** "active" (the desk sizes setups for it) or "breached" (kept for its history: no setups, no sizing, left out of the
 * routine's profiles). Absent: active, unless an older file says `"enabled": false`. */
function statusOf(r: Record<string, unknown>, what: string): AccountStatus {
  if (r.status === undefined) return r.enabled === false ? "breached" : "active";
  return r.status === "active" || r.status === "breached" ? r.status : fail(`${what} must be active or breached, got ${JSON.stringify(r.status)}`);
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

/** propr.accounts: { "<desk account id>": { floorBufferPct?, probation?, _note? } }. A name that is not one of these is an
 * error: a typo must not leave an account on limits the owner thinks he changed. */
function ownOf(raw: unknown): Record<string, OwnLimits> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) fail("propr.accounts must be an object of account ids");
  const out: Record<string, OwnLimits> = {};
  for (const [id, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!/^propr-[a-z0-9]{1,8}$/.test(id)) fail(`propr.accounts: ${id} is not a desk account id (propr-<last 8 of its id>, lower case)`);
    if (!v || typeof v !== "object" || Array.isArray(v)) fail(`propr.accounts.${id} must be an object`);
    const own: OwnLimits = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if (k === "_note") continue;
      if (k === "floorBufferPct") own.floorBufferPct = typeof x === "number" && x >= 0 && x <= 10 ? x : fail(`propr.accounts.${id}.floorBufferPct must be a number from 0 to 10`);
      else if (k === "probation") own.probation = typeof x === "boolean" ? x : fail(`propr.accounts.${id}.probation must be true or false`);
      else fail(`propr.accounts.${id}: ${k} is not a limit an account can set for itself`);
    }
    out[id] = own;
  }
  return out;
}

/** Read radar/desk-accounts.json, the one account list; throws on any bad field or duplicate id. */
export function loadDeskConfig(path = ACCOUNTS_PATH): DeskConfig {
  return parseDeskConfig(readFileSync(path, "utf8"));
}

/** The account list from its text (the watch reads it from the repo, the desk from disk). */
export function parseDeskConfig(text: string): DeskConfig {
  const j = JSON.parse(text) as Record<string, unknown>;
  const fromApi = (j.propr as Record<string, unknown> | undefined)?.fromApi === true;
  // Empty is fine while Propr's API supplies the accounts; with neither the desk would have nothing to size for.
  if (!Array.isArray(j.accounts) || (!j.accounts.length && !fromApi)) fail("accounts must be a non-empty array (or empty with propr.fromApi on)");
  const profiles = (j.profiles && typeof j.profiles === "object" ? j.profiles : {}) as Record<string, RiskProfile>;
  const accounts = (j.accounts as unknown[]).map((a) => parseAccount(a, profiles));
  const ids = new Set<string>();
  for (const a of accounts) {
    if (ids.has(a.id)) fail(`duplicate id ${a.id}`);
    ids.add(a.id);
  }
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
  if (accounts.some((a) => a.platform === "propr") && pr.fromApi === true) fail("propr.fromApi is on: remove the Propr entries from accounts, the API lists them");
  return { accounts, proprEvalPrices: prices, payoutSplitPct: split, propr: { fromApi: pr.fromApi === true, policy, ...(pr.accounts !== undefined ? { own: ownOf(pr.accounts) } : {}) } };
}

export const loadAccounts = (path = ACCOUNTS_PATH): DeskAccount[] => loadDeskConfig(path).accounts;

/** The accounts setups and sizing may use: status active (and not disabled since, e.g. dropped by Propr's API). */
export const activeAccounts = (accounts: DeskAccount[]): DeskAccount[] => accounts.filter((a) => a.enabled);
