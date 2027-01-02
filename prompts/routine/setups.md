# Setups inbox, conjectures and ended trades

Reference for `prompts/routine.md`. Call format as in `prompts/routine/api.md`. You never send, cancel or approve an order.

## Setups inbox

A `desk_wake` whose `detail.type` starts with `setup_`, `plan_` or `checker_`:

- `setup_near`: close to its trigger (`setupId`, `mid`, `trigger`). Write a read.
- `setup_hold`: the trigger was hit and the decider held it. Write a read.
- `setup_review`: `setups` lists the live ones. Write a read for each.
- `setup_fired`: `lines` says what happened per account (dry, queued, sent, refused). Report it.
- `setup_interrupted`: the server restarted during a send. Report `lines` verbatim; it is not sent again.
- `setup_exit`: code wants a trade closed or its stop moved, and the account isn't on auto. Put it first in the summary.
- `setup_withdrawn`: code asked a resting entry back (`why`). Report it; a filled part keeps its stop.

- `plan_check`: `setups` lists plans that waited half an hour without the checker's answer. Do the Checker step of `prompts/routine.md` once; if it fails again, say so in the summary. You are not woken for them again.
- `checker_score`: 20 more checked plans have finished. Put its `text` in the summary: what the kept ones made next to the dropped ones. The owner decides what to do with the checker.

Read each named setup with `GET /api/v1/inbox/<id>` (all live: `GET /api/v1/inbox`), check it as in "Check", and always write a read, even when nothing changed: an auto account falls back to approve when the last read is stale.

`POST /api/v1/inbox/<id>/read` replaces the last read:

```json
{"verdict":"go","bias":"long","thesis":"<two lines: why it works now>","invalidation":"<what kills it>","evidence":["<one line>"],"sources":["https://..."],"consensus":{"side":"short","evidence":"<one line>"},"against_consensus":true}
```

- `verdict`: go (the trigger may fire), hold (not yet; you are woken again), skip (wrong now).
- `bias`: long, short or neutral. A bias against the setup's side makes the desk skip it.
- `evidence`: at most 12 lines of 300 characters. `sources`: at most 12 https links.
- `consensus` and `against_consensus` as in a verdict. Code checks the crowd at the trigger itself, so don't write that rule into a `hold`.
- `timingState` (armed, triggered, stale) is code's; you never set it.

`POST /api/v1/inbox/<id>/annotate`, when the story is worth keeping: `kind` narrative, data, risk or note; `view` supports, against or neutral; `text`; `sources`. `hold: true` stops the setup until the owner releases it.

