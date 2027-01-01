# Plans that run for weeks

Say a plan once, in your own words. Claude writes it as steps, the desk watches it and carries out each step when its
conditions hold, and it is reviewed and changed as the data changes. **It runs on the paper account only for now.**

## What it is

A plan is a goal (`src/goals`) with steps the desk can carry out. There is no second system: the tree, the checks, the review
cycle, the page and the change log are the goals' own.

| Part of the plan | Where it lives |
|---|---|
| What you said | the goal's statement, word for word. Claude can't change it on its own. On a plan a view suggested it says so instead. |
| Thesis, and what would end it | a `thesis` node. Its checks are what ends the plan. It can lean on an open thesis in the ledger, and ends if that one breaks. |
| Timeframe, account, last day, what happens at the end | `plan` on the goal |
| Steps, in order | `action` nodes with a `step`: what to do. The node's checks are what it waits for. |
| Every change, and every step done | the goal's log: who, when, why |

A plan is a setup with several steps, and shows with the others on Research, Plans ([setups.md](setups.md)). You ask for one in
words, or start one that the HTF or LTF view suggests. One entry at a price you name is a setup with one step, and one exit
within 30 days is a waiting instruction (`docs/say.md`).

## No price is ever stored

A step says how to find its level, and the desk reads it when it acts.

- **Levels:** the high or low of yesterday (`day_low`), of last week (`week_high`), or of the last 2 to 30 days (`20d_low`). Only whole days and weeks, in UTC.
- **Stops:** at one of those levels, with room in ATRs; a number of ATRs away; past the biggest or nearest liquidation cluster; or at the entry.
- **Conditions:** price against one of those levels, now or on a 1h, 4h, daily or weekly close; how far the trade is from its entry; and every check a goal already has, such as funding, open interest, liquidations and the macro gate.

A price typed into a step is refused. If you name one, Claude says so and offers the nearest level it can read.

## What a step can do

`open`, `stop`, `trail`, `reduce`, `close`. Each works at market. An `open` says what it may lose as a % of the
account, and the engine sizes it with every limit it has. On a 1d or 1w plan it has **no take profit**: the exit is yours, or a later
step's. On a faster chart it needs a target, as a multiple of the way to the stop. Longs and shorts work the same way.

A stop only ever tightens. If the one there is already better, it stays.

**No adding to a trade.** The engine keeps one trade per coin on every account (`same_coin`), so a second `open` is refused when the plan is
written unless a `close` comes before it. A coin can have many plans, and one that is ready while another has the coin waits for it
([setups.md](setups.md), "Two plans, one account"). Taking some off, moving the stop, getting out and going in again all work.

## How it runs

1. **The watch** looks about every 5 minutes. It first checks what would end the plan, then the first step not done yet. No data is never a
   yes, and nothing opens while something that would end the plan can't be read.
2. **The order loop** claims a step whose conditions hold, reads the levels, sizes it and sends it to the paper account. One more than 15
   minutes old goes back to waiting.
3. **If the agent key that wrote or last changed it was revoked or is past its last day**, the plan pauses before a step that
   opens. Steps that take risk off go on. When you let it go on, it is yours and the key no longer counts.
4. **If a step is refused**, the plan pauses and says why. It isn't tried another way. A coin that already has a trade isn't a refusal: the
   step waits, and its conditions are read again.
5. **Reviews** come round daily, weekly or as you said, through the goals' own review queue. Claude reads the plan against live data and
   may change what is left of it.

It ends when a check that ends it holds, its thesis breaks, its last day passes, the trade is closed or stopped out, or you end it. An open
trade then stays with its stop, unless you asked for it to be closed.

## What Claude can change on its own

In a review it can change, add, drop or reorder steps that haven't run, and add things that would end the plan. Each change is logged with its reason. It
can't do these without you, and puts them on the plan as an option for you to choose:

- risk more in total than the plan you asked for
- remove something that would end it, move its last day later, or change what happens at the end
- go on with a plan you paused
- change your words

It writes no probability, odds or conviction anywhere in a plan.

## One worked example

You say, on paper: *"I want to be long ETH over the next two months. Get in when it closes a day above last week's high and funding isn't hot, take
a third off when it's working, then let the rest run. Forget it if it loses the 20-day low."*

Claude writes a 1d plan, with a weekly review:

| | Does | Waits for |
|---|---|---|
| **Ends if** | leaves the trade with its stop | a daily close under the low of the last 20 days |
| **1. Start** | buys, risking 0.5%, stop 1.5 ATR away | a daily close over last week's high, funding under 20% a year |
| **2. Protect** | moves the stop to the entry | the trade 5% up |
| **3. Take some off** | closes a third | the trade 10% up |
| **4. Let it run** | trails the stop 8% behind the best price | the trade 15% up |

The risks, the ATRs and the percentages are Claude's picks where you gave none, and it says so.

- **Week 1.** No daily close over last week's high. Nothing happens. The level itself moves each Monday.
- **Week 2.** Thursday closes over it, but funding is hot, so it waits. Friday closes over it too and funding is back under 20%. Within minutes the desk reads the ATR, sizes the trade to lose 0.5% at its stop, and buys. No take profit is set.
- **Week 3.** The trade is 5% up, so its stop goes to the entry.
- **Week 4, review.** The daily swings have doubled. Claude moves step 3 from 10% up to 14% and logs why. It would also like to run the plan a
  month longer: that goes on the plan as an option, and waits for you.
- **Week 5.** 14% up, so it sells a third.
- **Week 6.** 15% up, so the stop trails. You sell when you want, or the trail does. The plan then ends and says so.

If week 2 had closed under the 20-day low instead, the plan would have ended with nothing bought.

A short is the same plan turned round: a close under last week's low, a stop above the price.

**On real prices.** This plan was replayed on hourly Hyperliquid prices of BTC, ETH and SOL over 200 days, long and short, from 7 starting weeks (29 Dec
2026). All 42 ran without stalling and 10 went through all four steps; 13 ended before buying or selling anything. With the stop under last week's low, 24 of 42 paused at the
first step, because that level was further away than the longest stop the desk allows. So the desk now tries the first step against the
market when a plan is written, and says if it would be refused. This tests that plans run, not that they make money.

## Later, on a real account

Not built. The design is that a step which opens a trade files a setup in the inbox with its levels read at that moment and an expiry, and a step that
gets out does what a waiting instruction does. Both then follow the account's mode, so nothing about modes, the guard or
`TRADING_ENABLED` has to change.

## Limits

- One coin and one side per plan. A coin can have any number of plans, on any charts and both sides. At most 12 steps, 366 days.
- The account's own limits hold when a step runs. If a level is further away than the longest stop allowed, the step is refused and
  the plan pauses.
- Steps trade at market. There is no TWAP or ladder inside a plan yet.
- It can't wait for news or an event, only for what the watch or the macro gate measures, on the coins the watch follows.
- The watch keeps 45 days of prices, so no level reaches further back than 30 days.
