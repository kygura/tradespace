# Thesis ledger

One living thesis per subject (an asset or a theme), revised over time by the research routine or the operator.
Revisions and evidence are append-only. Code evaluates every claim against the Fly watch's tape; no LLM call ever sets
a status. Same shapes, field names and enums as hypertrade's ledger (`docs/THESIS.md` there), so one research prompt
can target either app.

It replaces the per-coin user theses (`src/journal/thesis.ts`, see Migration). It is distinct from the regime thesis
(`src/intel/`, one market-wide document), journal entries of kind `thesis` (prose in the journal), narratives
(`narratives/*.json`, which attach to it as evidence) and `docs/theses/*.md` (hand-written notes).

Code: `src/thesis/`: `contract.ts` (types and the trust-boundary guards), `store.ts` (storage on the journal's Kv),
`ledger.ts` (rules), `checks.ts` (evaluators), `recheck.ts` (the watch pass and its alert), `bridge.ts`, `legacy.ts`
(migration), `service.ts` (shared by the agent tools and the desk routes), `cli.ts`. Tests: `test/thesis.test.ts`.

## Entities

- **Subject**: `{kind: "asset", key: "ETH"}` (the coin symbol, cleaned the way the desk cleans it: uppercase letters and
  digits, at most 20) or `{kind: "theme", key: "eth-etf-flows"}` (a lowercase slug, at most 64).
- **Thesis**: `id`, `subject`, `status` (`open`, `invalidated`, `closed`), `stance` (`long`, `short`, `neutral`),
  `headRev`, `createdAt`, `updatedAt`. At most one `open` thesis per subject.
- **Revision**: rev 1..n. `thesisId`, `rev`, `at`, `author` (`agent`, `operator`, `system`), `runId` (null for operator
  and system), `stance`, `summary` (the view as it stands, up to 2000), `reason` (what changed and why, up to 1000).
- **Claim**: `id` (stable from `addedRev` to `retiredRev`, null while live), `thesisId`, `kind` (`claim` or
  `invalidation`), `text` (up to 600), `check`, `status`, `checkedAt`, `lastValue`. Claim statuses `supported`,
  `contradicted`, `unknown`; invalidation statuses `triggered`, `clear`, `unknown`. For an invalidation the check is
  true when the thesis is wrong.
- **Evidence**: `id`, `thesisId`, `claimId` (null: the thesis as a whole), `kind`, `polarity` (`confirms`,
  `contradicts`, `neutral`), `at`, `runId`, `note` (up to 500), `dedupeKey` (the same key again is a no-op), `source`:
  - `web`: `{url, title, ts, observed}`. One row per page per claim (utm parameters, fragment and trailing slash
    ignored). `observed` is always stored false: the app never fetched the page.
  - `tape`: `{value, source: {label}, ts}`, written by the recheck when a claim flipped.
  - `record`: `{table, id}` with `table` `signals` (a watch signal file, `signals/<day>/<file>.json`) or `narratives`
    (a narrative slug). Hypertrade's tables differ; the shape is the same.

## Check kinds

The same kinds, field names and bounds as hypertrade's (`ThesisCheckSchema` in its `src/shared/intel.ts`), so one
research prompt can write checks for either app; only `metric_threshold` series are each app's own. `op` is one of `>`,
`>=`, `<`, `<=`; hours are whole. Everything is read from the watch's tick (`src/watch/`): the coin's snapshot
(`src/watch/measure.ts`), its closed 1h bars (45 days), its Hyperliquid OI ring (25 h, in coins) and OKX's liquidation
fills (up to 24 h). A coin the watch does not track, a venue that did not answer, a window past the data or a kind this
app has no data for is `unknown`, never a contradiction; the shape still validates.

| kind | fields | reads |
|---|---|---|
| `price_vs_level` | `asset`, `op`, `level` (> 0) | Hyperliquid mark |
| `price_held` | `asset`, `op`, `level` (> 0), `window_h` (1 to 2160) | every closed 1h close in the last `window_h` hours; unknown unless all are there |
| `funding_sign` | `asset`, `sign` (`positive`, `negative`) | Hyperliquid funding |
| `funding_z` | `asset`, `lookback_h` (24 to 2160), `op`, `z` | robust z (median, MAD, floor 5e-6/h) of the latest hourly funding against the `lookback_h` hours before it, needing max(24, `lookback_h`/2) prior rows and a latest row under 3 h old. **The watch collects no funding history, so it is always `unknown` here** (the evaluator reads `CoinTape.funding` when a caller supplies it) |
| `oi_change` | `asset`, `window_h` (1 to 2160), `op`, `pct`, `price_dir` (optional: `up`, `down`) | % change of Hyperliquid OI in coins from the ring (windows up to 24 h); else the snapshot's 1h/4h/24h reading (CEX fallback) for those windows. With `price_dir`, price over the same window (1h close `window_h` ago to the mark) must also be up (> 0) or down (< 0); a flat price matches neither |
| `vs_btc` | `asset`, `window_h` (1 to 2160), `op`, `pct` | the asset's % move from the 1h close `window_h` ago to the mark, minus BTC's, in percentage points |
| `liquidations` | `asset`, `side` (`long`, `short`), `window_h` (1 to 2160), `op`, `usd` (≥ 0) | summed USD of OKX liquidation fills on that side in the window. Covered when the oldest fill OKX sent is at or before the window's start; otherwise (and for any window over 24 h) the sum is a lower bound and decides only a met `>`/`>=` or a broken `<`/`<=` |
| `metric_threshold` | `series` (`<metric>:<COIN>`), `op`, `value` | a snapshot field, below |
| `event_exists` | `query` (up to 200), `since_h` (1 to 2160) | accepted for compatibility; tradespace has no event feed, always `unknown` |
| `unknown` | `reason` (optional, up to 300) | always `unknown` |

`metric_threshold` metrics: `funding_apr` (Hyperliquid, annualized %; a funding extreme is `funding_apr:ETH >= 40`),
`funding_apr_binance`, `funding_apr_bybit`, `funding_apr_okx`, `funding_spread`, `z_15m`, `z_1h`, `atr_1h_pct`,
`atr_1d_pct`, `chg_1h`, `chg_4h`, `chg_24h`, `oi_1h`, `oi_4h`, `oi_24h`, `ls_accounts`, `ls_top`, `taker_buy_1h`,
`taker_buy_4h`, `liq_long_1h_usd`, `liq_short_1h_usd`. An unknown metric is refused at the boundary (400).

**Stored `rel_move` checks.** Before the shared contract tradespace had `rel_move {asset, vs, window_h, op, pct}`. It is
no longer accepted as input, but stored documents keep loading: every read maps it (`upgradeStoredCheck`, applied by
`ThesisStore` on read and inside each compare-and-set), so the next write stores the new shape. `vs` BTC (or absent)
becomes `vs_btc` with the same fields; any other `vs` has no equivalent and becomes an `unknown` check whose `reason`
states the old check.

Not built: checks on the regime or on `src/levels.ts` levels, event checks, a funding history for `funding_z`.

## Lifecycle

1. The first revision for a subject opens a thesis at rev 1 (`created: true`).
2. Later revisions append rev n + 1 to the open thesis: add claims (new stable ids), retire live claims by id, add web
   evidence. Claims are never edited.
3. **Every revision must leave at least one live invalidation claim** (kept or added), else `no_invalidation` and
   nothing is written. Retiring a claim that is not live is `retire_not_live`; an evidence `claimRef` that is neither a
   live claim id nor an index into `addClaims` is `bad_claim_ref`.
4. The recheck (below) stores each claim's status, writes one `tape` row per flip, and when an invalidation triggers
   appends a `system` revision and sets the thesis `invalidated`.
5. The operator closes an open thesis with a reason (a final revision, status `closed`). An invalidated or closed
   thesis takes no more revisions; the next revision for the subject opens a new one.

## Storage and concurrency

On the journal's Kv (`src/journal/store.ts`): Upstash Redis in production, JSON files in dev (`JOURNAL_DATA`). One
document per subject, `thesis:s:<kind>:<key>`, holding every thesis the subject had with its revisions, claims,
evidence and alert marks; plus `thesis:index` (subject → thesis ids).

KV has no transactions, so every write is a compare-and-set on the subject document's version (`Kv.setIfVersion`): on
Upstash one `EVAL` of a Lua script over a hash `{v, doc}` (Redis runs a script atomically); on disk a lock file
(written whole to a temp file, then hard-linked into place) around the version check and the rename; in memory a check and set with no await between them. A
writer reads the document and its version, applies its change, and writes only if the version has not moved; one that
lost the race re-reads and re-applies with every rule checked again on the fresh document. Two racing first revisions
therefore open one thesis and both land (rev 1 and rev 2); no revision is lost. After six lost races in a row the
call answers `conflict` (409) and writes nothing. The index is only added to, also by compare-and-set: the subject
before its document is first written, a thesis id after the write that created it. A write that landed is never
reported as a conflict: if adding its new thesis id to the index keeps losing, that is logged and the id is found by
the document scan.

Growth: revisions are never trimmed. Evidence is capped at 200 rows per thesis; past that the oldest tape rows go
first, then the oldest of the rest (`evidenceTrimmed` counts them), so a flapping claim never evicts cited evidence
and a URL cited long ago can be cited again. A recheck rewrites a claim only on a status flip or when its reading is over an hour old, so a quiet tick writes nothing.

The store is one implementation over the three Kv backends; `test/thesis.test.ts` runs the same suite on each (the
Upstash one against a fake of its REST API, `test/fixtures/upstash.ts`).

## Operator routes (desk session cookie)

Under the desk's sign-in like every other `/api/*` route. Errors: 400 `{error, field}` for a body or subject that
fails the contract; `{error, code}` with 422 `no_invalidation` / `retire_not_live` / `bad_claim_ref`, 404
`not_found`, 409 `not_open` / `conflict`.

- `GET /api/thesis?status=open|invalidated|closed&limit=1..200` → `{items: [{thesis, head, claims}]}`, newest
  `updatedAt` first, default 50. `head` is the head revision; `claims` the live ones, oldest first.
- `GET /api/thesis/:kind/:key` → `{thesis, head, claims, revisions, evidence}`: the open thesis, else the subject's
  latest (check `thesis.status`), with its 10 latest revisions and 40 latest evidence rows, newest first. 404 when the
  subject has none.
- `POST /api/thesis/:kind/:key/revise` with a `RevisionInput` → `{thesis, revision, created, addedClaims}`, 201 when
  it opened a thesis, else 200. `author` is `operator`.
- `POST /api/thesis/:id/close` with `{reason}` → `{thesis}`.

`RevisionInput` (strict: unknown fields are refused): `stance`, `summary`, `reason`, `runId` (optional),
`addClaims` (up to 12 of `{kind, text, check}`), `retireClaimIds` (up to 50), `evidence` (up to 30 of
`{claimRef, polarity, source: {url (https), title, ts?}, note?}`). A submitted `author` or `source.observed` is
overwritten.

## Agent API and MCP (bearer `tsk_` keys, src/agent/)

Same handlers, author `agent`, every call in the audit log.

| MCP tool | REST | scope |
|---|---|---|
| `thesis_list` `{status?, limit?}` | `GET /api/v1/thesis?status=&limit=` | journal:read |
| `thesis_read` `{kind, key}` | `GET /api/v1/thesis/:kind/:key` | journal:read |
| `thesis_revise` `{kind, key, ...RevisionInput}` | `POST /api/v1/thesis/:kind/:key/revise` | journal:write |

Closing is operator-only: `POST /api/v1/thesis/:id/close` answers 403 `operator_only`. MCP refusals come back as a
tool error whose text carries the same `{error, code}` or `{error, field}`.

**`AGENT_KEY`** (`THESIS_AGENT_KEY` until Dec 2026, still read when only that is set; env, at least 32 characters; off when unset or shorter): `Authorization: Bearer
<AGENT_KEY>` is accepted, compared in constant time, on the three REST thesis routes above and the two radar
signal routes (`GET /api/v1/signals`, `POST /api/v1/signals/ack`, docs/radar-watch.md) and the read-only macro block (`GET /api/v1/macro`, public data from `src/macro.ts`), and on the routes `AGENT_KEY_PATHS` in `src/agent/api.ts` lists since (the run summary, `POST /api/v1/relay`, among them), and nowhere else. It
lists, reads and revises as author `agent`, and is audited as `env:THESIS_AGENT_KEY` (the id it has always had, kept because saved setups carry it). Close answers 403
`operator_only`; every other `/api/v1` route, `/api/v1/tools` and `/api/mcp` answer 403 `agent_key_scope`; it never
carries a trade scope. It exists so the research routine can read a plain variable from the Vercel project at run time
(the `RADAR_READ_KEY` pattern) instead of holding a minted `tsk_` key. `tsk_` keys work as before.

## Recheck (the Fly watch, every 5 minutes)

`src/watch-cli.ts`, after collection and the tick, when the watch has the desk's store (`KV_REST_API_URL` or
`JOURNAL_DATA`): migrate any new old-style theses, attach the tick's fired signals (bridges), then recheck every open
thesis against the tick's tape (`recheckOpenTheses`). One thesis failing never stops the others; the tick logs
`theses: N checked, F flip(s), I invalidated, A alert(s)`.

