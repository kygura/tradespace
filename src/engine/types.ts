// The execution engine's contract. Pure data in, pure data out: no I/O, no env, no clock (callers pass `now`).
// One Intent (what the agent wants: no dollar size) is sized and checked per account against that account's own
// figures, firm rules and risk profile, and comes back as one Decision.
import type { AlgoSpec } from "../algo/plan.ts";
import type { StopAtCluster } from "../gates.ts";
import type { MarketRead } from "../market-read.ts";
import type { Timeframe } from "../timeframe.ts";
import type { Limits } from "../journal/limits.ts";
import type { OwnLimits } from "../desk/types.ts";
import type { AcctId, Plan } from "../journal/firms.ts";

export type Side = "long" | "short";
export type Firm = AcctId;
export type { Plan };
/** Where the account's figures come from: Propr's API, or a hand-kept ledger (Breakout has no API). */
export type AccountSource = "propr" | "manual";
/** dry: size and check, send nothing. approve: an accepted decision is proposed to the owner. auto: it is sent. */
export type AccountMode = "dry" | "approve" | "auto";

/** One entry rung. `weight` is its share of the size (a desk ladder's qtyFrac); equal weights = equal quantity. */
export type EntryLeg = { price: number; weight: number };

/** One order of a running algo (src/algo): the gateway sends it as a limit at `price` with this time in force, under ids that
 * depend only on the algo and the clip, and with its stop but no targets (the algo keeps those for the whole position). */
export interface ClipOrder {
  algo: string;
  n: number;
  tif: "GTX" | "GTC" | "IOC";
  price: number;
  /** The time in its ids: the algo's start, so all of its clips count as one entry of the day. */
  idAt: number;
}

/** What the agent loop wants done. No dollar size: the engine sizes it per account. */
export interface Intent {
  /** Caller's id for the idea, echoed nowhere in the maths. */
  id?: string;
  coin: string;
  side: Side;
  /** A single entry, or `ladder` for several rungs (ladder wins when both are given). */
  entry?: number;
  ladder?: EntryLeg[];
  /** "limit" (default): rungs rest. "market": the entry fills at the mid. */
  orderType?: "limit" | "market";
  /** Limit entries only: they go out post-only (GTX), so the venue refuses one that would fill at once. */
  postOnly?: true;
  stop: number;
  targets: number[];
  /** "owner": no take-profit on purpose, the owner decides when to sell (a daily or weekly bottom or top catch). The
   * size then comes from the stop alone. Without it an intent with no target is refused. */
  exit?: "owner" | "trail";
  reason: string;
  /** Why the stop belongs at the cluster it sits at. Without it an account on auto refuses such an entry. */
  stopAtCluster?: StopAtCluster;
  /** The owner approved this send by hand (set by approve.ts alone): a stop at a cluster is then a warning. */
  ownerApproved?: true;
  setup?: string;
  /** A read sizing the trade down (0..1); it only ever shrinks the risk. */
  riskScale?: number;
  /** A regime's leverage cap; it only ever lowers the notional ceiling. */
  regimeMaxLeverage?: number;
  /** Desk account ids to run on; absent = every active account. An empty list is an error, never "all". Cross-account
   * checks (hedge ban, one alt) still see every active account. */
  accounts?: string[];
  /** A requested cap on the risk per account, % of the lower of balance and equity and/or dollars. It only ever
   * lowers the size (the tightest limit wins and is named as the source); each account gets the same cap. */
  riskCap?: { pct?: number; usd?: number };
  /** A requested cap on leverage (notional over equity); it only ever lowers the notional ceiling. */
  maxLeverage?: number;
  /** The most coins the caller asked for; like the caps above it only ever lowers the size. */
  maxQty?: number;
  /** A market order's most slippage against the live book, %, checked when the owner approves it. */
  maxSlipPct?: number;
  /** What woke the idea and where it is wrong, for a manual ticket and the setups log (text only, never in the maths). */
  trigger?: string;
  invalidation?: string;
  /** The kind of setup and the hours the idea was given, for the setups log and its grading (text only). */
  setupType?: string;
  horizonH?: number;
  /** Minutes a manual ticket stays valid (default 60). */
  expiryMin?: number;
  /** When a limit entry stops being wanted (ms): the desk loop cancels it if it still rests then (expiry.ts). Absent:
   * `expiryMin` from the send. */
  restUntil?: number;
  /** A limit meant to wait far from price, with what cancels it (the setup's invalidation level): no distance cap. */
  rest?: boolean;
  /** Folded into the order ids and the ticket id, so a deliberate re-send of the same trade inside one id bucket (a
   * chase's re-price: its old order was withdrawn, price may be back where it was) is not mistaken for a repeat of the
   * withdrawn order. Absent for every other caller: their ids are the trade's alone. */
  idSalt?: string;
  /** Work it as an algo (src/algo): where an order would be sent, the algo is started for the whole size instead. */
  algo?: AlgoSpec;
  /** This is one clip of a running algo. */
  clip?: ClipOrder;
  /** The entry the scan saw, to measure how far the price has drifted since (exec's maxDriftAtr). */
  scanEntry?: number;
  /** The desk's read of the entry (confidence, rung, the level it sits at): carried onto a manual ticket and the setups
   * log, never in the maths. */
  quality?: { confidence?: number; rung?: number; level?: number };
  /** The chart the idea is read and its stop drawn on: the minimum stop distance is measured against this chart's ATR.
   * Absent: against the 1h ATR, and the decision says so. */
  timeframe?: Timeframe;
  /** Market facts the caller read. Checks that need one fail when it is missing. */
  market?: {
    mid?: number;
    /** 1h ATR(14). */
    atr1h?: number;
    /** ATR(14) on `timeframe`'s own candles, when the intent names one other than 1h. */
    atrTf?: number;
    /** A normal day's range: ATR(14) on closed 1d candles. Context for the stop (stop_vs_day_range), never a limit. */
    atr1d?: number;
    /** Venue quantity decimals; the desk's table is used when absent. */
    szDecimals?: number;
    /** A high-impact release's blackout text (src/desk/windows.ts), when one is open. */
    blackout?: string | null;
    /** Clusters, crowd and dated events around the coin now (src/market-read.ts); the engine reads it before every decision. */
    read?: MarketRead;
  };
}

