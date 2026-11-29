// Shapes shared by the Propr executor. Nothing here touches the network.

export type Mode = "dry_run" | "live" | "killed";

/** One open position as the guards see it: how much more it can lose if its stop fills. */
export type OpenPosition = {
  coin: string;
  side: "long" | "short";
  qty: number;
  entry: number;
  mark: number;
  /** Trigger of its protective stop, or null when it has none (then the account is treated as unprotected). */
  stop: number | null;
};

/** The account as the guards see it. Simulated in dry run when no key is set. */
export type AccountSnapshot = {
  source: "propr" | "simulated";
  accountId: string | null;
  /** Balance the challenge or funded account started at; the static drawdown floor hangs off it. */
  startingBalance: number;
  /** Realized balance now. */
  balance: number;
  /** Balance + unrealized P&L: what Propr checks both limits against. */
  equity: number;
  /** Balance at 00:00 UTC (Propr's daily-loss anchor). Never lower than the real one: see estimateDayStart. */
  dayStartBalance: number;
  positions: OpenPosition[];
  /** New entries placed on the account since 00:00 UTC; a whole ladder counts as one. */
  entriesToday: number;
  /** What the executor's unfilled ladder rungs would lose if they all filled and stopped out. */
  pendingRisk: number;
  /** Coins with an entry order still resting (a ladder at work, or a limit of yours): no new idea on them. */
  working: string[];
  /** Max leverage the firm allows per coin right now (Propr's /leverage-limits/effective). */
  firmLeverage: { defaultMax: number; overrides: Record<string, number> };
};

export type Rung = { px: number; qty: number; market: boolean };

export type OrderPlan = {
  coin: string;
  side: "long" | "short";
  setup: string;
  /** Total quantity if every rung fills. */
  qty: number;
  /** Live price the size was computed at; the first rung. */
  entry: number;
  stop: number;
  target: number;
  /** R:R from the first rung (the worst fill). */
  rr: number;
  /** Entries from the live price to the far edge of the zone, equal quantity each. One rung = a single entry. */
  rungs: Rung[];
  /** What set the size: the risk budget, your ladder leverage setting, or the 3x / firm ceiling. */
  sizedBy: "risk" | "leverage" | "ceiling";
  /** Conviction from 0 to 1 (signal σ and R:R between the filter's minimum and full); risk and leverage slide with it. */
  conviction: number;
  /** Risk % the plan was sized at. */
  riskPct: number;
  /** Average entry and R:R if every rung fills. */
  avgEntry: number;
  rrAvg: number;
  /** Notional, leverage and risk if every rung fills. */
  notionalUsd: number;
  leverage: number;
  /** Leverage to set on Propr for this coin (cross margin): the conviction-chosen level, at least what the size needs. */
  proprLeverage: number;
  riskUsd: number;
  /** Risk with the stop slipping by the configured factor, plus fees both ways. */
  worstLossUsd: number;
  /** Equity left above each limit if this trade and every open stop all fill at their worst. */
  roomAfter: { dailyUsd: number; floorUsd: number };
};

export type Decision = {
  coin: string;
  side: "long" | "short";
  setup: string;
  /** "proposed": live, approval mode; waiting on the desk for the owner, nothing sent. */
  status: "placed" | "would_place" | "proposed" | "skipped" | "failed";
  reasons: string[];
  plan?: OrderPlan;
  /** The exact request body sent (live) or that would be sent (dry run). */
  request?: unknown;
  /** Order ids and statuses Propr answered with (live only). */
  result?: Array<{ type: string; orderId?: string; status?: string }>;
  /** Previews only: the idea passes the long-shot filter, so the executor itself would take it. */
  auto?: boolean;
};

export type ExecutionReport = {
  mode: Mode;
  /** Why the mode is what it is (missing key, kill switch, live flag off...). */
  modeReason: string;
  /** Live runs: whether this account sends ("auto"), proposes ("approval"), or this run is the owner's approval. */
  tradeMode?: "auto" | "approval" | "approved";
  at: string;
  account?: {
    source: AccountSnapshot["source"];
    startingBalance: number;
    balance: number;
    equity: number;
    dayStartBalance: number;
    dailyFloor: number;
    drawdownFloor: number;
    openPositions: number;
    entriesToday: number;
  };
  /** Ladder housekeeping done before new ideas (live only): rungs cancelled and why. */
  sweep?: string[];
  /** Set when the run stopped before looking at ideas (account unreadable, halted for the day...). */
  halted?: string;
  decisions: Decision[];
  /** The ladder the executor would build for every idea of the run, filtered out or not, against the account as it
   * stood before this run's orders. Nothing here is sent; `decisions` is what the executor did. */
  previews?: Decision[];
};
