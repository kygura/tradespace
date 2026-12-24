# The setups decider

At a setup's trigger the desk loop asks one decider for take, hold or skip. Pick it with `SETUP_DECIDER`:

| Value | What decides | Needs |
|---|---|---|
| `rules` (default) | Code only (below), fed by the routine's structured read | nothing |
| `llm` | Claude with the prompt in `prompts/setup-decider.md`, which on any failure takes nothing: `SETUP_DECIDER_FALLBACK` (`hold` by default, `skip`, or `rules` to let the code rules take) | `ANTHROPIC_API_KEY`; optional `SETUP_DECIDER_MODEL` (default `claude-opus-5-5`), `SETUP_DECIDER_PROMPT`, `SETUP_DECIDER_TIMEOUT_MS`; daily caps `LLM_DAILY_CALLS`, `LLM_DAILY_USD` |
| `external` | Any HTTP service that takes the input below and answers the output | `SETUP_DECIDER_URL`, optional `SETUP_DECIDER_TOKEN` |

A missing key or URL falls back to `rules` and the desk logs why at start.

## Contract (version 1)

Before any of it, the timing layer (docs/timing-spec.md, src/desk/timing.ts): a setup with a `thesisId` or a `timing`
trigger reaches the decider only once the watch has read it `triggered` (the ledger thesis open with no invalidation
triggered, every trigger check true, and with `forced` the side opposite the trade trapped and breaking). `armed`
waits ("waiting for trigger" in the journal, once per reason) and `stale` (the thesis invalidated or closed) never goes
on. A setup with neither runs as before.

Input: `{version, at, setup, trigger, market: {coin, mid, atr1h, rr, signals, idea, perp: {fundingHourly, oiUsd,
dayVolumeUsd, change24hPct, premiumPct}, volatility}, accounts: [{id, balance, room, floor, mode, ...}], guards}`. The `setup`
carries its annotations, the routine's `read` and its `timingState`. The read's version 2 fields, all optional:
`consensus {side: long|short|none, evidence}` (what the crowd is positioned for, one line), `againstConsensus`
(derived from the consensus and the bias when the routine leaves it out) and `pTarget` (0.01 to 0.99, the chance the
first target is touched before the stop within 72h). `setup.timeframe` (15m, 1h, 4h, 1d, 1w or null) is the chart it is
read and its stop drawn on. `market.volatility` is the coin's daily volatility and the stop in normal days, as text for context
(docs/volatility.md); no gate reads it. Signal verdicts carry the same three (`consensus`,
`against_consensus`, optional `p_target` in the ack; src/verdicts/record.ts, records stamped `v: 3`, older ones read with the
new fields null) plus the trapped-side map at ack time (`forced.breaking`).

## Code decides, the model reasons

His rule (8 Dec 2026): "We need to enforce deterministic action from deterministic code signals. No ambiguity in the
prompt." Every rule that decides state, take, watch, pass, a gate or size runs in code; the model writes reasons
and judges inside the gates. Each is in one place:

- The crowd gate (src/gates.ts `crowdGate`): an idea says `crowd: {stance: with|against|none, why}`, and code lets it go
  on when the trapped-side map shows the same, whichever it is. A take without the line is recorded as a watch. A setup
  without it keeps the rule of 8 Dec: against a crowded side it waits until that side is breaking with sourced proof. With no map, a map older than `FORCED_MAX_AGE` (timeframe,
  default `2h`), one with no reading time, or a crowded side with no sourced reading, the crowd is unknown and that
  fails too. It runs on a setup before any decider (a hold by `code`, no wake), on a verdict at the ack (a take is
  recorded as a watch, `requested: "take"`, and listed in the ack's `downgraded`), and again when the desk tickets a
  take ("not ticketed: code: ...").
- A stop at a cluster (src/engine/checks.ts `clusterCheck`): an account on auto refuses a new entry whose stop sits at a
  liquidation or stop cluster read now, unless the trade carries `stop_at_cluster: {at, why}` with `at` inside that
  cluster; the why is recorded with the decision. Dry, approve and owner-approved entries get a warning. A missing or old
  map refuses nothing.
- The setup gates (src/desk/decider.ts `codeGate`, the rules below up to the take) run before every decider, rules,
  llm or external, so a model answer never meets a setup that failed one.
- Sitting still is the default (src/principle.ts): one short text, word for word at the top of `prompts/routine.md`,
  `prompts/setup-decider.md`, `prompts/brief.md`, the API decider and its screener (src/desk/prompt.ts), the MCP
  instructions and every agent tool description. test/principle.test.ts fails when a copy drifts; edit them together.
- No model number decides anything (23 Dec 2026, his words: "A model cannot have conviction of any sorts"). A setup's
  read and a decider's answer have no confidence, probability or size field; a verdict may still carry `p_target`, kept
  for the calibration report and read by no gate. Size comes from each account's limits. A take with no target is a watch.
- What may open a trade (src/desk/tools.ts `mayOpen`): the owner's setup, or a conjecture (docs/conjecture.md). A raw
  signal, a routine take included, is sized and logged and never sent, whatever the account's mode.
- Takes (src/verdicts/ack.ts `takeRules`): a coin cooling down after a stop-out, or a second take on the same coin and
  side within 24h, is recorded as a watch.
- Triggered timing expires (src/desk/timing.ts): after `timing.triggeredTtl` in radar/config.json (timeframe, default
  `4h`) code reads the conditions again and re-arms unless they all still hold.
- `againstConsensus` is code's whenever a fresh map exists (on verdicts and on setup reads); the model's consensus line
  is kept and marked `consensusBacked` true or false against the map, null with no map. Without a map the model's own
  `against_consensus` is kept and marked `againstBy: "model"`.

Provenance (his rule, 8 Dec 2026: "Everything that is data and has provenance needs to be backed up and traced by
actual data"): every reading behind the trapped-side map carries `{source, venue, at, raw}` (src/provenance.ts):
crowding (`crowdingSrc`), each pressure item (`src`) and each breaking line (`proof`). A value whose venue is the
model, or with no time or raw value, is not backed, and an unbacked reading never passes the gate. Verdict records
carry `markSrc` and the code `crowd` read with its sources; setup reads carry the same `crowd`; calibration rows carry
the verdict id, the mark's source and the first touch on the candles.

Output: `{decision: "take"|"hold"|"skip", reason, accounts?, hold_minutes?, risk_scale? (0.1 to 1)}`. Whatever the
decider says, the desk then runs its guards, the live re-check and each account's mode; a decider can shrink risk,
never raise it, and cannot send anything itself.

## Calibration report

`GET /api/v1/calibration` (src/verdicts/calibration.ts, tool `calibration`) grades verdicts that carry a `p_target`
against what happened. It is a report to read. No gate and no size uses it.

## Rules, in order

1. A veto annotation skips.
2. The mark already past the stop skips.
3. No reward at the mark (R:R at or under 0 to the first target) skips, and so does an R:R under the setup's own
   `min_rr` when its publisher set one. There is no code R:R bar: a low R:R only shrinks size when the ticket is sized
   (`(rr / minRR)^2` of the policy risk, docs/desk.md).
4. `SETUP_RULES_MAX_FUNDING_BPS` (off by default): funding over it skips a long; under minus it skips a short.
5. With a fresh read (younger than `SETUP_READ_MAX_AGE`, by default the longest gap between
   review wakes plus 30m): verdict skip skips; a bias against the side
   skips; verdict hold holds.
6. `SETUP_RULES_REQUIRE_CONTEXT=1` with no read: holds unless a narrative or data annotation is newer than
   `SETUP_RULES_CONTEXT_MAX_AGE` (default `4h`).
7. Otherwise take, at the account's own size.

A hold waits `SETUP_HOLD` (default `15m`) and wakes the routine for a fresh read. An `auto` account sends only
with a fresh read; without one it uses `SETUP_AUTO_WITHOUT_READ` (default `approve`).
