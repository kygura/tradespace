// Shapes shared by the Propr executor. Nothing here touches the network.


/** One open position as the guards see it: how much more it can lose if its stop fills. */
export type OpenPosition = {
  coin: string;
  side: "long" | "short";
  qty: number;
  entry: number;
  mark: number;
  /** Trigger of its protective stop, or null when it has none (then the account is treated as unprotected). */
  stop: number | null;
  /** The firm's id for it, which its own stops and targets carry. */
  positionId?: string;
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
