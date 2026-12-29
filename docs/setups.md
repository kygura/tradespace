# Setups: one chain, one page

A view of the market (HTF or LTF) leads to setups. A plan is a setup with several steps. Everything here is one of those,
and it is all on one page: **Research, Setups**.

## The model

| | |
|---|---|
| **View** | The HTF view covers 1w, 1d and 4h. The LTF view covers 1h and 15m. They are two views and neither corrects the other. |
| **Setup** | A coin, a side, a chart, what it waits for, what ends it, and one or more steps. |
| **Its view** | Worked out from its chart in code (`src/desk/views.ts`), never stored and never chosen. A setup belongs to one chart, so to one view. |
| **Where it stands** | Waits for you, in the trade, waiting, or over. Worked out when it is read. |

## What each thing became

Nothing stored was moved. Each kind stays in the store that runs it, and the page reads them together (`src/desk/board.ts`,
`GET /api/board`).

| Was | Is now | Kept in |
|---|---|---|
| A chart reader's idea, a conjecture, your own setup | A setup with one step | the inbox (`desk:inbox`) |
| A plan that runs for weeks ([plans.md](plans.md)) | A setup with several steps | the goals (`goal:d:<id>`) |
| A plan nobody had asked for yet | A suggestion from a view, below | `desk:drafts:<view>` |
| A waiting instruction ([say.md](say.md)) | The next step of the trade it was given for, on that plan's view. On any other trade it has no chart, so no view. | `say:standing` |
| What the scan sized for the accounts | A setup with one step, already sized | the log (`desk:setups`) |
| A ticket saved on Trade | Still a ticket. It is an order written down, not an idea. | the journal |
| A goal that isn't a plan | Still a goal. It holds no trade. | the goals |

## Suggestions

When the routine rewrites a view it may send `drafts` with it (`PUT /api/v1/frames/:view`): plans of several steps that
follow from that view, in the shape of [plans.md](plans.md). So nobody has to come up with a plan from nothing.

- A draft goes through the same parser as a plan. No price, odds or conviction gets in, and its chart has to be one of the
  view's. One bad draft refuses the whole write, and the old view and drafts stay.
- Leaving `drafts` out changes nothing. Sending a list replaces the last one: the same draft stays as it was, one left out is
  withdrawn. There is no smallest or largest number, and none is a normal answer.
- A draft does nothing by itself. **Start on paper** runs the same checks as a plan asked for in words, and it is then a plan
  with the view it came from on it. **Drop it** takes it off, and it stays off for as long as the view repeats it.
- A draft goes when its last day passes or the coin thesis it rests on closes.

## The pages

| Page | Now |
|---|---|
| Plans, a long plan's page in Goals | Setups |
| Theses | Under Setups: "Coin theses" at the end of the page, each with its own page as before |
| Goals | Goals that aren't plans |
| Ideas | What the scan and the radar found, and what came of earlier calls |
| Today, Trade | As they were. Live setups and tickets there are shortcuts to act on one. |

Old addresses open the page that took their place (`web/src/lib/places.ts`).

## What didn't change

Plans run on the paper account only. The checker, the account modes, the guard and `TRADING_ENABLED` decide what they decided
before. Starting a suggestion on paper is the only new thing that can lead to an order, and it is a press by the owner.
