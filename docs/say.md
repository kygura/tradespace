# The desk's agent, and orders in words

Say what you want: a question, a trade, a change to a position, or a plan of several steps. Claude works out what is meant and
picks the desk's tools. The desk's own code does the reading, the sizing, the checks and the sending. The code is `src/say`.

## The agent (`agent.ts`)

It has every tool that reads, and ten that act: place an order, a ladder or an algo, close, set exits, trail, cancel, steer an
algo, and add or remove a waiting instruction. A new reading tool in `src/agent/tools.ts` is there by itself. An acting one has
to be added to `ACTS`, and to `CARRIES` in `src/orders/screen.ts`.

| Account | What an act does |
|---|---|
| paper | Done at once. The agent's key is tied to paper, so it can't reach a real account. |
| a real one | Nothing is sent. The act is checked as the owner's own press is, and becomes a step. One press asks for the steps in order and stops at the first that fails. Each then goes the way that account's mode says, which is a proposal at most. |

- The owner picks the account on the page. Claude can't name one, and never sees the arguments that send.
- It can't change account modes, the guard, setups, the journal or the theses.
- What a step says comes from the call, never from Claude's words. The reason kept with a trade is what the owner asked.
- The same act twice in one request is done once.
- Steps are checked against the account as it is now. On a real account a step that needs an earlier one to fill first is
  refused, so it is asked for afterwards.
- With `ANTHROPIC_API_KEY` it answers over the API (`SAY_MODEL`, default `claude-opus-5-6`, under the daily caps). Without one the
  Claude routine does it with the same tools and limits, in minutes, not seconds (`src/ask`, kind `desk`).

## An order in one sentence

"TWAP into 1 BTC over 2 hours, stop 2%, target 3R" needs no Claude.

1. **Read** (`grammar.ts`). Rules, no key, no wait, no cost. Every word has to be placed. If one can't be, nothing is done and
   the odd words come back. In the desk's box the sentence then goes to the agent.
2. **Work out** (`resolve.ts`). Finds the position, the cluster, the stop and target prices, and the most that may be lost for
   the size asked. A new trade needs a stop, a target, and a size or a risk. What is missing is asked for, never picked.
3. **Preview, then send.** The answer is a dry run plus the call. Sending goes through the same tool or button as always, with
   every check, limit and mode of that account.

A size asked for is a most (`max_quantity`). The account's own risk limits still cut it, and the answer says what did.

## Where it is

- **The desk:** Find (Ctrl K), "Ask the desk", or type a sentence there. On an account in approve, a close or a stop is only
  written down, as with the position's own buttons.
- **Connected agents:** they have the tools themselves. `propr_read_order` gives the reading of a sentence, what it assumed, and
  `call`. The agent shows that and then sends `call`.

## What the rules read

- **Entries:** market, limit, TWAP, chase TWAP, VWAP, POV, chase, iceberg, swarm. A size in coins or dollars, or a risk. A wait for
  the coin's own price ("if it drops below ...").
- **Getting out:** close all, a share or a number of coins, at once or worked over time. Move the stop or the target, breakeven,
  a trailing stop. The rules of the exits hold: a stop only tightens.
- **"The biggest liquidation cluster":** the biggest on the position's side of the price, in the same map the stop checks use
  (`src/market-read.ts`). The stop goes past its far edge and clear of the next one. An old map, or none, is refused.

## Waiting for something to happen

For something that runs for weeks, in steps that also open trades, see `docs/plans.md`. This is one exit, once.

"If top traders turn net short ETH, close half my long" (`waiting.ts`, `standing.ts`; tools `propr_standing_add`, `_list`,
`_remove`). It can wait on a price, a % move, funding, open interest, liquidations or Binance's top traders.

- It only gets out of a trade or moves its exits, for the position it was given for.
- The watch looks about every 5 minutes. No data is never a yes. If it is already true at the first look, it ends unused.
- It happens once. On paper it acts. On a real account it sends nothing: the owner gets an alert and, on an
  account in auto, a proposal to approve. In approve and dry a close is only written down, so it is closed by hand.
- It ends after 7 days unless `days` says otherwise (up to 30). One that is met but reached over 15 minutes late does nothing.
