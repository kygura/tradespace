export type Bar = { t: number; o: number; h: number; l: number; c: number; v: number };
/** Open interest in coin units (contracts × size), so a price move alone never reads as an OI change. */
export type OiPoint = { t: number; oi: number };

export type Venue = "hyperliquid" | "binance" | "bybit" | "okx";

export type FundingQuote = { venue: Venue; /** Annualized percent. */ apr: number; /** Raw rate per interval. */ rate: number; intervalH: number };

export type HlCtx = {
  coin: string;
  mark: number;
  oracle: number;
  /** Hourly funding rate. */
  funding: number;
  /** Open interest in coins. */
  oi: number;
  dayNtlVlm: number;
  prevDayPx: number;
  maxLeverage: number;
  /** Size decimals on Hyperliquid (order quantity step = 10^-szDecimals). */
  szDecimals?: number;
};

export type LiqSummary = {
  venue: Venue;
  /** How far back the list is complete, in minutes: a sum over a longer window is only a lower bound. */
  windowMin: number;
  longUsd: number;
  shortUsd: number;
  count: number;
  /** The individual fills, so a bar's window can be summed (src/levels.ts). */
  events?: Array<{ t: number; side: "long" | "short"; usd: number }>;
};

export type CoinData = {
  coin: string;
  ctx: HlCtx;
  bars1h: Bar[];
  /** Hourly funding rates, oldest first. */
  fundingHist: number[];
  oiHist: { venue: Venue; points: OiPoint[] } | null;
  funding: FundingQuote[];
  liq: LiqSummary | null;
};

export type Signal = {
  kind: "price_deviation" | "oi_collapse" | "funding_extreme" | "funding_divergence" | "squeeze_loading" | "liq_flush" | "liquidity_sweep" | "trend_pullback" | "flow_event";
  /** The class it counts toward for confluence. */
  source: "price" | "positioning" | "flow";
  /** Signed: + means the reading points up (price stretched up, funding positive, OI up). */
  z: number | null;
  text: string;
};

export type Features = {
  mark: number;
  ret4hPct: number | null;
  ret24hPct: number | null;
  ret4hZ: number | null;
  ret24hZ: number | null;
  rangeZ: number | null;
  range72h: { lo: number; hi: number; mid: number } | null;
  hi24h: number | null;
  lo24h: number | null;
  atr1h: number | null;
  fundingApr: number;
  fundingZ: number | null;
  fundingSpreadApr: number | null;
  /** That spread in robust sigmas of the coin's own funding over 7 days. */
  fundingSpreadZ: number | null;
  oiChg4h: number | null;
  oiChg24h: number | null;
  oiChg4hZ: number | null;
  /** The 24h OI change against the coin's own 24h changes over the last 7 days; null without that history. */
  oiChg24hZ: number | null;
  oiSource: Venue | "hl-state" | null;
  /** price/OI quadrant over 24h. */
  regime: "new_longs" | "new_shorts" | "short_covering" | "long_liquidation" | "flat" | null;
  dayVolumeUsd: number;
  oiUsd: number;
  /** A liquidity sweep on the last closed 4h or 1d bar (src/levels.ts). */
  sweep?: import("./levels.ts").SweepRead | null;
  /** Channel breaks, the daily trend and the pullback into value, with their auction levels (src/auction.ts). */
  auction?: import("./auction.ts").AuctionRead;
  /** The coin's largest hour in 30 days, up or down, when one just closed (src/flow-events.ts). */
  flowEvents?: import("./flow-events.ts").FlowEventRead;
};

export type Idea = {
  coin: string;
  side: "long" | "short";
  setup: "fade_extension" | "flush_reversion" | "squeeze_exhaustion" | "short_squeeze_loading" | "long_squeeze_loading" | "sweep_reclaim" | "trend_pullback" | "climax_follow";
  /** The chart the setup is read on ("1h", "4h", "1D", "1D trend, 4h entry", "1h trigger, 72h hold"; src/charts/settings.ts
   * chartOf reads it). Each chart is its own view. */
  tf?: string;
  /** Its place among the ideas of its own chart in this run, from 1. Never compared across charts. */
  rank?: number;
  /** "owner": `target` is only the first level on the way, and the exit is his (radar/timeframes.json). */
  exit?: "owner";
  thesis: string;
  entry: number;
  stop: number;
  target: number;
  rr: number;
  invalidation: string;
  /** The structural level the setup leans on (24h low/high, 72h range edge): where price is expected to stall.
   * The executor ladders entries between the live price and this level, with the stop beyond it. */
  zone?: number;
  signals: Signal[];
  score: number;
  /** Same coin, side and setup already reported in the last 12h at a similar entry. */
  repeat?: boolean;
  /** The higher-timeframe structure's limits (src/regime.ts): risk scale and leverage cap, the same for both sides. */
  regime?: import("./regime.ts").IdeaRegime;
  /** The open narratives on this coin (narratives/*.json): for each, whether this idea's side goes with or against the
   * move it expects, its odds and where the crowd leans. Information only: it never changes score, stop or size. */
  narratives?: import("./watch/narratives.ts").IdeaNarratives;
  /** The coin's 4h volatility compression read (src/volatility.ts): timing only, it never changes score, side, stop or size. */
  volatility?: { state: import("./volatility.ts").VolState; note: string };
  /** BTC and ETH: the squeeze read with live venue OI, funding and spot vs perp volume (src/volatility.ts evidenceLine).
   * Numbers for the agent's verdict, read moment to moment; it blocks nothing. */
  evidence?: string;
  /** Scheduled flows within 72h (FOMC, CPI, NFP, options expiry) and the coin's last ETF flow (src/flow-calendar.ts).
   * Context only: it never changes score, side, stop or size. */
  calendar?: string;
};

export type Report = {
  generatedAt: string;
  venues: Record<string, string>;
  universe: string[];
  /** Hyperliquid size decimals per scanned coin (order quantity step). */
  sizeDecimals?: Record<string, number>;
  /** The best of each chart first, then the second of each, slowest chart first, so no chart fills the top of the list. */
  ideas: Idea[];
  /** The 15m, 4h, 1d and 1w charts as read, by chart and coin (src/charts/read.ts), and the settings they were read with. */
  charts?: { settings: import("./charts/settings.ts").Charts; reads: Partial<Record<import("./timeframe.ts").Timeframe, Record<string, import("./charts/read.ts").ChartRead>>> };
  watch: Array<Omit<Idea, "score"> & { score: number; why: string }>;
  signals: Record<string, Signal[]>;
  features: Record<string, Features>;
  /** The higher-timeframe regime this run read (null when daily candles were unavailable). */
  regime?: import("./regime.ts").MarketRegime | null;
  /** 4h volatility compression per coin (src/volatility.ts); absent when the read was skipped. */
  volatility?: Record<string, import("./volatility.ts").VolRead>;
  /** The shared daily volatility read per coin (src/volatility-day.ts); absent when the read was skipped. */
  dayVol?: Record<string, import("./volatility-day.ts").DayVol>;
  /** The Perps Tape read for BTC and ETH and the movers screen, as text (src/tape/): evidence only. */
  tape?: { at: string; lines: string[] };
};
