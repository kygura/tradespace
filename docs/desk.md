# The desk (`bun run desk`)

An agentic trading loop for the owner's prop-firm evaluation accounts, ported from the propr-desk agent and retargeted
from the Propr paper competition (indices, gold, oil, ranking by P&L) to crypto perps and **passing evaluations**:

1. Accounts come from two sources only: Propr's API (every active Propr account, live) and the hand-listed
   `accounts` of `radar/desk-accounts.json` (accounts with no API, Breakout), each `"status": "active"` (setups and
   sizing) or `"breached"` (never sized for, left out of the routine's profiles). The hand list is empty since 21 Dec
   2026: the Breakout 10K and 25K evaluations are breached and removed. `GET /api/public/accounts` serves
   the combined active list, with balances only for a reader with a key (`src/desk/accounts.ts`). Breakout has **no API**: for a Breakout account the
   desk sends fully sized, rule-checked **tickets**; the owner places them by hand and reports the fill. Adding one is
   a line in `accounts`: `{ "id": "...", "label": "...", "profile": "breakout-eval", "size": 10000, "status": "active" }`.
2. Pass, withdraw the profit as USDC, buy **Propr** evaluations with it (`bun run desk path`).
3. Propr has an API. With `propr.fromApi` on, every active Propr challenge or funded account the key can see is read
   from it hourly (`src/desk/propr-accounts.ts`); one the API stops listing (breached, closed) drops out by itself. Orders go through the repo's Propr agent path (`src/core/propr.ts`) and its order gateway (`src/orders/gateway.ts`: his journal limits before every entry),
   dry run unless `TRADING_ENABLED=true`.

Passing matters more than profit size: a breached daily limit or drawdown floor ends the account; a slow week costs nothing.

## Architecture

| File | What it does |
|---|---|
| `src/desk/types.ts` | Shared contract: accounts, rules, state, intents, tickets, sizing. |
| `src/desk/rules.ts` | `radar/desk-accounts.json` → hand-listed accounts with the firm's rules, profiles, Propr policy. |
| `src/desk/accounts.ts` | The combined list (Propr's API + active hand-listed accounts) for `/api/state` and `GET /api/public/accounts` (balances only with a key). |
| `src/desk/risk.ts` | Room under the daily limit and the floor after every open stop and unconfirmed ticket; sizing per account (risk %, fixed leverage, position caps, near-target protection); the hedge ban; stop moves only tighten. |
| `src/desk/ledger.ts` | One JSON state per account in `DESK_STATE_DIR` (balance, positions, unconfirmed tickets, history, closes). |
| `src/desk/alerts.ts` | Ticket texts; delivery through the signal queue (one channel to the owner, see below). |
| `src/desk/path.ts` | The funding path Breakout → USDC → Propr evaluations. |
| `src/desk/loop.ts` | Config, spend ledger, fingerprint gate, wake triggers, routing, screener, decider tool loop, rules-only mode, upkeep alerts. |
| `src/desk/tools.ts` | The decider's tools and the one code path every entry takes: guards → sizing per account → ticket → broker. |
| `src/desk/prompt.ts` | System prompt (eval-passing mindset, each account's rules), the live room text, the screener prompt. |
| `src/desk/broker*.ts` | `manual` (record + alert, idempotent per ticket) and `propr` (adapter onto `src/core/propr.ts`). |
| `src/desk/verdicts.ts` | Routine mode: the routine's fresh take verdicts → entry intents for `proposeOpen`. |
| `src/desk/setups.ts` | The setups log (`desk:setups`): every entry built or refused, one record per account, read by the web app and the routine. |
| `src/desk/main.ts` | Wiring and the forever loop: poll, upkeep, wait for a wake, tick; health endpoint. |
| `src/desk/cli.ts` | `bun run desk ...` commands. |

### One tick

Every `DESK_POLL_SECONDS` (60) the loop reads Hyperliquid mids and runs **code-only upkeep**: expire tickets past their
time, mark positions to market (Propr: read the balance from the API), and alert once when a price crosses a position's
stop or target (the ledger learns of a fill only from the owner), when the worst case of all stops leaves less than the
account's buffer to the daily limit or the floor, or when the target is reached. Then it looks for **wake triggers**
(below the position alerts).

**Position alerts** (`src/desk/position-alerts.ts`, from hypertrade's desk triggers): every poll, a position without a
stop covering all of it (urgent) and one with 25% or less of its entry-to-stop distance left (high). For a Propr account
the desk reads Propr's own positions when `PROPR_API_KEY` is set (GET positions every poll; GET orders, for the stops,
when the positions change or every `DESK_PROPR_ORDERS_EVERY`), an account read from the API by its own id. A Hyperliquid
account is read the same way with its key, and stays watched while the desk can't list or size it. A failed read skips
that account for the poll. Every other account uses the ledger's positions (what the owner reported). Each key waits `DESK_POSITION_ALERT_COOLDOWN` (3h) before it is sent
again; a moved stop is a new key. The keys sent, and the upkeep alerts' "sent once" keys, are kept in `alerts.json` in
the state dir, so a restart resends nothing.

**Room on a Propr account** is the equity Propr reports, less what its open positions and resting entries lose at their
stops, less the floor. Propr's `balance` leaves out the margin an isolated position locks, so it is never used bare
(`proprFigures`, src/exec/propr.ts). Positions the owner opened by hand count for room, free margin, the hedge ban and
the open-trade cap when one is set; one without a stop means no new ticket.

**Dry mode** (`TRADING_ENABLED` not `true`) still sends the alerts about positions already open and the account's room: no stop, near
the stop, stop or target crossed, room under the buffer, target reached. The owner placed those positions, and an alert
is not an order. Only the alerts about the desk's own tickets (an expired ticket) stay in the journal, marked
`(dry: not sent)`. `--once` reads nothing at Propr and sends and writes nothing.

The near-stop alert is for the owner; the routine's "price near a stop" wake stays ATR-based (`DESK_NEAR_ATR`).

Wake triggers:

| Trigger | Tier |
|---|---|
| A position opened, closed or resized (`fill`), or its stop removed (`nostop`) | hard |
| A balance move with no position change, worth at least half of what that account risks on one trade (`balance`) | hard |
| A stop set or moved (`stopmove`), a ticket sent, skipped or expired (`ticket`) | soft |
| A move of 2 × `DESK_MOVE_ATR` × the 1h ATR since the last tick (BTC, held coins, radar coins) | hard |
| Price within `DESK_NEAR_ATR` × ATR of a position's stop or target; a position without a stop | hard |
| An account's daily reset within `DESK_RESET_WARN_MINUTES` with risk open | hard |
| A smaller move (1 × `DESK_MOVE_ATR`), price at an unconfirmed ticket's entry | soft |
| An unconfirmed ticket's entry the market ran 1 × the 1h ATR away from, in the trade's direction (re-armed under 0.5 ATR) | soft |
| A fresh radar idea at or above `DESK_MIN_IDEA_SCORE`, a new medium/high watch signal | soft |
| The review backstop every `DESK_REVIEW_MINUTES` | soft |

Book changes (`src/desk/book.ts`) compare the positions Propr itself holds, hand-placed trades included, or the ledger's on
an account with no API. The reason names the account, side, coin, size, entry, stop (or `NO STOP`) and the balance before
and after. Smaller balance moves (funding, rounding) and the daily reset of the day-start balance wake nothing.

### Routine mode (the default)

With `DESK_DECIDER` unset or `routine` the loop calls no model. The same triggers decide whether a wake is worth sending;
a wake goes on the signal queue as one `desk_wake` item (high when a trigger is hard, medium otherwise) with the desk's
snapshot in its detail, and the watch wakes the "tradespace events" routine with it through the routine's API trigger,
which runs on the owner's plan usage, not API credits. A high one wakes past the 10-minute floor; watch signals are not
re-sent (the watch already queued them) and a review or a startup with nothing open is skipped. The fingerprint gate and
`DESK_MAX_DECISIONS_PER_HOUR` still hold (open-risk triggers exempt). Every 2m the loop checks the version of the
routine's verdicts (`signals:verdicts`, one small command) and reads the document only when it moved (a take only
goes stale with time, never fresh, so an unchanged document has nothing new): a fresh `take` (under 30 minutes old) with a kill and a target goes through the guards and
sizing below as a limit at the better of the mark it was judged at and the mid, one ticket per enabled account; a take
without both levels is journaled as not ticketed. A take is sized and logged, never sent: what may open a trade is the
owner's setup or a conjecture (docs/conjecture.md).

### API mode (`DESK_DECIDER=api`)

Hard triggers run the **decider** (`DESK_DECIDER_MODEL`, default `claude-opus-5-5`) with the tools. Soft ones first ask the
**screener** (`DESK_SCREENER_MODEL`, default `claude-haiku-5-5`) for a JSON yes/no on a compact snapshot. Every call is paid
into `spend.json` per UTC day against `DESK_DAILY_BUDGET_USD`: from 80% only triggers about open risk (fills, stops,
targets, a missing stop, a manual tick) still run, from 100% nothing does; an unreadable spend file counts as spent until
midnight. At most `DESK_MAX_DECISIONS_PER_HOUR` decider runs an hour (open-risk triggers are exempt). A review with nothing
material changed since the last evaluation (same book, thesis and radar ideas, no 0.5 ATR move on a held coin) is
skipped for up to `DESK_MAX_IDLE_MINUTES`; a restart within 20 minutes with the same book is free.

The **radar** is the repo's own scan (`src/scan.ts`: ideas, features, regime, narratives) over the crypto coins of
`radar/assets.json`, re-run every `DESK_SCAN_MINUTES`, plus the watch's signal queue when the desk's store is configured.
It carries one `VOL` line a coin, the shared daily volatility read (docs/volatility.md).

### Guards on every entry (LLM or rules-only)

The desk's own judgement (price and chase gating, the entry quality read, the breakeven check, the event blackout, the
duplicate-ticket skip, margin reclaim) decides whether to act and shapes one intent; the execution engine
(`src/engine/run.ts`, through `src/desk/engine.ts`) sizes and checks it on every enabled account (or `accounts`) and sends
it as each account's stored mode says. The desk's stop guards still apply, as the engine's desk limits: stop at least
`DESK_MIN_STOP_ATR` (1) × the ATR14 of the setup's own timeframe from the entry (`timeframe` on a verdict, an inbox setup,
`propose_order` or `propr_place_ladder`: 15m, 1h, 4h, 1d or 1w; with none it is the 1h ATR, and the check, the preview
and the ticket's warnings say so; a named timeframe whose ATR cannot be read is refused, never swapped for the 1h) and at
most `DESK_MAX_STOP_PCT` (8%), or 25% for a `1w` setup (`WEEKLY_MAX_STOP_PCT`, src/engine/checks.ts): one weekly ATR ran up
to 17% on BTC, 20% on ETH and 24% on SOL from September to December 2026, so under 8% no weekly stop could pass both. The
dollar risk per trade does not change, a wider stop is a smaller position. The liquidation check still applies: at
Breakout's fixed leverage it allows a stop up to about 4% on BTC (10x), 8% on ETH and SOL (5x) and 13% on HYPE (3x), so
weekly setups on these fit Propr only. Each order line also says what the stop is worth in normal days
(`stop_vs_day_range`, docs/volatility.md): context that never refuses. A limit must also rest (a limit
through the mid is refused, so a chase goes in at market) and sit within `DESK_MAX_ENTRY_AWAY_PCT` (4%) of the mid, or on `1d` and `1w` as far as 20 of those bars usually cover (ATR times the square root of 20). There
is no count or time limit (no entries a day, no cooldown after a loss): only total-risk limits. The engine sizes
the ticket per enabled account (R:R after fees to the first target: full size from the account's `minRR`, shrinking
smoothly toward zero under it, refused only with no reward after fees; room after every stop, the buffer, max open trades, Breakout's fixed leverage per coin, the firm's position caps, risk cut near the target) and refuses a side
opposite to anything another desk account holds or has unconfirmed (hedge ban). The same idea is not ticketed twice
while its ticket is unconfirmed. Tickets expire after `DESK_LIMIT_TTL_MINUTES` (240) for limits and
`DESK_MARKET_TTL_MINUTES` (15) for market orders; the decider may set `expiry_min`.

R:R is fuzzy, with no hard cutoff (owner, 9 Dec 2026: a high-probability setup at 1.8 or 1.9 to 1 is still taken; 13 Dec
2026: "No hard cutoffs"). Each account's policy has `minRR` (2: full size from here). Under it the risk is
`(rr / minRR)^2` of the policy risk (`src/desk/risk.ts` `rrSizeScale`), smooth and approaching zero as the R:R falls:
1.86 trades at about 86% size, 1.2 at 36%, 1.0 at 25%, 0.5 at about 6%. Only an R:R at or under 0 after fees (no reward
to the first target) is refused, as invalid geometry. The ticket's checks and warnings name the share. An `rrFloor` left
in a config file is ignored. A setup's `riskScale` (code's own rung)
multiplies on top, and the room, buffer, near-target cut, leverage and position caps still cap the result.

