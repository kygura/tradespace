# Orders in words

"TWAP into 1 BTC over 2 hours, stop 2%, target 3R" becomes the one call that does it. The code is `src/say`.

1. **Read** (`grammar.ts`). Rules, no model: no key, no wait, no cost. Every word has to be placed. If one can't be, nothing is
   done and the odd words come back.
2. **Claude's help** (`model.ts`), only for words the rules don't know and only with `ANTHROPIC_API_KEY`. Claude says the same
   thing in the plain form, and the rules read that. A number that wasn't in the sentence stops it. The Claude routine is
   never used here: it is too slow for an order box. The model is `SAY_MODEL`, by default `claude-opus-5-6`, with the API's
   own fallback on.
3. **Work out** (`resolve.ts`). Finds the position, the cluster, the stop and target prices, and the most that may be lost for
   the size asked. A new trade needs a stop, a target, and a size or a risk. What is missing is asked for, never picked.
4. **Preview, then send.** The answer is a dry run plus the call. Sending goes through the same tool or button as always, with
   every check, limit and mode of that account.

A size asked for is a most (`max_quantity`). The account's own risk limits still cut it, and the answer says what did.

## Where it is

- **Agents:** `propr_read_order` gives the reading, what it assumed, and `call`. The agent shows that and then sends `call`.
- **The desk:** Find (Ctrl K), type the sentence, "Read it as an order". "Ask to send" makes a proposal, also on an account in
  auto. On an account in approve, a close or a stop is only written down, as with the position's own buttons.

## What it reads

- **Entries:** market, limit, TWAP, chase TWAP, VWAP, POV, chase, iceberg, swarm. A size in coins or dollars, or a risk. A wait for
  the coin's own price ("if it drops below ...").
- **Getting out:** close all, a share or a number of coins, at once or worked over time. Move the stop or the target, breakeven,
  a trailing stop. The rules of the exits hold: a stop only tightens.
- **"The biggest liquidation cluster":** the biggest on the position's side of the price, in the same map the stop checks use
  (`src/market-read.ts`). The stop goes past its far edge and clear of the next one. An old map, or none, is refused.

## Waiting for something to happen

"If top traders turn net short ETH, close half my long" (`waiting.ts`, `standing.ts`; tools `propr_standing_add`, `_list`,
`_remove`). It can wait on a price, a % move, funding, open interest, liquidations or Binance's top traders.

- It only gets out of a trade or moves its exits, for the position it was given for.
- The watch looks about every 5 minutes. No data is never a yes. If it is already true at the first look, it ends unused.
- It happens once. On paper it acts. On a real account it sends nothing: the owner gets an alert and, on an
  account in auto, a proposal to approve. In approve and dry a close is only written down, so it is closed by hand.
- It ends after 7 days unless `days` says otherwise (up to 30). One that is met but reached over 15 minutes late does nothing.

**Smart money** has no feed here, so a sentence with it is refused. The answer names Binance's top traders as the nearest thing.
