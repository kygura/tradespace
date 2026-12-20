// One trading state for every order path: the agent and desk ladders, cancels, closes, the session sweep and the
// executor all read it here, from the two switches that already exist.
//
//   live          TRADING_ENABLED=true: entries may go live (each path still needs its own key, account and live flag).
//   halt_entries  PROPR_KILL on, or the desk's pause (src/feed.ts turns the pause into PROPR_KILL): no new entry,
//                 dry runs included. Resting orders stay. Cancels and closes go out as they would under live.
//   off           TRADING_ENABLED set to anything but true: no new entry, dry runs included. Cancels, closes and the
//                 session sweep still go out live, so switching off never traps a position.
//   unarmed       TRADING_ENABLED unset: agent-path calls are dry runs, entries and exits alike. The executor answers to
//                 PROPR_LIVE alone, as before.
//
// Pulling risk (a cancel, a reduce-only close, the sweep, the guard's closes) is never refused by the state; only by a
// missing key or account, or an unarmed server.
type Env = Record<string, string | undefined>;

export type TradingState = "live" | "halt_entries" | "off" | "unarmed";

const TRUTHY = ["1", "true", "yes", "on"];
export const truthy = (v: string | undefined) => TRUTHY.includes((v ?? "").trim().toLowerCase());

/** The two switches, parsed: TRADING_ENABLED (null when unset) and PROPR_KILL. */
export type Switches = { tradingEnabled: boolean | null; killed: boolean };

export const switchesFromEnv = (env: Env): Switches => {
  const te = env.TRADING_ENABLED?.trim();
  return { tradingEnabled: te ? truthy(te) : null, killed: truthy(env.PROPR_KILL) };
};

export function stateOf(w: Switches): TradingState {
  if (w.tradingEnabled === false) return "off";
  if (w.killed) return "halt_entries";
  return w.tradingEnabled ? "live" : "unarmed";
}

export const tradingState = (env: Env): TradingState => stateOf(switchesFromEnv(env));

/** Why a new entry is refused. `live` = it would send orders. A dry run is refused only when entries are stopped. */
export function entryStateReasons(w: Switches, live: boolean): string[] {
  const s = stateOf(w);
  if (s === "off") return ["trading is switched off (TRADING_ENABLED=false)"];
  if (s === "halt_entries") return ["kill switch on (PROPR_KILL, or the desk is paused)"];
  if (live && s === "unarmed") return ["live orders need TRADING_ENABLED=true on the server; dry runs work without it"];
  return [];
}

/** Why a live cancel or close is refused: only TRADING_ENABLED unset (halted or not). Off and halted never stop
 * pulling risk. */
export function reduceStateReasons(w: Switches, live: boolean): string[] {
  return live && w.tradingEnabled === null ? ["live orders need TRADING_ENABLED set on the server (true, or false to stop entries); dry runs work without it"] : [];
}
