// What a sentence about an order can mean, once read (src/say/grammar.ts) and before any price is worked out
// (src/say/resolve.ts). Every number here was in the sentence; what was not said is in `assumptions`, in words.
import type { Timeframe } from "../timeframe.ts";
import type { ThesisCheck } from "../thesis/contract.ts";

export type Side = "long" | "short";
/** How it is worked: a plain order, or one of the server's algos (src/algo). */
export type Work = "market" | "limit" | "twap" | "chase_twap" | "vwap" | "pov" | "chase" | "iceberg" | "swarm";
export type StopAt = { at: number } | { pct: number; /** From the entry, when it was said; else from the price now. */ of?: "entry" } | { cluster: "biggest" | "nearest" } | { entry: true }
  /** A level read from the market when it is used (src/goals/plan.ts), with room in ATRs of that chart; or so many ATRs from the entry. */
  | { live: string; room: number; tf: Timeframe } | { atrs: number; tf: Timeframe };
/** The side of the price a stop was said to be on ("under", "above"), when it was. */
export type StopSpec = StopAt & { dir?: "below" | "above" };
export type Trigger = { px: number; when?: "above" | "below" };
/** How an order is worked. `limit` is the worst price; a plain limit order's own price. */
export type How = { work: Work; limit?: number; minutes?: number; clips?: number; rate?: number; trigger?: Trigger };

export type Enter = {
  do: "enter"; coin: string; side: Side; how: How;
  coins?: number;
  /** Size in dollars. */
  usd?: number;
  risk?: { usd: number } | { pct: number };
  stop?: StopSpec; targets?: number[];
  /** A target as a distance from the entry: in %, or in multiples of the way to the stop. */
  reach?: { pct: number } | { r: number };
  leverage?: number;
  timeframe?: Timeframe;
  /** No take profit on purpose: the owner decides when to sell. Only a plan on paper sets it. */
  exit?: "owner";
};
/** `coin` and `side` null: the one position that is open. */
type On = { coin: string | null; side: Side | null };
export type Close = On & { do: "close"; how: How; percent?: number; coins?: number };
export type Exits = On & { do: "exits"; stop?: StopSpec; target?: number };
export type Trail = On & { do: "trail"; percent?: number; usd?: number };
export type Out = Close | Exits | Trail;
export type Action = Enter | Out;

export type Say = { action: Action; /** Wait for this first; only for getting out. */ when?: ThesisCheck; assumptions: string[] };
export type Reading = { ok: true; say: Say } | { ok: false; problem: string; /** The words nobody could place. */ unread: string[] };