export type PositionSnap = { coin: string; side: Side; qty: number; entry: number; mark: number; stop: number | null };

/** An account as the engine sees it. Every field is a plain number or list, read by the caller (an adapter). */
export interface AccountSnapshot {
  id: string;
  label?: string;
  source: AccountSource;
  firm: Firm;
  plan: Plan;
  /** Active accounts are sized; anything else is skipped with a reason (breached, dropped by the API, paused). */
  active: boolean;
  mode: AccountMode;
  /** Realised balance and equity (balance + open P&L). */
  balance: number;
  equity: number;
  /** Balance the challenge or funded account started at. */
  startBalance: number;
  /** Balance at the firm's last daily reset. */
  dayStartBalance: number;
  /** Balance at Monday 00:00 UTC (the journal's week stop). */
  weekStartBalance: number;
  /** For a trailing drawdown only. */
  highWater?: number;
  /** The firm's floors in dollars of equity when known (the account's own rules); the higher of this and the profile's wins. */
  floorUsd?: number;
  dailyFloorUsd?: number;
  /** Equity that passes the evaluation; null/absent when funded. */
  targetEquity?: number | null;
  positions: PositionSnap[];
  /** Coins with an entry order resting. */
  working: string[];
  /** The side of each resting entry, for the hedge ban: one that fills is an opposite position on another account. */
  resting?: Array<{ coin: string; side: Side; /** what it would lose at its stop if it filled */ riskUsd?: number }>;
  /** Entry tickets/orders sent and not yet filled (the desk counts them against max open trades). */
  pendingEntries: number;
  /** What resting entries would lose at their stops if they all filled. Infinity when one has no stop. */
  pendingRiskUsd: number;
  /** Margin the resting entry tickets of a hand-listed account would take if they all filled (the desk's free-margin
   * ceiling counts it; absent = 0). */
  pendingMarginUsd?: number;
  /** Margin the firm reports locked by isolated positions (Propr), hand-opened ones included; the free-margin ceiling uses
   * it when it is above the estimate from the positions. */
  lockedMarginUsd?: number;
  /** New entries on the account since the day reset; a whole ladder counts once. */
  entriesToday: number;
  /** The account as the guard measures it (Propr only): the starting balance and floor it uses, and the entries that count or could
   * still count today (filled, resting from any day, or a position first seen today). */
  guard?: { start: number; floorPct: number; /** The floor in dollars, when it is not simply floorPct under the start. */ floorUsd?: number; entriesToday: number; /** equity is past the halfway line and the guard has not noted it yet: its next tick starts probation */ probationDue: boolean };
  realisedPnlToday: number;
  /** Losing closes in the last 48h (the guard's own closes left out). */
  losses: Array<{ coin: string; at: number }>;
  /** Journal probation (equity fell halfway to the floor) lasts until this time (ms). */
  probationUntil?: number | null;
  /** The firm's live per-coin leverage caps when read (Propr /leverage-limits/effective); else the firm table. */
  firmLeverage?: { defaultMax: number; overrides: Record<string, number> };
}

