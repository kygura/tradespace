# tradespace: calm desk spec

Addendum to `docs/frontend-spec.md`. Where the two disagree, this one wins.

## Why

Trading should feel calm. Fear of missing out loses money, so the desk makes the impulsive action slower than the
planned one. Every rule below exists to enforce that.

## 1. No ticking P&L

- Open positions never show live dollar P&L by default.
- Each position shows where price sits between its stop and its target, as a single quiet bar, plus R so far (for
  example `+0.6R`).
- Dollar P&L is available on tap or hover and hides again after a few seconds.
- Prices on the desk refresh every few seconds and ease into place. No per-tick flicker.

## 2. Plan before button

- There is no free-floating Buy or Sell button anywhere.
- An order can only be placed from a written plan: coin, side, ladder (price levels and size per level), stop and
  target.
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
- Up and down use one green and one red per theme, and only for direction, profit and loss, and the button that places a
  plan. Nothing else is green or red. The HyperDash and trade.xyz themes may be bright (the owner's call, December 2026);
  the Muted theme keeps the first rule: low-saturation tones only.
- Three themes, each dark and light ([design.md](design.md)). All follow these rules.
- Transitions are slow (300 ms or more) and eased. No sounds by default.
- Alerts arrive as a single soft notice. No badges counting up.

## 5. Copy and tone

- Labels describe the plan, not the market's urgency. No "Act now", "Don't miss", countdowns to candle closes or
  similar.
- Empty states say something calm, for example "No plan open. Nothing to do."

## Acceptance

- No component renders live dollar P&L without a user action.
- An order cannot be sent without a stop and passing the risk checks above.
- A stop-out triggers the cooldown, and the cooldown survives a page reload (stored server-side in KV).
- No CSS animation on price elements shorter than 300 ms; no infinite animations anywhere.

---

## How it maps onto this codebase

**"Placing an order" means logging it to the journal.** The frontend still never talks to an exchange
(`frontend-spec.md`, Rules). A placed plan becomes a journal trade (`planned`, or `open` when he says it's already
filled). The scan's executor (`src/exec/`) is out of scope.

**Plan maths** lives in `src/journal/plan-math.ts` (pure, no imports, tested in `test/plan-math.test.ts`). The server
and the desk both import it, so the numbers on screen are the numbers the server checks. Top rung = the level price
reaches first: highest for a long, lowest for a short.

**New limits** (in `Limits`, same 24 h loosen delay as the rest):

| Key | Default | Range | Tighter |
| :-- | :-- | :-- | :-- |
| `planRiskPct` | 1 | 0.1 to 2 | down |
| `coinCooldownHours` | 4 | 0 to 48 | up |

**API additions**

- `POST /api/plans/check` `{ account, pair, side, ladder: [{ price, size }], stop, target }` → `{ checks }`. Never
  saves.
- `POST /api/plans` same body plus `{ note?, place?: boolean, filled?: boolean }` → `{ plan, saved, state }`. Always
  saves the plan. With `place: true` and `checks.ok`, also creates the trade (`entry` = average entry, `risk_pct` =
  loss %, `ladder` and `plan_id` on the trade) and `saved` is `"placed"`; otherwise `"draft"` (not asked) or
  `"refused"` (asked, checks failed).
- `POST /api/plans/:id/place` → places a saved draft if it passes the checks now. `DELETE /api/plans/:id` removes a
  draft (a placed plan stays).
- `checks` = `{ math: PlanMath | null, blocks: string[], ok: boolean, gate: GateResult | null }`. `blocks` holds the
  calm checks (no stop, risk over `planRiskPct`, day's possible loss past the own day stop or the firm's daily limit,
  cooldown) followed by the gate's own reasons for that account. `ok` = no blocks.
- `/api/state` adds `plans` (newest first, last 50) and `cooldown`:
  `{ coins: [{ pair, until, tradeId }], day: { until, tradeIds } | null }`, active entries only.
- `POST /api/trades` with `kind` `open` or `planned` now goes through the same calm checks and cooldown, so the old
  form can't route around a plan. `override` ("I already entered it": a fact, not an order) still needs a stop.

**Cooldown** is written to KV key `journal:cooldown` when a trade closes at a loss (close endpoint or a Propr sync),
keyed by trade id so a repeat sync doesn't count twice. A coin lock lasts `coinCooldownHours` from the close. The
second stop-out in one UTC day locks everything until the later of the two firms' next daily resets (00:30 UTC).
