// One trading state for every order path: the agent and desk ladders, cancels, closes, the session sweep and the
// executor all read it here. There is one live switch, TRADING_ENABLED, and one emergency stop, PROPR_KILL.
//
//   live          TRADING_ENABLED=true: the app may send entries, cancels and closes to the firm (each path still needs
//                 the firm's key and account id).
//   halt_entries  TRADING_ENABLED=true with PROPR_KILL on, or the desk's pause (src/feed.ts turns the pause into
//                 PROPR_KILL): no new entry, dry runs included. Cancels and closes still go out, so a halt never traps
//                 a position.
//   off           TRADING_ENABLED false or unset: the app sends nothing to the firm. Entries, cancels, closes and the
//                 session sweep are dry runs (logged, never sent). PROPR_KILL on top refuses even the dry entries.
//
// The account guard (src/guard/propr-guard.ts) is the one exception: its reduce-only closes answer to PROPR_GUARD only.
type Env = Record<string, string | undefined>;

export type TradingState = "live" | "halt_entries" | "off";

const TRUTHY = ["1", "true", "yes", "on"];
export const truthy = (v: string | undefined) => TRUTHY.includes((v ?? "").trim().toLowerCase());

/** The two switches, parsed: TRADING_ENABLED (true only when set to true) and PROPR_KILL. */
export type Switches = { tradingEnabled: boolean; killed: boolean };

export const switchesFromEnv = (env: Env): Switches => ({ tradingEnabled: truthy(env.TRADING_ENABLED), killed: truthy(env.PROPR_KILL) });

/** TRADING_ENABLED=true: the app may send orders to a firm. */
export const liveTradingEnabled = (env: Env): boolean => truthy(env.TRADING_ENABLED);

export function stateOf(w: Switches): TradingState {
  if (!w.tradingEnabled) return "off";
  return w.killed ? "halt_entries" : "live";
}

export const tradingState = (env: Env): TradingState => stateOf(switchesFromEnv(env));

const NOT_ENABLED = "live orders need TRADING_ENABLED=true on the server; dry runs work without it";

/** Why a new entry is refused. `live` = it would send orders. A dry run is refused only by the kill switch. */
export function entryStateReasons(w: Switches, live: boolean): string[] {
  if (w.killed) return ["kill switch on (PROPR_KILL, or the desk is paused)"];
  if (live && !w.tradingEnabled) return [NOT_ENABLED];
  return [];
}

/** Why a live cancel or close is refused: only TRADING_ENABLED not true. The kill switch never stops pulling risk. */
export function reduceStateReasons(w: Switches, live: boolean): string[] {
  return live && !w.tradingEnabled ? [NOT_ENABLED] : [];
}
