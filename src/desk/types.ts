// Shared contract for the agentic desk (src/desk/). The loop (loop.ts, tools.ts, prompt.ts, broker-*.ts, main.ts)
// imports these; the rules, risk, alerts and ledger modules (rules.ts, risk.ts, alerts.ts, ledger.ts, path.ts)
// implement them. Change a shape here only with both sides updated.

export type Platform = "breakout" | "propr" | "hyperliquid";
export type Side = "long" | "short";
/** How orders reach the firm: "manual" = alert only, the owner places it by hand (Breakout has no API); "propr" = API. */
export type BrokerKind = "manual" | "propr";
export type Stage = "eval" | "funded";
/** radar/desk-accounts.json "status": active accounts get setups and sizing; breached ones are kept for their history. */
export type AccountStatus = "active" | "breached";

/** One firm account's rules, all % of the account's starting size unless said otherwise. */
export interface EvalRules {
  /** Profit target to pass the evaluation, % (null when funded). */
  targetPct: number | null;
  /** Max drawdown floor, % under the starting balance. */
  maxDdPct: number;
  /** "static": floor fixed at size × (1 − maxDdPct); "trailing": follows the equity high water mark. */
  ddType: "static" | "trailing";
  /** Daily loss limit, % of the balance at the daily reset; breach measured on equity (open P&L included). */
  dailyLossPct: number;
  /** Minutes after 00:00 UTC when the firm's day resets (Breakout 30, Propr 0). */
  resetOffsetMin: number;
  /** Leverage: fixed per coin by the firm (Breakout) or chosen per position up to a cap (Propr). */
  leverage: { mode: "fixed" | "chosen"; byCoin: Record<string, number>; default: number };
  /** Optional caps the firm publishes. */
  maxPositionUsdByCoin?: Record<string, number>;
  minTradingDays?: number | null;
  /** Largest single day's profit as a % of total profit allowed (consistency rule), null if none. */
  consistencyPct?: number | null;
  /** Free text: where the figures came from and when they were read. */
  source: string;
}

/** Limits one account sets for itself. Absent = the limits every account has. The firm's own floor is never one of them. */
export interface OwnLimits {
  /** Room kept above the drawdown floor after a trade's worst case, % of the starting balance. */
  floorBufferPct?: number;
  /** false: equity falling halfway to the floor does not lock new entries. */
  probation?: boolean;
}

export interface DeskAccount {
  id: string; // e.g. "breakout-10k-pro"
  label: string;
  platform: Platform;
  broker: BrokerKind;
  plan: string; // e.g. "pro"
  size: number; // starting balance, USD
  stage: Stage;
  rules: EvalRules;
  /** Desk's own risk policy for this account (kept inside the firm's rules). */
  policy: {
    riskPctPerTrade: number; // of current balance
    maxOpenTrades: number;
    /** Keep this much (% of size) between the worst case of all open stops and the daily limit / floor. */
    bufferPct: number;
    /** R:R (first target, fees in) from which a trade gets full size. Under it the risk shrinks smoothly toward zero,
     * (rr / minRR)^2 (src/desk/risk.ts rrSizeScale), never refused at a threshold; only no reward after fees refuses. */
    minRR: number;
    /** Once within this % of the target, risk scales down so a single loss cannot undo the pass. */
    protectNearTargetPct: number;
    /** Refuse new open tickets inside a high-impact release's blackout (src/intel/events.ts, T-30m..T+15m): a manual
     * order typed before the print can fill on it. Off when absent. */
    eventBlackout?: boolean;
    /** Share of riskPctPerTrade per confidence rung R1..R5 (confidence.ts). Absent: DESK_RISK_RUNGS or the default.
     * Only ever shrinks risk. */
    riskRungs?: number[];
  };
  /** This account's own values for limits that otherwise hold for every account (radar/desk-accounts.json, propr.accounts). */
  own?: OwnLimits;
  /** Why nothing new may open on it (a Hyperliquid account under its floor). Closing is not affected. */
  blocked?: string;
  /** As declared in the account list (Propr's API accounts: active). */
  status: AccountStatus;
  /** True while the desk may size for it: status active, and not dropped since (a Propr account the API stopped listing). */
  enabled: boolean;
  /** Propr: the firm's own account id (urn:prp-account:...) when the account was read from Propr's API. */
  proprAccountId?: string;
  /** The firm's last figures (owner's read of the dashboard, or Propr's API). They seed the ledger and replace it
   * while the ledger holds no position and was last written before readAt. */
  lastRead?: { balance: number; equity: number; dayStartBalance: number; readAt: string; /** The highest equity Propr has on record, for a floor that trails it. */ highWater?: number };
}

