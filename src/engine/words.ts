// A refusal in plain words. The engine names each check it failed ("min_rr: R:R 0.92 (lowest of ..."); this says what
// that means for the person reading, on the page and in the agents' activity. Pure.

const PLAIN: Record<string, string> = {
  market_price: "There is no fresh price for the coin.",
  trading_state: "Trading is switched off on the server.",
  profile_ready: "The account’s rules couldn’t be read.",
  account_active: "The account isn’t active.",
  account_figures: "The account’s figures couldn’t be read.",
  session_window: "It is outside the hours set for trading.",
  event_blackout: "A big release is too close.",
  stop_present: "It has no stop.",
  stop_geometry: "The stop or a target is on the wrong side of the entry.",
  targets_present: "It needs a target.",
  stop_distance_min_pct: "The stop is too close to the entry.",
  stop_distance_max_pct: "The stop is too far from the entry.",
  stop_distance_min_atr: "The stop is too close for how much the coin moves.",
  stop_and_entry_vs_clusters: "The stop or the entry sits badly against the liquidation levels.",
  stop_vs_day_range: "The stop is too close for how much the coin moves in a day.",
  entry_order_type: "That kind of order isn’t allowed for an entry on this account.",
  entry_distance: "The entry is too far from the price.",
  post_only_rests: "A post-only order has to rest, and at this price it would fill right away.",
  entry_drift: "The price has moved too far since this was written.",
  min_rr: "The reward is too small for the risk after fees.",
  max_open_positions: "The account already has as many positions as it may.",
  max_entries_per_day: "The account has used its entries for today.",
  same_coin: "The account already has a trade on this coin.",
  hedge_ban: "Another account holds the other side of this coin.",
  one_alt: "Another smaller coin is already on, and only one is allowed.",
  unprotected_positions: "A position on the account has no stop. Fix that first.",
  daily_halt: "The account is halted for today.",
  profit_target: "The account has reached its profit target.",
  journal_day_stop: "Your own daily stop is reached.",
  journal_day_losses: "You have had your most losing trades for one day.",
  journal_week_stop: "Your own weekly stop is reached.",
  journal_cooldown: "New entries rest for a while after a loss.",
  coin_cooldown: "This coin rests for a while after a loss.",
  probation: "The account is on smaller limits for now.",
  size_valid: "No size fits: the stop is too wide for the risk.",
  max_risk_per_trade: "It risks more than one trade may.",
  open_risk_cap: "All open trades together would risk too much.",
  same_side_risk_cap: "The trades on this side together would risk too much.",
  daily_loss_room: "It would leave too little of today’s room.",
  drawdown_floor_room: "It would come too close to the firm’s floor.",
  leverage_cap: "It needs more leverage than the account allows.",
  position_size_cap: "The position would be too large.",
  min_order_size: "An order would be under the exchange’s smallest size.",
  liquidation_buffer: "The liquidation price is too close to the stop.",
  rung_count: "It has more orders than one ladder may.",
};

/** What an unsized trade fails as well: noise beside the reason there is no size. */
const FOLLOWS = ["size_valid", "min_order_size"];

/** The reasons in plain words, each once. A reason that isn't one of the engine's checks stays as it is. */
export function plainReasons(reasons: readonly string[]): string[] {
  const parts = reasons.flatMap((r) => r.split(/;\s+(?=[a-z]+(?:_[a-z]+)+: )/)).map((r) => ({ name: /^([a-z]+(?:_[a-z]+)+): /.exec(r)?.[1] ?? "", text: r.trim() }));
  const known = parts.filter((p) => p.name in PLAIN);
  const own = known.some((p) => !FOLLOWS.includes(p.name));
  return [...new Set(parts.filter((p) => !(own && FOLLOWS.includes(p.name))).map((p) => PLAIN[p.name] ?? p.text))].filter(Boolean);
}
export const PLAIN_CHECKS = Object.keys(PLAIN);