/** Limits as the desk applies them (src/desk/risk.ts, src/desk/tools.ts GuardCfg). */
export interface DeskLimits {
  /** % of the current balance per trade. */
  riskPct: number;
  /** % of the starting balance kept between the worst case and a limit. */
  bufferPct: number;
  /** R:R from which a trade gets full size (smooth ramp under it). */
  minRR: number;
  protectNearTargetPct: number;
  eventBlackout: boolean;
  minStopAtr: number;
  maxStopPct: number;
  maxEntryAwayPct: number;
}

/** Limits as the scan executor applies them (src/exec/config.ts ExecConfig). */
export interface ExecLimits {
  /** % of the lower of balance and equity per trade. */
  riskPct: number;
  maxLeverage: number;
  minStopPct: number;
  maxStopPct: number;
  stopSlipFactor: number;
  feePct: number;
  dailyBufferPct: number;
  floorBufferPct: number;
  maxDriftAtr: number;
  minRungUsd: number;
  /** The executor's own copy of the firm's limits (defaults fit a Propr Classic account). */
  dailyLossPct: number;
  maxDrawdownPct: number;
}

/** Limits as the agent API applies them (src/core/risk.ts RiskConfig). */
export interface ApiLimits {
  /** Cap on risk per trade, % of the lower of balance and equity. */
  maxRiskPct: number;
  maxLeverage: number;
  ruleBufferPct: number;
  dailyLossPct: number;
  maxDrawdownPct: number;
  /** "HH:MM" local, or null for none. */
  sessionEnd: string | null;
  timeZone: string;
  minOrderUsd: number;
  feePct: number;
  /** Limit entries are preferred: a market entry is allowed but carries a note. */
  limitEntriesPreferred: boolean;
}

/** The firm's own rules for this account. */
export interface FirmRules {
  dailyLossPct: number;
  maxDdPct: number;
  ddType: "static" | "trailing";
  /** Fee per side, %. */
  feePct: number;
  /** "fixed": the firm sets the leverage (Breakout); "chosen": picked per position up to the cap (Propr). */
  leverageMode: "fixed" | "chosen";
  /** Per-position-size caps in USD by coin; the firm table (journal/firms.ts) when absent. */
  maxPositionUsdByCoin?: Record<string, number>;
}

/** Count and time locks. Every field is optional and OFF when undefined (its check passes with detail "off"); set one to
 * re-enable it. Total-risk limits (dollars of risk, floors, stops) are not here: they always apply. */
export interface OptionalLocks {
  maxOpenPositions?: number;
  maxEntriesPerDay?: number;
  /** Losing closes today. */
  maxLossesPerDay?: number;
  /** One alt (anything but a major) open at a time across the desk. */
  oneAlt?: boolean;
  /** Most rungs in one ladder. */
  maxRungs?: number;
  /** Minutes with no new entry after any loss. */
  cooldownMin?: number;
  /** Minutes with no re-entry on a coin after it lost. */
  coinCooldownMin?: number;
  /** Halt new entries once this share (0..1) of the daily limit is used. */
  dailyHaltShare?: number;
}

/**
 * A risk profile: the firm's rules plus the limits of every path that exists today. A block left out means that path's
 * limits are not applied. Where two blocks limit the same thing, the engine uses the tightest and names the winner.
 */
export interface RiskProfile {
  id: string;
  firm: FirmRules;
  desk?: DeskLimits;
  exec?: ExecLimits;
  api?: ApiLimits;
  /** The journal's own hard limits (src/journal/limits.ts). */
  journal?: Limits;
  /** False: the journal's day and week stops do not apply (the owner's own Hyperliquid account). Its other limits do. */
  lossStops?: false;
  /** The account's own values where it set them (src/desk/types.ts OwnLimits): they stand in for every path's. */
  own?: OwnLimits;
  /** Optional count and time locks, off by default. */
  locks?: OptionalLocks;
  /** Set while the account guard is live (PROPR_GUARD=live) on this account: its own caps (src/guard/propr-guard.ts), so the engine
   * opens nothing the guard would close. Its count and time limits come as `locks`. No account setting loosens them. */
  guard?: { riskPct: number; roomLosses: number | null; probation: boolean };
  /** TRADING_ENABLED and PROPR_KILL, read once by the caller. */
  switches: { tradingEnabled: boolean; killed: boolean };
  /** Set when the live profile could not be built (the stored limits or the desk's settings were unreadable): every
   * entry is refused with this as the reason (the profile_ready check). Absent = ready. */
  blocked?: string;
}

