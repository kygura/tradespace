# Plans: one schema, one page

Every coin has its own tree: the two views of it, the narratives and thesis behind them, and any number of setups and plans that
follow. All of them can stand at once. It is all on one page: **Research, Plans**.
The code and the stored records say "setup" for a plan with one step. The page calls both plans.

## The schema

```
coin
├─ narratives      the open ones that name it, and where it goes if each happens
├─ thesis          the open one in the ledger, if there is one
├─ the paper trade one at most, and the plan it belongs to
├─ HTF view        1w, 1d, 4h: its bias on the coin, then any number of setups, plans and suggestions
└─ LTF view        1h, 15m: the same
```

| | |
|---|---|
| **View** | HTF or LTF. Two views, and neither corrects the other. Each is one document for the whole market; the coin's bias is read out of it. |
| **Setup** | A coin, a side, a chart, what it waits for, what ends it, and one or more steps. A plan is a setup with several steps. |
| **Its view** | Worked out from its chart in code (`src/desk/views.ts`), never stored and never chosen. |
| **`narratives`** | The slugs of the narratives it comes from, any number or none. Each has to be open and name the coin when it is written (`src/desk/stories.ts`). |
| **`thesis_id`, `thesis_ref`** | The ledger thesis it rests on. If that one breaks, the setup or plan ends. |
| **Where it stands** | Waits for you, in the trade, waiting, or over. Worked out when it is read. |

A narrative says why a setup exists. It never opens, sizes, blocks, sides with or ends one. When it is over, what came from it goes
on by its own steps, and the page says the narrative is over. Its odds stay with the narrative.

The models read the tree with `setups_board` (`GET /api/v1/board`, `?coin=` for one) and write into it with `setup_submit`,
`plan_write`, the chart reads and the view's `drafts`. Longs and shorts are written, checked and shown the same way.

## Several at once: one worked example

| BTC | From | Side, chart | Waits for |
|---|---|---|---|
| Plan "Buy the held low" | LTF view, a custodian moving its coins | long, 1h | yesterday's low holding on a 1h close |
| Plan "Sell the failed high" | HTF view, a hot jobs report | short, 1d | a daily close under yesterday's low |
| Setup from the weekly chart | HTF view | short, 1w | price back at the top of the range |
| Suggestion "Short if the range breaks" | HTF view, a hot jobs report | short, 1d | you, to start it |

1. All four stand together. None is "against" another.
2. The 1h close comes first. The long goes in and has the account's BTC trade.
3. Two days later the daily close comes and the short is ready. The long is still on, so the short **waits**. Its log says so once.
4. The long is stopped out. Within minutes the desk reads the short's conditions again, live. If the close still holds, it goes in. If
   price has moved back, it doesn't.

## Two plans, one account

An account holds one trade a coin, in either direction. That is the engine's own check (`same_coin`) and nothing here changes it: a
long and a short on one account would only cancel out.

- The plan that is ready first gets the coin. If two are ready in the same look, the one started first does.
- The others keep running and wait. They don't pause, and nothing is queued: their conditions are read fresh each time.
- A trade on paper that no plan opened holds them back too.
- The cost: a plan can miss its entry while another has the coin.
- Only the very same plan twice is refused: same coin, side, chart, steps and ends.
- In the inbox, a new setup replaces the live one on the same coin, side **and chart**. Another chart's stays. A setup of one step that
  fires while the coin has a trade is refused by the engine, as before.

## What each thing became

Nothing stored was moved, and nothing has to be. A setup or plan from before has no `narratives`, so it shows under its coin and its
chart's view with none named, until one is added (`setup_update`, or `update_plan` on a plan). Each kind stays in the store that runs it, and the page reads them together (`src/desk/board.ts`,
`GET /api/board`).

| Was | Is now | Kept in |
|---|---|---|
| A chart reader's idea, a conjecture, your own setup | A setup with one step | the inbox (`desk:inbox`) |
| A plan that runs for weeks ([plans.md](plans.md)) | A setup with several steps | the goals (`goal:d:<id>`) |
| A plan nobody had asked for yet | A suggestion from a view, below | `desk:drafts:<view>` |
| A waiting instruction ([say.md](say.md)) | The next step of the trade it was given for, on that plan's row. On any other trade it shows under its coin with no chart. | `say:standing` |
| What the scan sized for the accounts | A setup with one step, already sized | the log (`desk:setups`) |
| A ticket saved on Trade | Still a ticket, under "Tickets" on Trade and in the Journal. It is an order written down. | the journal |
| A goal that isn't a plan | Still a goal. It holds no trade. | the goals |

## Suggestions

When the routine rewrites a view it may send `drafts` with it (`PUT /api/v1/frames/:view`): plans of several steps that
follow from that view, in the shape of [plans.md](plans.md). So nobody has to come up with a plan from nothing.

- A draft goes through the same parser as a plan. No price, odds or conviction gets in, and its chart has to be one of the
  view's. One bad draft refuses the whole write, and the old view and drafts stay.
- Leaving `drafts` out changes nothing. Sending a list replaces the last one: the same draft stays as it was, one left out is
  withdrawn. The same draft naming other narratives keeps its date. There is no smallest or largest number, and none is a normal answer.
- A draft does nothing by itself. **Start on paper** runs the same checks as a plan asked for in words, and it is then a plan
  with the view it came from on it. **Drop it** takes it off, and it stays off for as long as the view repeats it.
- A draft goes when its last day passes or the coin thesis it rests on closes.

## The pages

| Page | Now |
|---|---|
| Setups (its name until the end of December 2026), a long plan's page in Goals | Plans |
| Theses | A coin's thesis is with the coin on Plans, a theme's near the end. Each has its own page as before |
| Goals | Goals that aren't plans |
| Ideas | What the scan and the radar found, and what came of earlier calls |
| Today, Trade | As they were. Live setups and tickets there are shortcuts to act on one. |

Old addresses open the page that took their place (`web/src/lib/places.ts`).

## What didn't change

Plans run on the paper account only. The checker, the account modes, the guard and `TRADING_ENABLED` decide what they decided
before. Starting a suggestion on paper is the only new thing that can lead to an order, and it is a press by the owner.
