# The setups decider

At a setup's trigger the desk loop asks one decider for take, hold or skip. Pick it with `SETUP_DECIDER`:

| Value | What decides | Needs |
|---|---|---|
| `rules` (default) | Code only (below), fed by the routine's structured read | nothing |
| `llm` | Claude with the prompt in `prompts/setup-decider.md`, falling back to `rules` on any failure | `ANTHROPIC_API_KEY`; optional `SETUP_DECIDER_MODEL` (default `claude-opus-5-5`), `SETUP_DECIDER_PROMPT`, `SETUP_DECIDER_TIMEOUT_MS`; daily caps `LLM_DAILY_CALLS`, `LLM_DAILY_USD` |
| `external` | Any HTTP service that takes the input below and answers the output | `SETUP_DECIDER_URL`, optional `SETUP_DECIDER_TOKEN` |

A missing key or URL falls back to `rules` and the desk logs why at start.

## Contract (version 1)

Before any of it, the timing layer (docs/timing-spec.md, src/desk/timing.ts): a setup with a `thesisId` or a `timing`
trigger reaches the decider only once the watch has read it `triggered` (the ledger thesis open with no invalidation
triggered, every trigger check true, and with `forced` the side opposite the trade trapped and breaking). `armed`
waits ("waiting for trigger" in the journal, once per reason) and `stale` (the thesis invalidated or closed) never goes
on. A setup with neither runs as before.

Input: `{version, at, setup, trigger, market: {coin, mid, atr1h, rr, signals, idea, perp: {fundingHourly, oiUsd,
dayVolumeUsd, change24hPct, premiumPct}}, accounts: [{id, balance, room, floor, mode, ...}], guards}`. The `setup`
carries its annotations, the routine's `read` and its `timingState`. The read's version 2 fields, all optional:
`consensus {side: long|short|none, evidence}` (what the crowd is positioned for, one line), `againstConsensus`
(derived from the consensus and the bias when the routine leaves it out) and `pTarget` (0.01 to 0.99, the chance the
first target is touched before the stop within 72h). `setup.timeframe` (15m, 1h, 4h, 1d, 1w or null) is the chart it is
read and its stop drawn on. Signal verdicts carry the same three (`consensus`,
`against_consensus`, `p_target` in the ack; src/verdicts/record.ts, records stamped `v: 3`, older ones read with the
new fields null) plus the trapped-side map at ack time (`forced.breaking`). `p_target` is required on every take and
watch from version 3.

## Code decides, the model reasons

His rule (8 Dec 2026): "We need to enforce deterministic action from deterministic code signals. No ambiguity in the
prompt." Every rule that decides state, take, watch, pass, a gate or size runs in code; the model writes reasons and
`p_target` and judges inside the gates. Each is in one place:

- The crowded-side gate (src/gates.ts `crowdGate`): a trade against the crowded side on the trapped-side map goes on
  only while that side is breaking with sourced proof. With no map, a map older than `FORCED_MAX_AGE` (timeframe,
  default `2h`), one with no reading time, or a crowded side with no sourced reading, the crowd is unknown and that
  fails too. It runs on a setup before any decider (a hold by `code`, no wake), on a verdict at the ack (a take is
  recorded as a watch, `requested: "take"`, and listed in the ack's `downgraded`), and again when the desk tickets a
  take ("not ticketed: code: ...").
- The setup gates (src/desk/decider.ts `codeGate`, the rules below up to the take) run before every decider, rules,
  llm or external, so a model answer never meets a setup that failed one.
- Sitting still is the default (src/principle.ts): one short text, word for word at the top of `prompts/routine.md`,
  `prompts/setup-decider.md`, `prompts/brief.md`, the API decider and its screener (src/desk/prompt.ts), the MCP
  instructions and every agent tool description. test/principle.test.ts fails when a copy drifts; edit them together.
- The odds test (src/desk/edge.ts `oddsGate`): `p_target` has to beat the break-even odds of the trade's own R:R after
  fees, `1 / (1 + R:R)`, at the firm whose fees cost the most. That is how often a random walk touches the target first,
  so at or under it the trade is noise. It is a probability test, not an R:R cutoff: 1.8 to 1 passes at any `p_target`
  over about 0.36, 3 to 1 needs about 0.25, longs and shorts alike. It runs in three places:
  - at the ack, from the live mark: the take is recorded as a watch, `requested: "take"`, listed under `downgraded` with
    the figures. A take with no target has no odds to test and is a watch too;
  - when the desk tickets a take, from the entry that would go in ("not ticketed: code: ...");
  - in the inbox, for every decider: a hold by `code` with no wake, from the average entry (the mark for a market entry),
    with the latest read's `pTarget` whatever its age, and once more at the live re-check. A setup whose read has no
    `pTarget` is not tested; one with no fresh read is held to approve as before.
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

## Calibration scale

Code, not the decider, also scales a take by how well the routine's `p_target` has matched what happened
(src/verdicts/calibration.ts, `GET /api/v1/calibration`, tool `calibration`). Every take or watch verdict with a
`p_target` is graded on Hyperliquid 1h candles: 1 when the target was touched before the kill within 72h, 0 when the
kill was; open touches and neither touched are left out. Per signal kind and side over the last 90 days, the desk
compares the Brier score with the Brier of always saying the base rate:

- under 30 UTC-day clusters: scale 1 (no evidence is not punished);
- Brier no worse than the base rate's: scale 1;
- worse: `1 - (brier - base) / base`, floored at 0.25. It never goes above 1.

The take's `risk_scale` becomes `min(risk_scale, read.size_mult, calibrationScale)`, still floored at 0.1. A manual
setup takes the lowest scale of its `tags` (tag it with the signal kind it trades, such as `level_sweep`); a tag with
no data of its own, or a setup with no tags, takes its side's group (every setup on that side). A routine take (`DESK_DECIDER=routine`) takes the scale of its own kind and
side. The report is read at most every 15 minutes; a failed read leaves the size unchanged and says so in the routed
lines. No fixed R:R floor or threshold is added, and the existing guards stay as they are.

## Rules, in order

1. A veto annotation skips.
2. The mark already past the stop skips.
3. No reward at the mark (R:R at or under 0 to the first target) skips, and so does an R:R under the setup's own
   `min_rr` when its publisher set one. There is no code R:R bar: a low R:R only shrinks size when the ticket is sized
   (`(rr / minRR)^2` of the policy risk, docs/desk.md).
4. `SETUP_RULES_MAX_FUNDING_BPS` (off by default): funding over it skips a long; under minus it skips a short.
5. With a fresh read (younger than `SETUP_READ_MAX_AGE`, by default the longest gap between
   review wakes plus 30m): verdict skip skips; a bias against the side
   skips; verdict hold holds; confidence under `SETUP_READ_MIN_CONFIDENCE` (default 0.6) holds.
6. `SETUP_RULES_REQUIRE_CONTEXT=1` with no read: holds unless a narrative or data annotation is newer than
   `SETUP_RULES_CONTEXT_MAX_AGE` (default `4h`).
7. Otherwise take, with the read's `size_mult` as `risk_scale`.

A hold waits `SETUP_HOLD` (default `15m`) and wakes the routine for a fresh read. An `auto` account sends only
with a fresh read; without one it uses `SETUP_AUTO_WITHOUT_READ` (default `approve`).
