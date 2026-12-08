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
first target is touched before the stop within 72h). Signal verdicts carry the same three (`consensus`,
`against_consensus`, `p_target` in the ack; src/verdicts/record.ts, records stamped `v: 2`, older ones read as
version 1 with the fields null) plus the trapped-side map at ack time (`forced.breaking`: the side opposite the
verdict was trapped and breaking). A take against a crowded side wants that side breaking; the prompts make it a
watch (a hold for a setup) without it.

Output: `{decision: "take"|"hold"|"skip", reason, accounts?, hold_minutes?, risk_scale? (0.1 to 1)}`. Whatever the
decider says, the desk then runs its guards, the live re-check and each account's mode; a decider can shrink risk,
never raise it, and cannot send anything itself.

## Rules, in order

1. A veto annotation skips.
2. The mark already past the stop skips.
3. R:R at the mark under the setup's `min_rr` or `SETUP_RULES_MIN_RR` (default 1.5) skips.
4. `SETUP_RULES_MAX_FUNDING_BPS` (off by default): funding over it skips a long; under minus it skips a short.
5. With a fresh read (younger than `SETUP_READ_MAX_AGE`, by default the longest gap between
   review wakes plus 30m): verdict skip skips; a bias against the side
   skips; verdict hold holds; confidence under `SETUP_READ_MIN_CONFIDENCE` (default 0.6) holds.
6. `SETUP_RULES_REQUIRE_CONTEXT=1` with no read: holds unless a narrative or data annotation is newer than
   `SETUP_RULES_CONTEXT_MAX_AGE` (default `4h`).
7. Otherwise take, with the read's `size_mult` as `risk_scale`.

A hold waits `SETUP_HOLD` (default `15m`) and wakes the routine for a fresh read. An `auto` account sends only
with a fresh read; without one it uses `SETUP_AUTO_WITHOUT_READ` (default `approve`).