/** Live numbers for one account. For manual accounts the owner reports them (ledger.ts); Propr reads its API. */
export interface AccountState {
  accountId: string;
  balance: number; // realized
  equity: number; // balance + open P&L at last marks
  dayStartBalance: number; // balance at the firm's last daily reset
  highWater: number; // for trailing drawdown
  positions: OpenPosition[];
  pending: Ticket[]; // tickets sent but not yet confirmed filled / skipped
  updatedAt: string; // ISO
  /** What the account holds at the firm, read from its API (Propr): the ledger above only knows the desk's own tickets,
   * and the owner trades by hand. When set, room and margin are taken from here and `equity`, not from `positions`. */
  firm?: FirmBook;
  /** Set while the firm's API cannot be read: `firm` is then the last good read (or absent), never proof of a flat book. */
  firmUnread?: { since: string; why: string };
}

export interface FirmBook {
  /** What the open positions lose from the mark to their stops; null when one has no stop. */
  openRiskUsd: number | null;
  /** What the resting entries would lose at their stops if all filled; null when one has no stop. */
  pendingRiskUsd: number | null;
  /** Margin locked by isolated positions, already inside balance and equity. */
  marginUsd: number;
  positions: { coin: string; side: Side; qty?: number; entry?: number; stop?: number | null }[];
  /** Every order working at the firm, the owner's own included. */
  orders?: FirmOrder[];
  /** When this was read (ISO). */
  readAt?: string;
}

/** One order working at the firm. `side` is the position's side, not buy or sell. */
export interface FirmOrder {
  coin: string;
  side: Side;
  kind: "entry" | "stop" | "target" | "exit";
  qty: number;
  /** Limit or trigger price; null for a market order. */
  price: number | null;
  /** What it belongs to: a new position, a resting entry, a held position, or nothing found at the firm. */
  of: "new" | "entry" | "position" | "none";
}

export interface OpenPosition {
  id: string;
  accountId: string;
  coin: string;
  side: Side;
  qty: number; // coin units
  entry: number;
  stop: number | null;
  target: number | null;
  openedAt: string;
  ticketId?: string;
}

/** Room left under each firm limit right now, in USD. */
export interface Room {
  dailyUsd: number; // to the daily-loss limit, after the worst case of open stops
  floorUsd: number; // to the max-drawdown floor, after the worst case of open stops
  toTargetUsd: number | null;
  /** The binding constraint, for the alert text. */
  binding: "daily" | "floor" | "none";
}

/** What the agent wants done. For a manual broker each becomes an alert ticket; for propr an API call. */
export type Intent =
  | { kind: "open"; coin: string; side: Side; orderType: "limit" | "market"; entry: number; stop: number; targets: number[]; reason: string; setup?: string; ladder?: { price: number; qtyFrac: number }[]; riskScale?: number }
  | { kind: "move_stop"; positionId: string; stop: number; reason: string }
  | { kind: "reduce"; positionId: string; qtyFrac: number; reason: string }
  | { kind: "close"; positionId: string; reason: string }
  | { kind: "cancel"; ticketId: string; reason: string };

/** A sized, rule-checked order ticket for one account. */
export interface Ticket {
  id: string; // short, human-typeable (e.g. "T7K2")
  accountId: string;
  intent: Intent;
  /** Sizing, filled for "open": qty in coin units, notional, the leverage the firm applies, $ risk to the stop. */
  qty?: number;
  notionalUsd?: number;
  leverage?: number;
  riskUsd?: number;
  riskPct?: number;
  rr?: number;
  /** The confidence score 0..5, its rung 1..5 and the level the entry sits at, when the desk scored it. */
  confidence?: number;
  rung?: number;
  level?: number;
  /** Rule checks that passed and any warnings, one line each. */
  checks: string[];
  warnings: string[];
  createdAt: string;
  expiresAt: string;
  status: "sent" | "filled" | "skipped" | "expired" | "rejected";
}

/** Notification channel. */
export interface AlertSink {
  name: string;
  send(a: {
    title: string;
    body: string;
    priority: "min" | "low" | "default" | "high" | "urgent";
    tags?: string[];
    actions?: { label: string; url: string }[];
    /** Queue routing: the coin, the desk kind ("manual_order" | "limit_breach"), a stable id (the ticket id) and context. */
    coin?: string;
    kind?: string;
    id?: string;
    detail?: unknown;
  }): Promise<boolean>;
}
