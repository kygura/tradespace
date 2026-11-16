# tradespace: calm desk spec

Addendum to `docs/frontend-spec.md`. Where the two disagree, this one wins.

## Why

Trading should feel calm. Fear of missing out loses money, so the desk makes the impulsive action slower than the planned one. Every rule below exists to enforce that.

## 1. No ticking P&L

- Open positions never show live dollar P&L by default.
- Each position shows where price sits between its stop and its target, as a single quiet bar, plus R so far (for example `+0.6R`).
- Dollar P&L is available on tap or hover and hides again after a few seconds.
- Prices on the desk refresh every few seconds and ease into place. No per-tick flicker.

## 2. Plan before button

- There is no free-floating Buy or Sell button anywhere.
- An order can only be placed from a written plan: coin, side, ladder (price levels and size per level), stop and target.
- The plan shows, before submit:
  - total size and notional,
  - average entry if fully filled,
  - loss if the stop is hit, in dollars and as % of the account,
  - R:R at full fill and at top-level-only fill,
  - how much of today's loss limit and of the account's max drawdown it uses.
- Submit is disabled while any of these hold:
  - no stop,
  - risk above the per-trade cap (configurable, default 1% of the account),
  - the trade would put the day's possible loss past the daily limit.
- The plan is saved to the journal whether or not it's placed.

## 3. Cooldown after a loss

- A stop-out locks new entries on that coin for a cooldown (configurable, default 4 hours).
- Two stop-outs in one day lock all new entries until the next daily reset.
- During a cooldown the desk shows how long is left and the journal entry for the loss. No override button.

## 4. Quiet palette and motion

- No blinking, flashing or pulsing on price moves.
- Up and down use muted, low-saturation tones. No saturated red and green.
- The warm Desk theme is the reference for the mood; the Hyperdash theme follows the same rules.
- Transitions are slow (300 ms or more) and eased. No sounds by default.
- Alerts arrive as a single soft notice. No badges counting up.

## 5. Copy and tone

- Labels describe the plan, not the market's urgency. No "Act now", "Don't miss", countdowns to candle closes or similar.
- Empty states say something calm, for example "No plan open. Nothing to do."

## Acceptance

- No component renders live dollar P&L without a user action.
- An order cannot be sent without a stop and passing the risk checks above.
- A stop-out triggers the cooldown, and the cooldown survives a page reload (stored server-side in KV).
- No CSS animation on price elements shorter than 300 ms; no infinite animations anywhere.
