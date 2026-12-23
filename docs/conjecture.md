# Conjectures: trades the model starts

The model may start a trade when data backs it, never on its own conviction. The conjecture brings the market view. Code
holds none: no list of which side a fact favours, no fixed size for a big reading, no rule about where the market is. It
checks the inputs, and longs and shorts go through the same checks.

A conjecture is a setup in the setups inbox, tied to a thesis in the ledger, with its confirmation written as ledger
checks. It has no store of its own. Code: `src/desk/conjecture.ts` (schema and rules, pure), `src/chain/history.ts` (the
year of readings), `conjecture-store.ts` (submit), `conjecture-quote.ts` (narratives), `conjecture-run.ts` (the desk's pass).

## What it brings, and what code checks

| Input | What code requires |
| --- | --- |
| `side`, `timeframe` (4h, 1d, 1w), `horizon_h` | 3 to 20 bars of that chart. The horizon sets how far back readings are compared, how far price can be expected to go, how old news may be and how long the order rests |
| `crowd`: `with`, `against` or `none`, and `why` | code reads the crowded side from the trapped-side map, under 2h old and sourced, and the stance has to match. None is favoured. The `why` is recorded, not judged |
| `not_priced_in`: a fact, over `window_d` days, reading `high` or `low` | it exists, is fresh, the window fits inside the horizon, and the reading is in the outer fifth of its own past (20 horizons back, 90 to 365 days, at least 10 separate windows) |
| or an event | on the calendar, inside the horizon |
| or a page and a sentence | the sentence is on a known publisher's page, word for word, dated inside the horizon |
| `why` | written down. **Code does not check that the reading favours the side** (below) |
| `zone`: where it trades | a level that exists now, within reach: ATR of the chart times the square root of the horizon's bars |
| `entry`: `at_level` or `on_confirmation` | `at_level` rests the limit before the confirmation, on 1d and 1w only |
| `confirm`: a level and a flow | a listed level on the trade's side and in reach; OI falling with price going the trade's way, funding sign, or the other side liquidated |
| `kill`: what proves it wrong | a listed level past the zone and the entry, not already traded, at least 1 ATR of the chart away, no farther than reach or than the accounts allow. It is the stop |
| `target`, optional | beyond the entry. Left out, the stop trails and the owner sells |

The crowded side code read is stamped on the conjecture with its sources, next to the stance the idea took.

Levels are ids, never prices: on-chain (`chain:...`), the chart's own (`PDH`, `PWL`, equal highs...), `round:<price>`, and
`range:<4h|1d|1w>:<bars>:high|low`, the edge of the last so many closed bars. Shorting the top of a range is a conjecture like
any other, with its own range, chart, timing and kill. So is buying the bottom of one.

There is no field for a probability, a confidence, a size or a typed price. An unknown field is refused.

## The facts

Daily, no side attached: `realized_loss`, `realized_profit`, `lth_supply`, `exchange_net`, `etf_flow`, and price against a cost
level (`price_vs_realized`, `price_vs_sth`, `price_vs_lth`, `price_vs_true_mean`). ETH has `exchange_net`, `etf_flow` and
`price_vs_realized`. Flows are summed over the window, supply is its change, price against cost is averaged.

A state that has lasted most of the year is not unusual, so it cannot carry a trade by lasting.

**What code cannot check: that the reading favours the side.** Coins leaving exchanges can be argued either way, and code
accepts both when the rest holds. The argument is stored in `why` and the outcome is recorded next to it.

A model can also look for a window or a horizon that makes a reading look unusual. The window must fit the horizon and the
same horizon sets the order's life and the stop, which limits that and does not end it.

## What is still fixed, and why

| Fixed | Value | Why |
| --- | --- | --- |
| Unusual | outer fifth, 10 separate windows | a statistical cut, the same for every fact and side |
| Noise | stop at least 1 ATR of its chart; two prices within 0.1 ATR are one place | measured from current volatility |
| Reach | ATR times the square root of the bars | how far prices that wander usually get; a resting order is dropped at 1.5 times that |
| Horizon | 3 to 20 bars | shorter is noise on that chart, longer has too little history |
| Freshness | the longest pause the series normally takes, plus 48h to publish | follows each source |
| What counts as crowded | the map's cut, in the coin's own units | `src/watch/forced.ts`, the same for longs and shorts |
| 4h waits for its confirmation | | the owner asked to rest first on daily and weekly only |
| Widest stop | 8%, 25% on 1w | account limit |
| Farthest entry, in the engine | what 20 bars usually cover, on 1d and 1w | follows volatility; it applies to the owner's setups too |
| BTC and ETH, one conjecture per coin | | the owner's start |
| Trailed stop | behind a swing of 2 bars each side, 0.1 ATR | how a swing is drawn |

The size of the confirming flow (`pct`, `usd`) is an input that is not yet compared with its own past.

## After it is accepted

- **Size** comes from each account's limits and the stop. With no target there is no R:R, so the size is the policy risk.
- **Mode** is the account's: `dry` follows it on paper (filled only when price trades through
  the limit; the result in R is after fees, slippage on stops and market exits, and any part taken off early), `approve` asks, `auto` sends, and only with `TRADING_ENABLED`.
  An approval waits 4 hours, as for any order; one that lapses ends the conjecture.
- **Resting:** kept, moved or cancelled every poll. It moves only to where an on-chain zone went (0.1 ATR or more), with the
  same stop and never more coins. It is cancelled when a side other than the one it was written on is crowded (for `none`, when any crowd forms), the reading is back in the
  ordinary half of its past or goes stale, the thesis breaks, price runs too far, or it expires. A cancel that fails leaves the order and its stop alone
  and tries again.
- **Open, no target:** the stop follows swings of its own chart formed after the entry, tighter only. The owner gets one ping
  when the crowd is no longer where the idea said, when price reaches a likely end of the move, when the fact or thesis goes, and when the confirmation
  arrives. Nothing sells for the owner except the stop.
- **Open, with a target:** stop and target rest at the exchange.
- **The model** can ask to cancel, reduce by half, or close. It cannot move a stop away or add. On an account not set to
  `auto` the request, or a trailed stop, reaches the owner as a ping to do by hand.
- One conjecture per coin. The owner's own setups are never replaced or edited by one.

## What it learns from

Every conjecture, refused ones too, ends up in the trade record (`src/desk/cases.ts`, `docs/desk.md` "The trade record").
When one ends, code writes which of its four parts held: the crowd, the fact, the confirmation, the kill. The routine then
writes why. Ask the catalogue with an idea on it (`side`, `timeframe`, `stance`, `zone`, `fact`, `reading` or `event`) and
`past` shows the closest past ideas, winners next to losers. `different` on the submit says what is different this time.

It informs and decides nothing. The past is read after the verdict, no rule reads it, a record that cannot be read changes
nothing, and a missing `different` is asked for after the conjecture is accepted (`POST /api/v1/conjectures/<id>/different`).
`test/conjecture.test.ts` holds it to that: twenty straight losses on an idea leave its verdict, its order and its size as they were.

## Tools

`conjecture_catalog` (what can be cited, each fact ranked over several windows for the horizon you ask for, and what is missing), `conjecture_submit`, `conjecture_request`; REST in
README.md. `CONJECTURE_SOURCES` adds publisher hosts for narratives (comma separated).

## Tested on

`backtest/conjecture-summer/README.md`: the past summer, a check of the mechanics only.