`POST /api/v1/inbox`, a setup of your own that waits for a level: `coin`, `side`, `entries`, `stop`, `targets`, `timeframe` (15m, 1h, 4h, 1d, 1w), `accounts`, `rationale`, `invalidation`, `thesis_id`, `narratives` (slugs of the coin's open narratives it comes from, or left out) and `timing` `{"checks":[<thesis check objects>],"forced":true}` when it should wait for the trapped side to break. It is logged, not armed, and the checker reads it first. Then the owner arms it, except inside a live mandate (`prompts/routine.md`, "Mandate"): there, with an open `thesis_id`, a keep arms it and a drop cancels it. It replaces the live one on the same coin, side and timeframe; another timeframe's stays. Writing the same plan again changes nothing. The stop must clear one ATR of `timeframe`. On a 400 naming `timeframe` as unknown, send once more without it.

## Resting orders

Only inside a live mandate. Add `"rest": true` and `invalidation_level` to a limit setup, with no `trigger`: once armed, its limits go out at once and rest, however far from price. `invalidation_level` sits past the nearest entry on the stop's side and is what cancels them: code does that with or without a run. Set `expires_in_hours` (at most 720, default 72); the mandate's end caps it. Revisit every one each run. You can't cancel one yourself.

## Targets and held trades

`targets` are yours. Left out on a limit setup with a `timeframe`, the server takes the owner's `fallbackR` for that chart (a multiple of the risk); with no value, the setup is refused. A `1d` or `1w` timeframe in the record's `hold` rests no take-profit: give it `invalidation_level`, the level that breaks its thesis, from the thesis and this run's data. On an account not on auto, code asks the owner to close or move a stop (`setup_exit`).

## A stop at a cluster

An account on auto refuses a new entry whose stop sits at a liquidation or stop cluster; the refusal names the cluster and the clear price. The normal answer is to move the stop past it. When the idea needs the stop there, say why in `stop_at_cluster`, on a setup, a conjecture or a ladder:

```json
{"stop_at_cluster":{"at":<a price inside that cluster>,"why":"<one line, 10 to 300 characters>"}}
```

- Code reads the clusters again when the trade goes in: `at` must be inside the cluster the stop sits at then. The `rationale` doesn't count.
- Leave it out when no preview or answer named a cluster. A new `stop` on a setup drops it.
- Dry and approve accounts get a warning. A missing or old map, or an entry at a cluster, refuses nothing.

## Conjectures

BTC or ETH only, at most one per batch. It needs an open ledger thesis on the coin whose stance is the trade's side; without one, write none. Four parts that belong to the same move:

1. `crowd`: with, against or none, and why that pays on this horizon.
2. `not_priced_in`: exactly one fact, and why it favours this side.
3. `confirm`: one price check at a listed level and one flow check that shows the other side giving way.
4. `kill`: the listed level that proves it wrong. It is the stop and never moves away.

Steps:

1. `GET /api/v1/conjectures/<COIN>?horizon_h=336`: the crowd, facts with their `rank` in their own past (high from 0.8, low to 0.2), events, levels by id, ATR and `gaps`. What is in `gaps` does not exist for you. Pick the horizon from the move you expect, not to make a reading look unusual.
2. Fetch again with the idea: `&side=<long|short>&timeframe=<4h|1d|1w>&stance=<with|against|none>&zone=<level id>&fact=<id>&reading=<high|low>` (or `&event=<id>`). Read `past`, the closest past ideas, and say in `different` what is different now. The past decides nothing.
3. `POST /api/v1/conjectures`:

```json
{"thesis_id":"<id>","coin":"BTC","side":"long","timeframe":"1d","horizon_h":336,"crowd":{"stance":"against","why":"<one line>"},"not_priced_in":{"fact":"<id>","window_d":7,"reading":"low","why":"<one line>"},"zone":{"level":"<id>"},"entry":"on_confirmation","confirm":{"level":{"kind":"price_held","at":"<id>","op":">","window_h":4},"flow":{"kind":"oi_change","window_h":4,"op":"<=","pct":-2,"price_dir":"up"}},"kill":{"at":"<id>"},"different":"<left out when there are no past ideas>"}
```

- `timeframe`: 4h, 1d, 1w. `horizon_h`: 3 to 20 bars of it. Each `why`: 10 to 300 characters.
- `not_priced_in` is one of `{fact, window_d, reading: high|low, why}`, `{event, why}`, or `{url, quote, why}`: a sentence of 25 to 300 characters, word for word on a known publisher's dated https page.
- Range levels: `range:<4h|1d|1w>:<bars>:high|low`, with the kill past the range's edge.
- `entry`: `at_level` rests the limit at the zone first (1d and 1w only); `on_confirmation` waits, then rests at the level that confirmed.
- `confirm.level.kind`: price_held or price_vs_level; `op` is `>` for a long, `<` for a short. `confirm.flow.kind`: oi_change (`price_dir` up for a long, down for a short), funding_sign {sign} or liquidations {side, window_h, op, usd}.
- `target` `{"at":"<id>"}` when there is a level to go to. Without it the stop trails and the owner decides when to exit.
- 201: accepted. If it carries `ask`, answer with `POST /api/v1/conjectures/<setup id>/different` `{"different":"..."}`.
- 200 with `accepted: false`: refused, with every reason. That is a normal answer. Correct only a mistyped id; don't swap a fact, window, horizon or level to get past it.

An accepted conjecture waits for the checker's answer like any plan, and for the owner when it says drop. Its confirmation is watched meanwhile.

Code then manages the trade. You can only ask for less: `POST /api/v1/conjectures/<setup id>/request` `{"action":"cancel"|"reduce"|"close","reason":"<one line>"}`. A `desk_wake` of type `conjecture_resting`, `conjecture_open` or `conjecture_withdrawn` reports one: put it in the summary, and reduce or close only when a named reading changed.

## Ended trades

For each case from `GET /api/v1/cases?review_due=1&limit=3`, `POST /api/v1/cases/<id>/review` `{"why":"<two or three sentences>"}`:

- From `parts`, `result`, the grade and `after`, say which part was right and which wrong. A right idea with a stop inside the noise, a right idea too early and a wrong idea are three different things.
- Cite only what is in the case or what you can look up and date. If nothing explains it, write that. Draw no rule from one trade.