export type CheckResult = {
  /** Stable machine name, e.g. "max_open_positions". */
  name: string;
  ok: boolean;
  /** One line a person can read; names which source's limit won when several apply. */
  detail: string;
  /** The binding limit and the measured value, when the check is numeric; null otherwise. */
  limit: number | null;
  value: number | null;
  /** The source whose limit won ("desk", "exec", "api", "journal", "firm"), when numeric. */
  source?: string;
  /** A non-failing remark (e.g. limit entries are preferred). It is carried into the decision's warnings. */
  note?: string;
};

export type SizedLeg = { price: number; qty: number; notionalUsd: number; riskUsd: number };

export type Sizing = {
  ok: boolean;
  /** Why no size could be worked out (bad geometry, no budget). */
  reason?: string;
  legs: SizedLeg[];
  qty: number;
  avgEntry: number;
  stop: number;
  targets: number[];
  notionalUsd: number;
  /** Loss at the stop if every rung fills, without fees. */
  riskUsd: number;
  /** The same with round-trip fees in (the desk's measure); the size is held to the budget on this. */
  riskWithFeesUsd: number;
  /** Stop slipping by the largest slip factor, plus fees both ways. */
  worstLossUsd: number;
  /** Risk budget the size was cut to, and the source that set it. */
  budgetUsd: number;
  budgetSource: string;
  /** Each risk limit in dollars, for the report. */
  budgetCandidates: Array<{ source: string; value: number }>;
  /** Share of the budget the R:R left (desk and journal ramps, the smaller). */
  rrScale: number;
  /** R:R used by the checks: the lowest of fee-in to the first target, mean over targets, and from the worst fill. */
  rr: number;
  sizedBy: "risk" | "ceiling" | "position_cap";
  ceilingUsd: number | null;
  ceilingSource: string | null;
  /** Notional over equity. */
  leverage: number;
  /** Leverage to set on the venue for the coin. */
  setLeverage: number;
  /** Risk as % of the lower of balance and equity. */
  riskPct: number;
  /** Set when the size was cut to fit the room left under a limit: which limit, and the risk before and after. */
  shrink: { by: string; fromRiskUsd: number; toRiskUsd: number } | null;
  warnings: string[];
};

export type Action = "send" | "propose" | "dry_run";

export type AcceptedDecision = {
  accepted: true;
  accountId: string;
  mode: AccountMode;
  /** auto = send, approve = propose to the owner, dry = nothing leaves. */
  action: Action;
  coin: string;
  side: Side;
  legs: SizedLeg[];
  qty: number;
  avgEntry: number;
  stop: number;
  targets: number[];
  notionalUsd: number;
  riskUsd: number;
  riskPct: number;
  worstLossUsd: number;
  leverage: number;
  setLeverage: number;
  rr: number;
  sizedBy: Sizing["sizedBy"];
  budgetUsd: number;
  budgetSource: string;
  /** Equity above each floor if this trade and everything open stop out at the worst case. */
  roomAfter: { dailyUsd: number; floorUsd: number };
  /** Set when the size was cut to fit the room under a limit (which one, and the risk before and after). */
  shrink: Sizing["shrink"];
  checks: CheckResult[];
  warnings: string[];
};

export type RejectedDecision = {
  accepted: false;
  accountId: string;
  mode: AccountMode;
  coin: string;
  side: Side;
  /** True when the account was not evaluated at all (not active). */
  skipped: boolean;
  /** Every failed check as one line, in check order. */
  reasons: string[];
  failed: CheckResult[];
  /** Every check that ran, passed or failed. */
  checks: CheckResult[];
  /** What the size would have been, when it could be worked out: a dry run can show it next to the reasons. */
  sizing: Sizing | null;
};

export type Decision = AcceptedDecision | RejectedDecision;

/** What a check reads. */
export type CheckCtx = {
  intent: Intent;
  account: AccountSnapshot;
  profile: RiskProfile;
  now: number;
  sizing: Sizing;
  /** The other accounts on the desk (hedge ban, one alt at a time, coin cooldown across accounts). */
  peers: AccountSnapshot[];
};