Event blackouts, the race and competition end date, session windows and the desk-HTTP/Blob heartbeat of propr-desk were
not ported (crypto trades around the clock; there is no desk server for this loop).

### Rules-only mode

With `DESK_DECIDER=rules`, or `api` without `ANTHROPIC_API_KEY`, there is no LLM spend: on each wake the best fresh radar idea at or above the score bar goes
through the same guards and sizing as a limit at the better of its entry and the mid, one proposal a tick. The owner
still gets tickets at the bare minimum.

## The setups log (dry mode)

Every entry `proposeOpen` builds or refuses is one record per account on `desk:setups` (Upstash, newest first, 500
kept): source (Claude routine, radar rules, API decider), status (`dry`, `ready`, `refused`, `skipped`, `failed`),
coin, side, order type, entry, quantity, notional and the firm's leverage, stop, take-profits, $ risk and % of
balance, R:R, the room to the daily limit and to the floor before it and the risk as % of each, the trigger (which
signal, when, at what price, when the routine took it), the reason, the invalidation, the checks it passed, warnings and
when it lapses. A refusal before any account (no price, a guard) is one record with no account.

It is written in every mode. With `TRADING_ENABLED=false` it is the desk's only output: the owner reads it on
Today and per firm on Accounts, copies a ticket as text (for the order form or a chat with Claude) or opens it in the
Journal's plan form, and places what he wants by hand. The routine reads it with `GET /api/v1/setups`
(`account`, `status`, `limit`) to talk a setup over. `GET /api/setups` is the web app's read.