Alert: one high `thesis_break` item on the signal queue (`queueBreaks`, src/watch/queue.ts) per thesis whose claims
broke (a claim to `contradicted`, an invalidation to `triggered`). Facts only: subject, claim text, its check with the
level (`[price_vs_level ETH < 2000]`), observed value, source, time; the title says whether the thesis was
invalidated, and `payload.detail` carries the thesis id and each claim with its check. The watch's next tick wakes the
"tradespace events" routine with it, quiet hours included (a new high item), and the routine reports it. Each break is
sent once: the claim's durable alert mark is written only after the item was written, so a failed write is tried next
tick, and the item's id is the break's (its time, subject and thesis), so a retry never queues it twice. The mark
outlives a heal (`supported` / `clear`) for 6 hours: a claim that breaks again is sent again only if that break comes
6 hours or more after its last alert, so a claim flapping around its level alerts at most once per 6 hours. A thesis
invalidated by a tick whose alert failed is retried from the 20 most recent invalidated theses.
The pass runs after the routine wake and has a 30-second budget: past it no further thesis is started and the rest
waits for the next tick.

## Bridges

`src/thesis/bridge.ts`. Both only attach to an open asset thesis and never create one; both are deduped by the
evidence key and catch and log their errors.

- **Watch signals**: each fired signal (written to `signals/`) on a coin with an open thesis adds a `record` row
  `{table: "signals", id: <file path>}` with the signal's text.
