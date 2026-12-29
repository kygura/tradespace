# Plans: one schema, one page

Every coin has its own tree: its own research on two views, the narratives and thesis behind it, and any number of setups and plans that
follow. All of them can stand at once. It is all on one page: **Research, Plans**.
The code and the stored records say "setup" for a plan with one step. The page calls both plans.

## The schema

```
coin
├─ narratives      the open ones that name it, where it goes if each happens, and what each means for this coin
├─ thesis          the open one in the ledger, if there is one
├─ the paper trade one at most, and the plan it belongs to
├─ HTF view        1w, 1d, 4h: the coin's own research and bias, then any number of setups, plans and suggestions
└─ LTF view        1h, 15m: the same
```

| | |
|---|---|
| **View** | HTF or LTF. Two views, and neither corrects the other. Each coin has its own text on each (next section). |
| **Setup** | A coin, a side, a chart, what it waits for, what ends it, and one or more steps. A plan is a setup with several steps. |
| **Its view** | Worked out from its chart in code (`src/desk/views.ts`), never stored and never chosen. |
| **`narratives`** | The slugs of the narratives it comes from, any number or none. Each has to be open and name the coin when it is written (`src/desk/stories.ts`). |
| **`thesis_id`, `thesis_ref`** | The ledger thesis it rests on. If that one breaks, the setup or plan ends. |
| **Where it stands** | Waits for you, in the trade, waiting, or over. Worked out when it is read. |

A narrative says why a setup exists. It never opens, sizes, blocks, sides with or ends one. When it is over, what came from it goes
on by its own steps, and the page says the narrative is over. Its odds stay with the narrative.

The models read the tree with `setups_board` (`GET /api/v1/board`, `?coin=` for one) and write into it with `setup_submit`,
`plan_write`, the chart reads and the view's `drafts`. Longs and shorts are written, checked and shown the same way.

## Each asset's own research

**What is stored.** One record (`desk:research`), by coin and view: the bias (long, short or flat, a field of its own), the text with
its Levels table, one line on why it changed, when it was written, when it was last checked, and the price and ATR at that check.
At most 2,500 characters a text. The code is `src/desk/research.ts`.

**The bias has one home.** The page, the market-entry check, the chase and the on-chain alert read the field. No sentence is searched
for a bias, and a text with a BIAS line in it is refused. The desk's journal and `THESIS.md` can still state one, on a line that names
the coin ("BIAS BTC flat"). No research means no bias. So does research nobody has checked for two days (LTF) or two weeks (HTF).

**A text built from older data**, such as a first one written from a weekly report, says so with `data_as_of`. It counts as last checked
then, so its bias runs out from that date, the price it is measured against is that day's, and the routine comes back to it sooner. It
can't replace research that was checked later.

**Which assets.** Every one the watch follows (`radar/assets.json`), and any other coin while something is live on it.

**How it is written.** The routine asks `GET /api/v1/frames`. Code answers with the few texts to write in this run, each with the
reason, and the routine sends each to `PUT /api/v1/frames/<htf|ltf>/<coin>`. If the old text still holds it sends `{"same":true}`: the
words and their date stay, and only "checked" moves. A text comes due when

- it was never written, or a strong on-chain alert went against its bias;
- the price has moved 3 hourly ATRs (LTF) or 1 daily ATR (HTF) since it was last checked;
- a narrative on the coin opened or ended, or a new on-chain report came in (Bitcoin's HTF);
- a day (LTF) or a week (HTF) has passed.

Four a run at most (`DESK_RESEARCH_PER_RUN`), coins with something live first. The rest wait for the next run. Only the on-chain alert
wakes the routine for it. `DESK_ASSET_HTF_EVERY` and `DESK_ASSET_LTF_EVERY` change the week and the day.

**The two old documents** stay as the one shared place, "The whole market": the calendar, flows, funding, positions, with sources.
They have no bias, no coin's levels and no plans. What was in them isn't turned into research nobody did on a coin. Until the routine
rewrites them they show as they were, and no code reads a bias or a level from them. They come due every day (HTF) and every
4 hours (LTF), where it was 4 hours and 1 hour.

**Narratives.** An event stays one file, so its odds and dates are kept once. Each coin in it has its own `note`, which the page shows
under that coin.

**What it costs.** Counted on 30 days of candles for 15 of the markets in December 2026, the price moves and the daily and weekly limits
make about 25 LTF and 6 HTF texts due a day, about 31, or 35 with every followed market. The two old documents came due up to 30 times
a day, at up to 8,000 characters each. A coin's text is asked to stay under 1,500, and the shared ones, now up to 7 a day, under
3,000. So the routine writes fewer words than before and reads somewhat more. The first fill is about 30 texts, so about 8 runs. This is a count of texts, not a
measured bill.

## Proposed: every run refreshes every asset (not built)

The owner's words, December 29, 2026: "the idea is that with each run the model hydrates its view, its thesis, its data, its research on
every run, so that it can act with more actionable data." What follows is Claude's proposal.

- **Data, by code.** Before each run the server builds one short block per asset: price and where it sits in its day, week and month,
  trend by chart, funding, open interest, forced-exit clusters, open narratives. Each number has its source and time, and one that couldn't be read says so.
  The page shows it above the text. Most of it is measured already by the scan and the watch.
- **The read, by the model.** Every run gets every asset's block beside a short form of its research: the bias, the first sentence and
  the levels. It answers all of them in one call, "same" for most, and opens and rewrites only the texts the data changes. A thesis it no longer
  supports is revised the same way. The price and age rules above become a floor that forces a full look.
- **The limit of four.** It goes for texts the data changed. It stays for old and never-written ones, which can wait a run.
- **The weekly report.** The run looks for a newer one than the stored block, files it, and adds it to Bitcoin's HTF text and the shared
  document. What earlier weeks set and still holds stays. If the page can't be reached from the run, that is reported.
- **Cost.** For about 17 assets and 35 runs a day: roughly 6,000 more tokens read a run (data 2,500, research 3,500), about 210,000 a
  day, and about 200 more written a run, 7,000 a day. Rewrites stay near today's estimate. This is worked out from text lengths, not measured.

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
| A plan nobody had asked for yet | A suggestion from a coin's view, below | `desk:drafts:<view>` |
| The HTF and LTF documents | The shared facts about the whole market | `desk:frame:<view>` |
| A coin's line in those documents | Its own research, above | `desk:research` |
| A waiting instruction ([say.md](say.md)) | The next step of the trade it was given for, on that plan's row. On any other trade it shows under its coin with no chart. | `say:standing` |
| What the scan sized for the accounts | A setup with one step, already sized | the log (`desk:setups`) |
| A ticket saved on Trade | Still a ticket, under "Tickets" on Trade and in the Journal. It is an order written down. | the journal |
| A goal that isn't a plan | Still a goal. It holds no trade. | the goals |

## Suggestions

When the routine writes a coin's research it may send `drafts` with it (`PUT /api/v1/frames/:view/:coin`): plans of several steps
on that coin that follow from that view, in the shape of [plans.md](plans.md). So nobody has to come up with a plan from nothing.

- A draft goes through the same parser as a plan. No price, odds or conviction gets in, and its chart has to be one of the
  view's. One bad draft refuses the whole write, and the old view and drafts stay.
- Leaving `drafts` out changes nothing. Sending a list replaces that coin's last one: the same draft stays as it was, one left out is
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