`GET /api/setups?state=live|ended|refused` (`src/desk/live-setups.ts`) sorts the log at read time and stores nothing. Live:
its time isn't up, the 1h candles since it was built touched neither the stop nor the first target, it wasn't replaced, and
its account is still active. Ended rows carry why: `stopped`, `target`, `replaced`, `account_closed` or `lapsed`. One setup
for several accounts is one row with `sizes`. When the candles can't be read a setup stays live with `unchecked`.

### Graded setups

`GET /api/setups?graded=1` (also `/api/setups/graded`, and `graded` on the agent's `setups_list` / `GET /api/v1/setups`)
grades every setup of the last `days` (default 30, at most 60) as if it had been placed as written
(`src/desk/grade.ts`, ported from hypertrade's outcomes, paper broker and journal excursions): setups-log records with
status `ready`, `dry`, `refused` or `skipped`, inbox setups that fired, were skipped or expired without a log record, and
conjectures that closed or were cancelled (a replaced one is left to its successor).
On Hyperliquid 1h candles: a limit fills at its entry if a bar reaches it before `expiresAt` (else 72h); a market entry
at the next 1h open. From the fill, the first touch of the stop or TP1 within the setup's own horizon decides the exit: the
horizon it was written with (a conjecture), else 10 bars of its chart (1d: 10 days, 1w: 10 weeks), never under 72h, which is
also what a setup that names no chart gets (the stop wins a bar
that holds both; in a limit's fill bar only the stop counts); neither, the close at the horizon. R is gross and net of the firm's
fee both ways (`src/journal/firms.ts` FEE, the higher firm's when the record has no account) and an assumed slippage per
market fill (BTC 2, ETH 3, SOL 5, other 10 bps); funding is not included. MAE and MFE are in R. A setup without an R
says why: `not_filled`, `not_yet_due`, `open` (MAE/MFE so far), `no_candles`, `bad_levels`. The summary groups the
distinct ideas (one record per account counts once) by source, side, status, setup type (`conjecture`, the owner's
first tag or `owner`, a radar setup's name, the signal kind a take answers), horizon, and type with horizon: net R with UTC-day clusters and a 95%
interval from 5 clusters, stop / target / time counts and an evidence line.

Final grades are written once to SQLite on the server's volume (`SETUP_GRADES_DB`, default
`<DESK_STATE_DIR>/grades.db`, `src/desk/grade-store.ts`) and later reads skip their candles; nothing goes to Upstash.
Without the server (Vercel) every read grades again. Setups with the routine's `p_target` (an inbox setup's read) and a
stop or target exit feed the calibration report as `desk_setup` groups (`setup:long`, `setup:short`), apart from the
verdict groups and the size scales. Not modelled: an inbox trigger, ladder rungs past the nearest, partial take-profits.

### The trade record

One case per trade idea, kept in the store (`desk:cases`, `src/desk/cases.ts`) after the setups log and the inbox have dropped
it: conjectures (refused ones when their levels are real), plans, and the desk's own setups, taken or not. The desk loop brings
it up to date every `DESK_CASES_EVERY`. The first pass fills it from the log and the inbox as they stand.

- **What happened.** The firm's own closed trade when there is one (from the journal's Propr sync, net, in R of the risk it was
  sized with), or the close the owner typed; else the desk's paper trade; else the grade as written. `basis` says which
  (`real`, `paper`, `as_written`), and the grade as written stays next to it.
- **Which part held.** For a conjecture, code checks the crowd, the fact, the confirmation and the kill from what the desk
  recorded while it watched.
- **After.** When a trade came off before its horizon was over, how far price then went its way, in R. It tells a right idea
  stopped out early from a wrong one.
- **Why.** The routine's words (`POST /api/v1/cases/:id/review`), saved as a `trade_review` in the agent journal linked to the
  case. It is asked again when price goes 1R its way after the reason was written.

**Similarity** compares five inputs: side, chart, the kind of place it trades, the evidence, the stance to the crowd. At least
three have to match. Price levels are left out, since they go stale; what an idea did not say is not compared. There is no list
of good or bad setups. The same source raising the same idea again within a day counts on the first case.

**Recall** (`past` on the conjecture catalogue and on `setup_get`) gives up to three that made money, three that lost and one
that never filled, closest first, with the counts and no rate. Nothing in the engine, the judge or the sizing reads it.

Read it on the Journal page (Trade record), or `GET /api/v1/cases` (`cases_list`). Not covered: partial closes are one result,
funding is only in a firm's own figure, and a Breakout trade is real only when the owner logs it.

### The chart on Today

Today's chart draws the setups as price lines, CoinGlass style, each label ending with its source
(`src/desk/chart-levels.ts`, ported in shape from hypertrade's coin page). `GET /api/levels?coin=BTC` (also the MCP tool
`levels_read` and `GET /api/v1/coins/:coin/levels`) returns, each with a `tag` and a `src` reading:

- the live setups' entry, stop and take-profits (`entry`, `stop`, `tp`): inbox setups that are logged, armed, held or
  open (an open one draws its fill), and setups-log entries that are `ready` or `dry` and not lapsed (`expiresAt`, or
  `window` after they were built when they carry none, default `1d`). The same levels sized for several accounts are one
  setup; a log entry that came from an inbox setup still listed is left to the inbox one. The web app's route draws only
  log entries that are live by `state=live` above; the agent's read goes by time alone.
- liquidation clusters (`liq`): the measured map in `stops:latest` (`liq`, crawled positions, with coverage) when it has
  the coin, else the watch's estimate from `watch:forced`, tagged `estimated`.
- stop clusters (`stops`) from the stop map in `stops:latest` (`docs/stops.md`).

It reads existing keys only and writes nothing. On the page a picker above the chart lists the coin's setups (the first
is drawn); "Show on chart" on a setups-log card draws that card. The Liq / stops toggle hides the clusters. Above the
chart a one-row perp header reads Hyperliquid from the browser: mark, oracle and premium, funding APR, open interest,
the next funding Hyperliquid predicts per venue (`predictedFundings`, scaled to a year by each venue's interval) and an
"At OI cap" badge (`perpsAtOpenInterestCap`), each call at most once a minute. A Premium pane (off by default) plots
fundingHistory's `premium` in basis points from the same call as the funding strip.

## The board

Every plan the model writes is a setup in the inbox with its own page (Research, Plans; [setups.md](setups.md)): each chart reader's ideas, the
run's own setups and its conjectures. The owner's own setups and plans from before the board carry no `plan` and go on as
before. Rules in `src/desk/plan.ts`, store in `src/desk/plan-store.ts`.

- **Same plan**: same coin, side, chart and trigger, every price within a fifth of the risk of the last one. Nothing is
  written and nobody is woken. A changed one is a new plan that takes the old one's place; one the chart's next read leaves
  out is withdrawn; one the owner dropped stays dropped for as long as it would have stood. A plan the owner armed or held
  is never altered. Two charts' setups on one coin and side are two setups.
- **The checker**: the run that wrote the plans starts one agent for all of them (`prompts/routine/checker.md`), with the
  packet from `GET /api/v1/inbox/checks`. Code works out the past fires of each trigger. Its answer is keep or drop with the
  strongest objection, for those levels only, and is refused on data over 30 minutes old. An edit to entry, stop, target or
  trigger clears it. One still missing after 30 minutes queues one wake.
- **What it holds back** (`planGate`): without an answer a plan can't be armed by an agent, and an armed one is not decided
  or, for a conjecture, not placed. A drop waits for the owner, who arms it anyway or drops it. A keep adds nothing: the
  decider, the guards, the sizing and the account modes come after it as before.
- **Its trigger**: a plan that waits for a close waits in code (`plan.waits`): the desk looks at the closed bars once a bar
  and keeps the time it came.
- **The score**: each checked plan is graded as written in the trade record, traded or not. At 20 finished plans, and each 20
  after, the desk queues one wake with what the kept ones made next to the dropped ones (`GET /api/v1/inbox/checker`).

## The manual Breakout workflow

1. A ticket arrives (the signal queue → the "tradespace events" routine → phone push, `docs/radar-watch.md`, "One push per
   event"): account, side, coin, order type and price, **quantity**, notional and the firm's fixed leverage, stop, targets,
   risk in $ and %, R:R, room left, the ticket id (`T7K2`) and its expiry.
2. Place it on Breakout exactly as written (quantity, limit price, stop, take-profit). Late or price gone: skip it.
3. Report back from the checkout (or the host's shell):

   ```sh
   bun run desk fill T7K2 --price 99480 [--qty 0.043]   # filled: creates position P-T7K2
   bun run desk skip T7K2                               # not placed
   bun run desk ack T8M3 [--price P]                    # a stop move / reduce / close ticket was done
   bun run desk close P-T7K2 --price 98510              # the position closed (stop, target or by hand)
   bun run desk balance breakout-10k-pro 10234.5 [--equity 10180]   # sync from Breakout's dashboard
   bun run desk status                                  # room, positions, unconfirmed tickets, spend
   bun run desk path                                    # Breakout -> USDC -> Propr
   ```

   The running loop sees the changed book at its next poll and wakes the decider (to manage the new position).
   Sync the balance from the dashboard now and then: fees and funding drift the ledger's estimate.

## Where a balance lives

The desk ledger is the one home for an account's live balance: `DESK_STATE_DIR/<id>.json`, mirrored on every save to
`desk:state:<id>` in the store. An account's `lastRead` in `radar/desk-accounts.json` (the owner's dashboard read) only
seeds a new ledger, and replaces its figures when the read is newer and the account is flat; `bun run desk balance`
and `POST /api/desk/balance` set it directly. Everything else that shows a balance reads the ledger's copy in the store
through `src/desk/balances.ts`, and says where the number came from (the ledger, the dashboard read before the desk has
written a ledger, or the starting size): the journal's `/api/state` (`desk.accounts`, the web app's Accounts page) and,
through the desk's own account view (`desk:inbox:state`), the agent's `setups_inbox` tool. The journal's own per-firm
balance (`stats`, from logged trades, one `breakout` and one `propr`) is legacy: it cannot tell two Breakout accounts
apart and is kept only for the gate's per-firm checks until those move to the desk.

## Propr accounts: by hand, or from its API

Since 13 Dec 2026 the `propr` block's `fromApi` is on and every Propr account comes from the API as `propr-<id>`; on Ample `PROPR_API_KEY` sits encrypted in
`/data/secrets/secrets.enc` (`src/server/secrets.ts`). From 8 to 13 Dec it was listed by hand as `propr-10k-pro` with the
`propr-eval` profile (manual broker, rules from platform `propr` and plan `pro`); the loader refuses a hand-listed Propr
account while `fromApi` is on, since the API would list the same account again. Either way the broker stays manual and
dry while `TRADING_ENABLED` is not `true`.

With `fromApi` on, Propr accounts are not written into `radar/desk-accounts.json`. With `PROPR_API_KEY` set, the desk reads every active
challenge and funded account the key can see (`GET /challenge-attempts`, then `GET /accounts/{id}` for the balance), at
start and every hour (`src/desk/propr-accounts.ts`). Those two reads are the only calls it makes for this, so listing
accounts can never place, change or cancel an order. Each account gets:

- **size and stage** from the API (an active challenge is an evaluation, a passed one is funded);
- **plan** (target and floor) from the challenge's name; if the API doesn't name one, `PROPR_PLAN`, else the strictest
  floor Propr sells (Turbo, 3%), so the desk never sizes against a floor lower than the real one. The journal says which;
- **policy** from the `propr` block of `radar/desk-accounts.json` (0.5% a trade, 2 open, full size from R:R 2, shrinking smoothly toward zero under it with no cutoff);
- **one account's own limits**, when it needs different ones: `propr.accounts["propr-<id>"]` in the same file takes
  `floorBufferPct` (the room kept over the drawdown floor, % of the start) and `probation` (`false`: no lock when equity
  falls halfway to the floor). They hold for that account alone; the firm's floors and the risk per trade are not among
  them, and an unknown name is an error;
- **balance** read now; it replaces the ledger's figures while the account is flat.

An account the API stops listing is disabled. While `TRADING_ENABLED` is not `true` (dry mode) its setups go to the setups
log like any other account's and nothing is sent. With `TRADING_ENABLED=true` the account's trade mode decides the rest: in **Dry run** (the default) nothing is sent, not even a cancel or a close; in **Ask me first** each ladder
waits in the desk's **Orders to approve**; only **Automatic**, switched on for that account on the desk, sends. The kill
switch (`PROPR_KILL`, the desk's pause) refuses entries but not closes or cancels, which still go out live (see README, "Trading state"). Stop moves and partial reduces have no Propr API path here: they
go to the phone like a Breakout ticket. Each account reads and trades its own Propr id; the environment names no account.

Breakout has no API: an active Breakout account is listed in the file, added and marked breached only when the owner says so, with the owner's last dashboard read in `lastRead` (balance, equity,
`dayStartBalance` if it differs from the balance, `readAt`). A newer read there replaces the ledger's figures while the
account is flat; `bun run desk balance <id> <balance> [--day-start D]` does the same from the shell.

## Parity with propr-desk

propr-desk was the first version of this desk. Its whole feature set now lives here, except the competition race profile. Excluded on purpose: the leaderboard and prize line (`race.ts`), the rung bonuses for being behind the prize line or inside the prize zone, the +1 index rung, the 40x target leverage, the 5 to 35% risk ladder, and "high bar trades at full size". propr-desk itself is read-only and is not run.

How the thesis fits with the HTF and LTF documents: propr-desk had one `THESIS.md` split by asset, with a Levels table whose columns name the markets. Here each asset has its own HTF (1w, 1d, 4h) and LTF (1h, 15m) research with its bias in a field and its own Levels table (`src/desk/research.ts`, [setups.md](setups.md)), and the desk keeps its own `THESIS.md`. Code reads both through the same level reader (`src/desk/levels.ts`). The shared HTF and LTF documents hold facts about the whole market and feed neither.

| propr-desk | Tradespace |
|---|---|
| Per-asset THESIS.md Levels and BIAS | `levels.ts`: `thesisLevels`, `thesisZones`, `parseBias`, swings from 4h and daily candles |
| Entry at a level | Only where the setup waits for one (`setups.ts` `ENTRY_AT`, or `level` on `propose_order`), checked by `quality.ts` `assessEntry`. propr-desk asked it of every entry. |
| Confidence 0 to 5 and risk rungs | `confidence.ts`. Rungs are configurable per account (`policy.riskRungs`) or by `DESK_RISK_RUNGS`. |
| Event blackout and volatility windows | `gateFor` in `tools.ts`; wired into entries, the snapshot and the decider |
| Level-proximity wakes, session-open reactions, quiet and active regimes, soft-trigger persistence and cooldown | `wakes.ts`: `deskWakes`, `createSoftGate`, `regimeOf` |
| Self-tuning wake thresholds | `wakes.ts` `planTune` and `tuneStore`, through the `tune_wakes` tool, twice per UTC day within `TUNE_BOUNDS` |
| Narrative flip wakes | `wakes.ts` `narrativeFlips` |
| Breakeven stops | `breakeven.ts`. `breakeven_at` on `propose_order`, `set_breakeven`, or `DESK_BREAKEVEN_R`. A failed move backs off 1, 2, 5, then 10 minutes. |
| Chase entries | `chase.ts`. `mode: "chase"` goes only with the coin's BIAS while a window is open. In dry mode the chase is noted, not run, because no ticket is recorded. |
| Cancel grounds | `cancel.ts`. Code verifies what it can; a reviewer model reads the rest in API mode; without one the ticket stays. |
| Stop vs liquidation buffer | `risk.ts`. A fixed leverage over the cap refuses; a chosen leverage is capped. |
| Margin reclaim for a higher-rung entry | `reclaim.ts`, live accounts only |
| Decline-required duties on big moves | `duties.ts` and the `decline_required` tool. Factual checks are verified; judgment checks are reviewed after the run. |
| Order flow and positioning block | `flow.ts`: funding trend, OI against price, premium and book depth from the Hyperliquid info API |
| Heartbeat | KV `desk:heartbeat` every 5m (DESK_HEARTBEAT_EVERY); `GET /api/desk/heartbeat` reports `stale` after 10 minutes |
| Manager tier above the trader | The screener-to-decider escalation already does this job. |
| Terminal dashboard and phone pushes | Not ported as they were. The journal app and the signal queue (the owner's one channel) cover them. |

## Environment

| Variable | Default | |
|---|---|---|
| `DESK_DECIDER` | `routine` | `routine`: no model is called; a wake goes on the signal queue as one `desk_wake` item and the watch wakes the "tradespace events" routine with it (plan usage, not API credits); the routine's fresh `take` verdicts with a kill and a target are read every 2 minutes and sent through the guards and sizing as tickets (`src/desk/verdicts.ts`). `api`: the screener and decider below, on API credits. `rules`: the best fresh radar idea through the guards, no model. |
| `ANTHROPIC_API_KEY` | — | Read only with `DESK_DECIDER=api`. Without it there: rules-only. |
| `DESK_DECIDER_MODEL`, `DESK_SCREENER_MODEL` | `claude-opus-5-5`, `claude-haiku-5-5` | |
| `DESK_DAILY_BUDGET_USD` | 5 | LLM spend cap per UTC day. |
| `DESK_STATE_DIR` | `state/desk` | Ledger, `journal.md`, `THESIS.md`, `spend.json`. Keep it outside the checkout on a host. |
| `DESK_ACCOUNTS_PATH` | `radar/desk-accounts.json` | |
| `KV_REST_API_URL`, `KV_REST_API_TOKEN` | — | The desk's store: tickets and breaches go on the signal queue (the owner's one channel), watch signals come back as radar input, ledger states are mirrored. Without it alerts stay on the console. |
| `TRADING_ENABLED` | — | Not `true` (`ample.toml` sets `true` since 23 Dec 2026): dry mode. The loop runs in full (routine wakes, each take handled once, the journal) and every setup goes to the setups log, but no ticket is recorded in the ledger, pushed or sent to a firm. Alerts about open positions and the account's room still go out (see "Position alerts"). `true`: tickets are recorded and Propr accounts trade by their mode. `--once` writes nothing at all. Replaces `DESK_DRY`. |
| `PROPR_API_KEY` | — | Secret. Lets the desk list the Propr accounts and read their balances (GETs only). Without it no Propr account is on the desk. Never printed; scrubbed from every error. |
| `DESK_POSITION_ALERT_COOLDOWN`, `DESK_PROPR_ORDERS_EVERY` | 3h, 5m | Position alerts: the gap before the same alert (same position, same stop) is sent again, and how often Propr's orders are re-read for the stops while the positions stay the same (timeframes). |
| `PROPR_PLAN` | — | `classic`, `pro` or `turbo`: the plan for a Propr account whose challenge name doesn't say. Unset: the strictest floor. |
| `PORT`, `PUBLIC_URL` | — | Health endpoint (`{"ok":true}` only) and a self-ping through the public URL every 25 s, for hosts that pause idle servers (Ample). |
| `DESK_POLL_SECONDS`, `DESK_SCAN_MINUTES`, `DESK_REVIEW_MINUTES`, `DESK_MAX_IDLE_MINUTES` | 60, 30, 60, 240 | |
| `DESK_MOVE_ATR`, `DESK_MOVE_PCT`, `DESK_NEAR_ATR`, `DESK_RESET_WARN_MINUTES` | 1.5, 2, 0.3, 45 | Wake thresholds. |
| `DESK_MAX_DECISIONS_PER_HOUR`, `DESK_MAX_TURNS`, `DESK_MIN_IDEA_SCORE` | 4, 12, 3 | |
| `DESK_MIN_STOP_ATR`, `DESK_MAX_STOP_PCT`, `DESK_MAX_ENTRY_AWAY_PCT`, `DESK_LIMIT_TTL_MINUTES`, `DESK_MARKET_TTL_MINUTES` | 1, 8, 4, 3, 240, 240, 15 | Entry guards (clamped). The minimum stop is in ATRs of the setup's timeframe (1h when it names none). A `1w` setup's maximum is 25%. |
| `DESK_QUALITY`, `DESK_LEVEL_TOL_PCT`, `DESK_CATALYST_HOURS` | on, 0.15, 12h | The entry quality gate. The setup decides the entry and nothing moves it: trend pullbacks and breakouts wait at their own level, every other rules setup is a limit at the current price, a routine take uses the routine's price. An entry needs its stop on the right side. The confidence score is shown and sets the risk rung; since 23 Dec 2026 it refuses nothing. The tolerance is how close an entry must be to the level it names. `DESK_QUALITY=off` turns the gate off. |
| `DESK_RISK_RUNGS` | `0.5,0.75,1,1,1` | Risk multipliers for confidence rungs 1 to 5. An account's `policy.riskRungs` overrides it. A rung only ever shrinks risk; it never raises it. |
| `VOL_EVERY` | 1h | How long the daily volatility read is kept in process (a timeframe, 5m to 1d). |
| `DESK_BREAKEVEN_R` | — | When set (0.5 to 5), every entry gets a breakeven plan this many R into profit, unless `breakeven_at` is given. |
| `DESK_CASES_EVERY` | 1h | How often the trade record is brought up to date (a timeframe, 15m to 1d). |
| `DESK_FRAMES_EVERY` | 5m | How often the poll re-reads the shared documents and the research the routine writes (a timeframe). They change a few times an hour at most, so a re-read every 1m poll only spent store bandwidth. |
| `DESK_HTF_EVERY`, `DESK_LTF_EVERY` | 1d, 4h | When the shared HTF and LTF documents are due again. |
| `DESK_ASSET_HTF_EVERY`, `DESK_ASSET_LTF_EVERY`, `DESK_RESEARCH_PER_RUN` | 1w, 1d, 4 | When an asset's research is due though nothing moved, and how many texts one run is asked for. |
| `GLASSNODE_NOTION_PAGE` | — | The id of the Glassnode page in Notion, or a link to it. A secret of the GitHub environment `production`, passed on by the deploy (docs/server.md), and never in the repo, which is public. Without it the page isn't opened and the read shows as old or missing. |
| `DESK_CHASE_SLIP_PCT`, `DESK_CHASE_MAX_PCT`, `DESK_CHASE_MAX_TIME` | 0.05, 0.4, 20m | Chase entries: how far through the mid the limit sits, how far price may run from the first chase price, and how long a chase lasts (a timeframe such as `15m` or `1h`). |
| `DESK_APPROACH_ATR`, `DESK_SOFT_PERSIST`, `DESK_SOFT_COOLDOWN`, `DESK_SESSION_REACT_AFTER` | 0.5, 1, 30m, 30m | Wake tuning starting points: level approaches within this many ATR, how many polls a soft trigger must hold, the gap between two soft wakes, and the delay of a session-open reaction wake. The decider may move them twice per UTC day within fixed bounds (`tune_wakes`). |
| `PROPR_*` | — | Only for a Propr account: see above and README, "Execution engine". |

## Running it

```sh
bun install
bun run desk --once     # one manual tick, dry: what would it do now
bun run desk            # forever
```

`deploy/desk.Dockerfile` builds the same for a container host (state on a `/data` volume).

**Never run two loops at once** on the same state or the same accounts: each would send every ticket. To move hosts,
stop and disable the old one first, copy `DESK_STATE_DIR` (the account JSON files, `journal.md`, `THESIS.md`,
`spend.json`), then start the new one.

## Ample

The desk is the Ample app `tradespace` (https://pedqpq3xjnzx.ample.run), deployed from `ample.toml`: one web service
(`bun run desk`, health on `/`) with the `data` volume at `/data`, state in `/data/desk`. Releases are rebuilt from
source, so state lives only on the volume.

The monolith (`bun run server`, loop `desk`, owner commands at `/api/desk/*`, see `docs/server.md`) can run the same
loop. It is not switched on yet: the desk runs as the standalone service below. Never run both on the same accounts.

To ship a change: push it, then `ample_workspace_create` with `from_app` (or import the branch), and `ample_deploy`.
Env values set on an earlier deploy stay set (Ample warns the `secret = true` ones will be unset; on 7 Dec they were
not), so pass only what changes: `KV_REST_API_URL`, `KV_REST_API_TOKEN`, `ANTHROPIC_API_KEY` (empty means rules-only),
`PUBLIC_URL=https://pedqpq3xjnzx.ample.run` (Ample does not set it; without it the self-ping is off and the server
can pause), `TRADING_ENABLED` (kept in `ample.toml`; not `true`: setups go to the setups log only, nothing recorded, pushed or sent). Check the process env afterwards. Ample starts the new release next to the old one and then switches,
so check afterwards that exactly one `bun run src/desk/cli.ts` process is running and that the log shows
`desk: ... | LLM (...)`.

A balance set mid-day leaves the day start at the old value until the firm's reset; Breakout's daily limit is 97% of
its day start, so match `dayStartBalance` in the account file if they differ. Owner commands (`desk balance`, `desk fill`, `desk status`, ...) run with `ample_server_exec` in the live release's
directory (the desk process's `/proc/<pid>/cwd`) with `DESK_STATE_DIR=/data/desk`.

To retire it, delete the app or service (`ample_service_delete`, not just a stop, or it comes back), and only then
start a loop anywhere else.

Fallback host: the same `ample.toml` runs unchanged on Outpost, the self-hosted stand-in ([kygura/outpost](https://github.com/kygura/outpost)). See `docs/hosting.md`.