- **Narrative tags**: after the scheduled scan (`src/scan-job.ts`), each narrative tagged on an idea `with` or
  `against` it adds a row `{table: "narratives", id: <slug>}`, once per narrative and expected direction.
- **Polarity** is one pure function, `directionPolarity(direction, stance)`: a direction up with a long (or down with a
  short) confirms, the other way contradicts, a neutral stance or no direction is neutral. A signal's direction is the
  watch's `eventDirection` (sweeps, edges, level sweeps, 2-sigma moves, line closes; funding, OI and liquidation
  readings have none); a narrative's is the move it expects on the coin.

## Migration of the per-coin user theses

The old rows (`JournalData.theses`: coin, bias, text, invalidation price, review-by) are never changed or deleted;
rollback is pointing the readers back at them. Each row becomes an `operator` revision on the coin's asset thesis:
bias → stance, text → summary, an invalidation price with a long or short bias → a `price_vs_level` invalidation
(below the price for a long, above for a short); no price, or a neutral bias, → an invalidation with an `unknown`
check saying why. The revision is stamped with the row's own `updated` time.

Idempotent per row version (its time and content): the subject document records the version it last took, inside
the same compare-and-set as the revision, so two instances migrating at once write one revision. It runs lazily on the
first read (the desk's state, the plan check, the research readers, the agent and desk thesis routes, the watch tick)
or with `bun run thesis migrate`.

The desk's old Theses page keeps working: `PUT /api/theses/:coin` still writes the row, and the next read syncs it as
an operator revision that retires only the claims the previous sync added; `DELETE` removes the row and closes the
coin's open thesis. The plan form's thesis line, the desk note, plan research, the weekly review and `/api/state`
`theses` read `userTheses()`: the ledger's open asset theses in the old row shape (the row as written while the
ledger's head is still that row; otherwise the head's stance and summary, the level of a live price invalidation, and
the row's review-by date). Nothing of the old code was removed: the page and its routes still use it.

## Research routine

`prompts/routine.md` ("Read", "Write") and `prompts/routine/api.md` ("Thesis"): read the open theses before acting, research what
changed since the head revision, submit at most one revision per subject per run with cited URLs and a checkable
invalidation, through the agent API at `https://tradespace-projects-8bb1.vercel.app` with `AGENT_KEY`. How the
routine gets the key, and why there is one: docs/routine.md, "The key".
