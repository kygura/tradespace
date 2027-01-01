# Events and signal fields

Reference for `prompts/routine.md`. Each item has an `id` and a `payload`. Without a key, use the lines in the wake text.

## Signals

These have an `event` and a `snapshot` (price, ATR, funding, OI change, liquidations, clusters, zone distance, sweep flags a/b/c) and narrative tags. Each gets a verdict. A full a/b/c sweep leads.

- `breadth` (low): a market outside the watch list. `facts.flags`: mover, volume, oi_cap, listing, rank; numbers in `facts.market`; no snapshot; `xyz:` names are trade.xyz. Skim as a group; one-line passes are fine.
- `novelty`: a daily bar beyond the market's whole Hyperliquid history. `facts.features`: `ret(7)`, `rv5to60`, `vol_x`, `funding_apr(7)`, `funding_z90`, each with value, min and max; `facts.bar` is the UTC day. Context, not a direction.
- `range_break`: a closed 1h bar outside the prior 24h range (`facts.rangeHigh`, `facts.rangeLow`, `facts.bar`). Read the sweep, OI and funding to call breakout or trap.
- `line_close`: a bar closed beyond a price line the owner drew (`facts.line`, with its date). Report it. It is an alert the owner asked for, not a level to trade from.
- `oi_drop`: `facts.flushed` is the side flushed (null when unknown), `facts.pricePct` the move.
- `snapshot.fundingOiBuild`: one side pays funding and adds OI while price goes against it (`crowd` short or long; `degraded` when a leg was unread). A fact, not a rule.
- `snapshot.trap`, or `facts.trap` on `move_2sigma` and `crowded_asymmetry`: the 24h trap score, 0 to 100; higher means more of the move rests on positioning that can unwind. A fact, not a rule.
- `narrative_crowded`, or `crowd` "with" on a tag: positioning leans the story's way. Not a reason to fade or follow.
- `pricedIn` on a tag or headline (`pricePct`, `oiPct`, `since`): the move since the story broke. Judge how much is priced from it. Null means not measured: say unknown.

## Desk events

No `event` or `snapshot`; the facts are in `payload.detail`. `coin` can be empty. `idea` and `idea_below_bar` get a verdict; ack the rest with none.

- `thesis_break`: a claim broke or an invalidation triggered. `thesisId`, `claims[]` with `text`, `check`, `observed`, `source`, `ts`. Report the subject, whether the thesis is invalidated, the claim, its level and the observed value. Then read the thesis. Never reopen one.
- `order_proposed`: waits for the owner's approval, expires within 4 hours. Report coin, side, entries, stop, target, expiry, and whether you would approve it. Setup `agent_ladder` came from an agent key; its reasons carry the legs and the key.
- `order_failed`, `executor_halted`, `order_placed`, `scan_unsaved`, `server_loop` (high: a loop is down; medium: it works again), `server_backup` (late or not set up): report what was sent, refused or stopped and why it matters. Repeat verbatim anything to close or cancel by hand.
- `idea`, `idea_below_bar`: the scanner's setup, levels, score, `narratives`, features, regime and the executor's decision. Take them as given. A high score is a reason to look, not to trade. Skim `idea_below_bar` as a group.
- `gate_change`: `changes[]`, the new `read`, the `previous`. Report the change, the count and the phase. With at most 4 searches, cross-check CME FedWatch (hikes or cuts priced over 12 months), global M2 in dollars over 13 weeks, and spot BTC ETF flows over 4 weeks (Farside or SoSoValue): say whether each agrees, with source and date. It changes no order. The goal is `GET /api/v1/goals/five-year`.
- `goal_check`: `goalId`, `flips[]` (node, kind, title, check text, from, to, value, source). Report goal, node, check and value. A goal is never a source for a trade or a level. Cross-check with the tape. Don't change the goal for a flip alone.
- `goal_review`: `goalId`, `due[]`. Read the goal, check each due node against live data, then send one revise (`api.md`). Never choose an option, or mark a goal met or dropped. When the goal has `plan` and it is `running` or `paused`, the desk carries out its steps on paper by itself: check what ends it and each step still to come against live data, then change what no longer fits, by the rules in `api.md`. Nothing new: `review` only. `plan` in the detail with an empty `due[]` tells what the desk did: report it and send nothing.
- `window`: `lines` holds the windows read. Before it: say what to do with each open position, order and thesis (tighten, cancel, wait). After a release: read the print and the move. The end of a blackout is not a reason to trade.
- `manual_order`: an order the owner places by hand at Breakout. Repeat the ticket verbatim in one line: account, coin, side, order type and price, qty in coin and USD, leverage, stop, targets, $ risk, ticket id, expiry. Say whether you would place it.
- `limit_breach`: account, which limit (daily loss, drawdown floor or profit target), room left, and the action in the text.
- `wire_shock`: `headlines` with sources, times, titles and `pricedIn` by coin. Confirm with at most 2 searches before acting. Say what it does to each position, ticket and thesis, and whether it is priced.
- `guard_upkeep`: the Propr guard already moved a stop closer to fit the account limits. `detail`: coin, side, entry, mark, `stopFrom`, `stopTo`, `riskFrom`, `riskTo`, `keep` (share of the stop distance kept), target, `rrFrom`, `rrTo`, room to the floor and the daily limit. On the trade's own chart, is `stopTo` beyond the structure that invalidates it, or inside the noise? Answer `keep` or `close` (`api.md`) and report both.
- `sector_stage` (low): a sector basket changed stage. `detail`: `sector`, `from`, `to`, `htf`, `ltf`, `alignment`. Context for coins in it; names no side.
- `onchain`: an outsized Hyperliquid position. `detail`: `market`, `address`, `side`, `px`. One position is not a reason to follow or fade.

## desk_wake

`detail.triggers` lists what fired and `detail.snapshot` is the desk's picture, also in the run's text under "Desk snapshot of". Answer each trigger: rewrite a due document, keep, move or cancel a ticket, move a stop, take a target, or do nothing. You recommend; the owner and the desk's code act.

- Repeat the facts a `fill`, `balance`, `nostop` or `stopmove` reason gives (account, side, coin, size, entry, stop, balance before and after). Never "the book changed".
- `HELD AT PROPR` and `ORDER AT PROPR` are what Propr holds, trades placed by hand included. A position is closed only when a fresh read says `no positions at Propr`. `PROPR NOT READ` means unknown, not flat.
- Never tell the owner to cancel a stop or target unless its line says no matching position or entry was found, and then ask them to check Propr first.
- `thesis` trigger: the named shared document is due, or an asset's research was asked for early. `due` in `GET /api/v1/frames` has it.
- `detail.type` starting with `setup_`, `plan_`, `checker_` or `conjecture_`: see `setups.md`.
