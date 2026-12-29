# Consolidation: hypertrade into tradespace

Written 2026-11-29 from a read of both repos (hypertrade master at `0996ae6`, tradespace main at `45fa26a`). Claims
were checked against code where a path is given; anything marked *(inferred)* was not verified in code or in a live
environment.

## State after consolidation

Updated 2026-11-29. Every **port** row is now **ported**: the nine port-queue PRs landed (#51 LLM cap, #53 verdicts and
grading, #54 residual gate and `crowded_asymmetry`, #55 macro, #58 breadth sweep and trap score, #59 trigger replay,
and the novelty detector), alongside #52/#57 (per-account trade mode, agent ladders wait for approval), #56 (the
hypertrade and Supabase dependencies dropped; §5 conflicts 7 and 8), #60 (the Duet relay's instructions kept in the
repo, the deleted Duet radar dropped), #61 (session-aware move z for equity perps, higher move cuts) and #62 (ntfy
dropped: every owner event goes through the signal queue to the routine; §5 conflict 5). What is left:

- The 20 **keep frozen** rows stay in hypertrade's git history, recoverable and not run. The ones that would come back
  first, and what blocks each: the liquidation and stop maps (an always-on crawler and a positions store, no fit for
  KV), the Lab rule search and catalogue (Postgres; the eval lab covers the question), the approve flow (DB).
- Gaps named in **already equivalent** rows (no Propr near-stop alert, no MAE/MFE per trade, no spot-led/perp-led flow)
  are notes, not queued work.
- The known follow-up, session-aware baselines for HIP-3 equity `move_2sigma`, landed in #61.

## 1. Purpose and constraints

Both repos serve one purpose: an autonomous trading-research desk for Hyperliquid perps that must not miss an
opportunity. hypertrade (Bun/Hono/React, Postgres, Vercel serverless) is frozen: its Vercel production is the 22 Nov
build and has no database, so every Postgres-backed feature (scanner ledger, liquidation map, Lab catalogue, moves
runs, thesis ledger, intel store) is dark there. tradespace is the survivor: Bun, Upstash KV plus git as storage, a
5-minute always-on watch on Fly (`fra`), a minimal web UI on Vercel, and the "tradespace events" Claude routine that
researches wakes.

Decided constraints this inventory is held to:

- tradespace stays minimal. A port is the smallest version that keeps the capability, not the hypertrade module.
- KV stays; no Postgres. Prefer git files or read-time computation over new KV keys.
- Hobby and free-tier budgets: every LLM run and every KV command counts (Upstash free: 500K commands a month; the
  watch already ticks about 8,640 times a month).
- One routine, one UI.
- Nothing built over months is lost by accident: every hypertrade capability below has an explicit decision.

Buckets: **ported** (tradespace has it, carried over from hypertrade), **already equivalent** (tradespace has its own
version that covers the need; differences noted), **port** (worth carrying, see §3), **keep frozen in hypertrade (not
needed)** (stays in hypertrade's git history, recoverable, not run), **drop** (not worth carrying or reviving).

## 2. Feature ledger

Paths: hypertrade relative to `src/server/` unless they start with `src/shared`, `docs`, `data` or `scripts`;
tradespace relative to the repo root.

### 2a. Signals, detectors and market structure

| Feature | hypertrade | tradespace | Value | Cost on free tiers | Rec | Notes |
|---|---|---|---|---|---|---|
| Extremes: `price_dislocation` (4h/24h/72h return z vs own 30 d **and** vs BTC: residual after beta) | `extremes/detect.ts`, `src/shared/extremes.ts` | `src/watch/triggers.ts` `move_2sigma` (last 15m/1h bar z, no BTC residual) | high: the BTC-residual gate is what stops every alt firing on a market move | none (pure; watch already holds 1h candles for every coin incl. BTC) | **ported** (#54) | `src/watch/measure.ts` `movesOf` (4h/24h/72h z and residual z vs the coin's market: BTC, or the Nasdaq-100 perp for equities), `src/watch/triggers.ts` `move_2sigma` residual gate. Evidence: since 2026-11-23 the watch committed 63 high signals, mostly `move_2sigma`, up to 12 in one 10-minute window across BTC/ETH/SOL/HYPE/equities (`git log`). Each high signal can cost a routine run. |
| Extremes: `oi_flush` (OI in contracts collapsing with a price move) | `extremes/detect.ts` | `src/watch/triggers.ts` `oi_drop` (HL OI in coins, own 25 h ring; CEX OI history) | high | none | **already equivalent** | tradespace measures OI in coins too. Missing: the price-direction pairing (long vs short flush), which the routine can read from the snapshot. |
| Extremes: `crowded_asymmetry` (funding at 30 d extreme, OI near 30 d high, price flat or against the crowd) | `extremes/detect.ts` | partial: `funding_extreme`, `narrative_crowded` (`src/watch/narratives.ts`), scan `short/long_squeeze_loading` (`src/setups.ts`) | high: the classic squeeze precondition | none (needs 30 d funding + OI; watch has 7 d funding, CEX OI history) | **ported** (#54) | `src/watch/triggers.ts` `crowded_asymmetry`, on the 7 days of HL funding and CEX OI the watch holds (hypertrade read 30). |
| Extremes job rules: per-key 24 h cooldown, daily cap 3, rank by distance past each kind's own cut, store before send, never retry a send | `extremes/job.ts`, `pastCut` | `src/watch/triggers.ts` cooldowns, `src/watch/wake.ts` gap + queue | high | none | **already equivalent** | tradespace has cooldowns, wake gap and (in progress) a capped queue. It has no daily cap and ranks by severity, not by distance past the cut; carry `pastCut` with the port. |
| Extremes verdict loop (routine answers take/watch/pass with a kill level; code prices stop/target; take becomes an approvable setup) | `extremes/wake.ts`, `routes/extremes.ts`, `extremes/opportunity.ts`, `docs/EXTREMES-ROUTINE.md` | `prompts/routine.md` (routine gives per-account orders, no stance record) | high: forces a recorded decision per event | none in code; the routine run already happens | **ported** (#53) | Rubric in `prompts/routine.md`; one verdict per signal recorded with the ack in KV (`src/verdicts/ack.ts`, `record.ts`), not a git file; docs/radar-watch.md "Verdicts". No approve flow (see Approve row). |
| Extremes and verdict grading (4h/24h/72h, first-touch on stop/target, clustered by day, CI null under 5 clusters) | `extremes/grade.ts`, `src/shared/firstTouch.ts`, `platform/stats.ts` | — (only offline replay of scan ideas: `src/replay.ts`; thesis claims rechecked: `src/thesis/recheck.ts`) | high: nothing the routine says is graded today | none if computed at read time from HL 1h candles | **ported** (#53) | Read-time grading `src/verdicts/grade.ts`, `read.ts`: `GET /api/v1/verdicts?graded=1` and the Today page's Verdicts panel. hypertrade's purpose line: "everything that makes a claim gets graded afterwards". Executor ideas are still graded only offline (`src/replay.ts`). |
| Extremes calibration (weekly, tunes one multiplier per kind to a target fire rate, guard rails, roll back) | `extremes/calibrate.ts`, `.github/workflows/extremes-calibrate.yml` | — (thresholds hand-set in `radar/config.json`) | med: keeps wakes rare without hand-tuning | GitHub Actions minutes weekly; no LLM, no KV | **ported** (#59) | Minimal: a watch-trigger replay that prints fire rates and forward returns per kind; the owner (or routine) edits `radar/config.json`. No auto-apply. `bun run watch replay`, `.github/workflows/watch-replay.yml`. |
| Extremes replay (`bun run extremes replay`) | `extremes/replay.ts` | `src/replay.ts` (scan setups only, price-only) | med | none | **ported** (#59) | `src/watch/replay.ts`, `replay-cli.ts` (same PR as calibration). |
| Moves attribution (BTC, ETH-ex-BTC, sector-ex-majors betas, residual z; flow and news hour buckets) | `moves/attribution.ts`, `moves/service.ts` | — | med-high: "why did it move" is the first question on every wake | HL 1h candles for the watch universe hourly (free) | **ported** (minimal, #54) | `moves` on every watch snapshot (`src/watch/measure.ts` `movesOf`: beta, residual %, residual z vs the coin's market). ETH and sector factors and hour buckets stay frozen. |
| Moves positioning and crowding checks, ENTER/FADE checklists | `moves/positioning.ts`, `moves/checklists.ts` | watch snapshot has funding per venue, OI change, L/S, taker share, liquidations (`src/watch/measure.ts`) | low-med | none | **keep frozen** | ENTER was never tested (news is not a Lab metric, docs/TASKS.md). The snapshot already hands the routine the inputs. |
| Moves triage, agent investigations, routine proposals | `moves/triage.ts`, `agent.ts`, `agentLoop.ts`, `routineCli.ts` | watch wake + routine (`src/watch/wake.ts`, `prompts/routine.md`) | med | LLM per investigation (capped 6/day) + DB | **drop** | The watch-plus-routine loop replaces it. The grading half survives in the verdict grading port. |
| Agent records + grading (claim, layer, falsifier, graded vs BTC at horizon) | `moves/agentGrade.ts`, `src/shared/agentRecords.ts` | — | high (the grading), low (the record shape) | none at read time | **ported** (merged, #53) | Folded into verdict grading (`src/verdicts/grade.ts`): graded vs BTC as well as absolute. |
| Novelty detector (a feature beyond its all-history min/max on a closed daily bar; joint extremes stored, only new extremes pushed, 3-day cooldown, ≤ 3 pushes a run) | `platform/novelty.ts`, `noveltyLoop.ts`, docs/FEATURES.md §4 | — | med: catches "never seen before" that fixed thresholds miss | HL `fundingHistory` and daily candles for ~20 coins once a day (HL weight, no key); state 1 KV write a day or a git file | **ported** (this PR) | `src/watch/novelty.ts`, `novelty-cli.ts` (`bun run watch novelty`): price/activity and funding families only (HL has no OI history); new extremes queued low, two or more on one bar medium; docs/radar-watch.md "Novelty". Replay over 365 days on HL data: 0.19 items a day (67 low, 2 medium), against hypertrade's 0.4 to 0.8 pushes. |
| Liquidity sweeps (level sweep on closed 4h/1d bars; hypertrade adds cleared liquidation notional from the crawled map) | `platform/sweepLoop.ts`, `routine/liquidity.ts` | `src/levels.ts` (`sweepRead`), `src/watch/sweep.ts` (a/b/c per zone), `level_sweep` trigger | high | none | **already equivalent** | tradespace is richer on zones (a/b/c machine). It lacks the dollar notional cleared, which needs real positions. |
| Liquidation map (crawled HL positions, coverage stated, 15-min snapshots) | `platform/crawler.ts`, `liqmap.ts`, `liqmapLoop.ts`, `ws.ts` | `src/watch/clusters.ts` (estimated from hourly OI build × leverage mix) | med | always-on WS + crawler at ~800 HL weight/min + a positions store (thousands of rows; no fit for KV) | **keep frozen** | The estimate is labelled as an estimate. Revisit only if the Fly machine gets a disk. |
| Stop map (crawled wallets' resting reduce-only stops) | `platform/stopmap.ts`, `stopmapLoop.ts` (migration 030) | `src/stops/` (crawler, stop map, SQLite store) | med | the crawler above, on BTC and ETH only | **ported** (Dec 2026, `docs/stops.md`) | Runs as the `stops` loop of `bun run server` with SQLite on the Ample volume instead of Postgres, at 270 HL weight/min. Record-only until graded. |
| Book walls, depth, spread, slippage cost model (`l2Book`) | `platform/bookDepth.ts`, `costs.ts` | `src/intel/collect.ts` reads `l2Book` for the regime thesis only | low-med | HL weight | **keep frozen** | Useful only with a cost-aware edge model, which tradespace does not have. |
| Flow detectors (crowded long/short, negative-funding OI build, deleveraging, spot-led/perp-led, liquidity thinning) | `intel/flows.ts`, `intel/windows.ts` | `funding_extreme`, `oi_drop`, `liq_burst` triggers; scan `squeeze_loading` | med | none | **already equivalent** | Missing: spot-led/perp-led and liquidity thinning (need spot volume and depth history). Not worth the storage. |
| "Bull trap or real flow" trap score (price vs OI change, funding z, premium, volume, share of volume with the move, extension; 0-100) | `desk/analytics.ts` `flow_diagnostics` | — | med | none (pure; watch snapshot has most inputs) | **ported** | `src/watch/trap.ts`: on every snapshot (`trap`) and in `move_2sigma`/`crowded_asymmetry` facts with its component reasons; never a trigger (docs/radar-watch.md). |
| Platform scanner + setups as data (4 intraday setups, features ring, score, near-miss) | `platform/scanner.ts`, `setups.ts`, `features.ts`, `score.ts` | `src/scan.ts`, `src/setups.ts`, `src/signals.ts`, `src/features.ts` | med | always-on 60 s scan + DB ring | **keep frozen** | Never fired in production: the setups need 96 ticks a day and prod had about 4 (docs/TASKS.md). tradespace's scan (6 setups, structural stops) is the live equivalent. |
| Signal definitions (7 daily definitions as Lab rules; live scan with replay parity) | `signals/definitions.ts`, `signals/scan.ts` | — | low-med | daily HL + OKX OI | **keep frozen** | Event studies were insufficient or flat (see §6). Keep the numbers, not the code. |
| Breadth scan (every live perp on every dex: 24 h/7 d movers, volume spikes, OI moves, funding/premium extremes, OI-cap hits, new listings, volume-rank entrants) | `radar/scan.ts`, `scripts/radar.ts` | partial: scan's 5 emerging slots (`src/config.ts`), watch universe = `radar/assets.json` | high: "never miss" needs breadth, the watch covers ~14 assets | one `metaAndAssetCtxs` per dex per tick (already fetched for HIP-3); no LLM | **ported** (#58) | `src/watch/breadth.ts`: hourly low-severity `breadth` signals (24 h movers, volume spikes, OI-cap hits, new listings, volume-rank entrants), queued, never a wake by themselves. Not ported: 7 d movers, OI moves, funding/premium extremes as flags (the numbers ride in each item's facts). |
| Radar calls (≤ 3 dated calls per run, landed and scored vs BTC at +3/+7 d) | `radar/calls.ts`, `data/radar/` | narratives + routine orders | low as built | 2 LLM sessions a day | **drop** | `data/radar/calls.json` is empty: the radar never landed a graded call. Grading is covered by the verdict port. |

### 2b. Research engines

| Feature | hypertrade | tradespace | Value | Cost on free tiers | Rec | Notes |
|---|---|---|---|---|---|---|
| Lab rule search (metric universe, conjunction rules, net of fee/slippage/funding) | `lab/engine/search.ts`, `rules.ts`, `tree.ts` | `src/eval/core/search.ts` (strategy families, not free rule search) | med | CPU heavy; Postgres store; keyless providers | **keep frozen** | The eval lab answers the same question ("what would have held up") at lower cost. |
| Lab walk-forward + one-shot holdout + deflated Sharpe verdict, global trial counter | `lab/engine/validate.ts`, `verdict.ts`, `trials.ts` | `src/eval/core/objective.ts` (folds, last 20% holdout read once) | high (the discipline) | none extra | **already equivalent** | tradespace has no global trial counter; note the trial count by hand in `results.tsv` descriptions. |
| Lab event study (clustered by week, condition funnel, replay parity test) | `lab/engine/eventStudy.ts` | `src/replay.ts` (day clusters, 95% CI resampling days) | high | none | **already equivalent** (for scan setups) | The watch-trigger replay port extends the same method to the watch's kinds. |
| Lab catalogue, Market Pulse, health checks | `lab/service.ts`, `lab/tools.ts` | — | low now | Postgres | **keep frozen** | Rule bodies are not in git (see §4). |
| Lab MCP server, CLI, REST tools, `autoresearch` prompt | `mcp/`, `scripts/lab-cli.ts`, `scripts/lab-mcp.ts` | `src/agent/mcp.ts` (journal, thesis, Propr tools) | low | serverless invocations | **keep frozen** | |
| Lab collectors (`cm`, `fng`, `llama`, `bc`, `deribit`, `okx:oi`) | `lab/providers/*`, `lab/collect.ts` | `src/eval/collect.ts` (CM, DVOL, F&G, funding, MVRV), `src/cycle/sources.ts` (CM, bitcoin-data, DefiLlama), `src/sources/okx.ts` | med | keyless | **already equivalent** | `bc` (hash rate) is the one provider not carried; not needed. |
| Eval lab / autoresearch (strategy families, walk-forward, path simulator for level-touch odds) | built on hypertrade branch `3b55e5c`, never merged to master | `src/eval/`, `docs/eval.md`, `docs/eval-program.md` | med | KV per asset series; no LLM | **ported** | |
| Research board (live signals with their evidence: n, weeks, expectancy, verdict) | `research/board.ts`, `research/study.ts` | — | med | DB + Lab | **keep frozen** | Its rule (facts with evidence, never a verdict) carries over: every replay line in tradespace already reads that way. |
| Retired 4 h routine board (tripwires, level menu, gate, setups ledger, post-mortems, weekly review) | `routine/*`, `setups/store.ts`, `data/setups`, `data/board`, `data/review` | — | low as code, high as lessons | LLM every 4 h | **drop** | Retired 2026-11-02 at −1.77R over 24 setups. Keep the lessons (§4, §6). |

### 2c. Execution, desk and journal

| Feature | hypertrade | tradespace | Value | Cost on free tiers | Rec | Notes |
|---|---|---|---|---|---|---|
| Propr venue: ladders, reduce-only stop/target per rung, firm rules with worst-case buffer, housekeeping of stale rungs, conviction-scaled leverage | `desk/propr/*`, `docs/PROPR.md` | `src/exec/` (scan executor, tag `PRX`), `src/core/propr.ts` + `src/agent/tools.ts` `propr_place_ladder` (tag `AGT`) | high | Vercel function + Propr API | **already equivalent** | tradespace's executor is the original (perp-radar); hypertrade's desk venue (tag `PRD`) was built after it. Policy differs: hypertrade made every Propr entry wait for approval; tradespace's executor is automatic for long shots when `PROPR_LIVE=true` (see §5). |
| Desk governor (size from stop at live mark, per-trade/open risk, leverage, R:R, stop distance, day loss, one position per coin, re-run at execution) | `desk/governor.ts` | `src/exec/guards.ts`, `src/core/risk.ts`, journal gate (`src/journal/engine.ts`, `limits.ts`) | high | none | **already equivalent** | tradespace re-checks a stale signal (0.3 ATR) instead of a preview hash. |
| Kill switch | `routes/desk.ts`, `useDeskKill` | `PROPR_KILL`, desk pause (`src/feed.ts`), `TRADING_ENABLED` | high | none | **already equivalent** | |
| Approve flow (opportunity status machine, freshness gate, governor preview, ticket dialog, append-only decision ledger, outcomes for every idea incl. rejected) | `platform/opportunity.ts`, `outcomes.ts`, `reconcile.ts`, migrations 011-013 | journal plan check + gate (`src/journal/plan.ts`, `POST /api/plans/check`); executor for autos | med | DB | **keep frozen** | tradespace's "an order is a written plan" covers deciding. Outcomes for every idea (incl. passed ones) come back through the verdict grading port. |
| Desk PM + specialist scouts (flows, macro, news, on-chain, risk, narratives), spawn, ask | `desk/agents.ts`, `prompts.ts`, `tools.ts` | — (the routine is the one agent) | low | Opus PM + Sonnet scouts per cycle (8/day cap) | **drop** | Violates the one-routine and LLM budget constraints. |
| Desk watch triggers (1h/4h moves, funding extremes, 4h OI surge, position near stop or without stop, breadth shock) | `desk/triggers.ts`, `desk/watch.ts` | `src/watch/triggers.ts`; executor blocks trading while any position lacks a stop (`src/exec/guards.ts`) | med | none | **already equivalent** | Gaps: no alert for a Propr position near its stop or without one (only a block), no breadth shock. A "position without stop" push is a small add to the watch if wanted (*not in the port queue: needs `PROPR_*`, which the watch must never read*). |
| Paper desk (mark fills, slippage, fees, stops on 5 m bars) | `desk/paper.ts` | executor DRY RUN with a simulated $25K account | low | none | **keep frozen** | |
| Hyperliquid testnet venue (signed `normalTpsl`) | `desk/hl/*` | — | low | none | **drop** | Owner trades on Propr and Breakout, not HL. Signing code is in git history if ever needed. |
| Watched HL address (read-only positions, fills) | `intel/positions.ts`, `readHlAccount` | — | low | none | **keep frozen** | Only relevant if the owner trades HL directly again *(inferred from docs/account-plan.md)*. |
| Order copilot (NL to order intent, preview then confirm) | `intel/copilot.ts`, `order-resolve.ts` | `src/say` (`docs/say.md`) | low | none for a plain order; the desk's agent for the rest, under the daily caps | **ported 2026-12-29**, as rules first, then an agent with the desk's tools | Was drop. |
| Telegram desk bot (approve/reject buttons, `/status`, `/kill`, `/ask`, `/digest`) | `desk/telegram.ts` | — | low | worker long-poll or webhook | **drop** | Not in use since 2026-11-18 per docs/EXTREMES-ROUTINE.md. |
| Notifier (Telegram, Discord, webhook, ntfy, Claude routine channel) | `desk/notify.ts` | `src/watch/queue.ts` (signal queue) + `src/watch/wake.ts` (routine fire) | high | none | **already equivalent** | One push path is enough (§5); since #62 every owner event goes through the queue to the routine, no ntfy. |
| Journal (HL fills and paper round trips; session, hold, R, MAE/MFE, per-tag stats, weekly report) | `intel/journal.ts` | `src/journal/` (Propr sync, Breakout by hand or screenshot via `vision.ts`), `web/src/lib/perf.ts`, weekly review `src/research/review.ts` | med | none | **already equivalent** | tradespace lacks MAE/MFE per closed trade; add later from HL 1h candles if the weekly review wants it (*not queued*). |
| Performance (equity, drawdown, R distribution, expectancy, by coin/weekday) | — | `web/src/lib/perf.ts` | high | none | tradespace-only | Listed so it is not mistaken for a gap. |

### 2d. Intel, narratives, regime and macro

| Feature | hypertrade | tradespace | Value | Cost on free tiers | Rec | Notes |
|---|---|---|---|---|---|---|
| Intel snapshots, normalized deltas, materiality (z × exposure × stop proximity), brief ("Terminal") | `intel/snapshot.ts`, `normalize.ts`, `diff.ts`, `terminal.ts` | watch snapshot + routine summary | low | DB + strong-tier narration | **drop** | The routine summary is the brief. Keep the formula idea: confluence `min(1.5, 1 + 0.25 × (k − 1))` is already in tradespace's score (`README` "Score"). |
| Ingest: RSS/Atom, X list, Telegram channels, Snapshot governance, LLM web-search sweep | `intel/ingest/*`, `runIngest.ts` | — (routine web search; regime thesis feeds in `src/intel/collect.ts`) | low as proven | LLM per cluster + DB; X needs a paid key | **keep frozen** | Production ingest never ran (`intel_events` empty, docs/TASKS.md). |
| Docwatch (watched docs/contracts changed, summarized) | `intel/docwatch.ts` | — | low | LLM per change | **keep frozen** | Its SSRF guard is reusable if tradespace ever fetches arbitrary URLs. |
| Clustering, mapper, exposure graph, priced-in check, feedback votes | `intel/cluster.ts`, `mapper.ts`, `graph.ts`, `pricedIn.ts`, `feedback.ts` | — | low | LLM per cluster and per edge refresh | **drop** | Priced-in survives as a prompt rule (§6: "retraced more than half: pass"). |
| Research ask and auto-research on flow flags | `intel/research.ts` | routine | low | LLM | **drop** | |
| Catalysts + static FOMC/CPI/NFP calendar (2026-2027) | `intel/catalysts.ts`, `intel/calendar.ts` | `src/intel/collect.ts` (ForexFactory weekly US calendar), `narratives/*.json` with `expectedBy`, `nearing` | med | keyless | **already equivalent** | |
| Macro block (Fed rates, Treasury curve, Fed net liquidity, dollar, credit and vol stress, stablecoins, other central banks, last CPI/NFP, FOMC odds from Polymarket, risk-off tells count) | `radar/macro.ts` | partial: `src/intel/collect.ts` (FRED 2y/10y/dollar, calendar), `src/cycle/sources.ts` (DefiLlama stables) | med-high: owner asked for "future knowledge" macro (prompts/brief.md); the brief routine searches the web for it today | keyless, ~27 HTTP calls, no storage | **ported** (#55) | Code numbers instead of searched numbers: cheaper routine runs and checkable values. Done: `src/macro.ts`, `bun run macro`, `GET /api/v1/macro` (30-minute cache), `src/intel/collect.ts` reuses its FRED fetch. |
| Narratives (sector baskets: HTF stage emerging/expanding/crowded/fading, LTF quadrants, contrast research) | `intel/narratives.ts`, `narrativeContrast.ts`, `narrativeWatch.ts` | different concept: event narratives `narratives/*.json`, `src/watch/narratives.ts` | med: rotation detection | needs a sector taxonomy and basket snapshot history | **keep frozen** | The taxonomy (`data/sectors`) is stale since 2026-11-02. Name clash only: tradespace "narrative" = a pending binary outcome. |
| Sectors and MarketState briefings (routine-written JSON) | `routes/sectors.ts`, `routes/marketstate.ts`, `data/sectors`, `data/marketstate` | brief routine (`prompts/brief.md`), regime thesis (`src/intel/`) | low | LLM | **drop** | |
| Market metrics strip (total OI, funding skew, F&G, BTC dominance, stablecoin cap) | `collectors/*`, `routes/metrics.ts` | Today page markets table; F&G in eval | low | collect cron + DB | **keep frozen** | |
| BTC Vector regime (hl-cycles port), HTF screen | `src/shared/vectorModel.ts`, `vectorCompass.ts`, `routes/vector.ts`, `vector/sources.ts` | `src/cycle/` (vector, htf, indicators), Regime screen | high | keyless, once per UTC day | **ported** | Compass score not computed in tradespace (README "Regime"). |
| HTF structure regime (range, trend, capitulation, change risk) | — | `src/regime.ts` | high | none | tradespace-only | |
| Cycles view (BTC/ETH cycle overlay, forecast) | `routes/cycles.ts`, `src/shared/cycles.ts`, `cycleForecast.ts` | — | low | none | **keep frozen** | |
| Regime thesis (Glassnode-led living document with source weights) | — | `src/intel/`, `docs/intel-spec.md` | med | 1 LLM call a day | tradespace-only | |
| Thesis ledger (subjects, append-only revisions, claims with machine checks, recheck, bridges, MCP tools) | `thesis/*`, `src/shared/thesisLedger.ts`, `mcp/thesis.ts` | `src/thesis/`, `docs/THESIS.md`, `src/agent/mcp.ts` | high | KV reads per watch tick | **ported** | Same contract; tradespace rechecks in the Fly watch every 5 min instead of a 15-min cron. Hypertrade's server-side URL fetch (`urlCheck.ts`, marks web evidence `observed`) is not ported *(verified absent: no `urlCheck` in `src/thesis/`)*; low value. |

### 2e. Simulation, UI, platform plumbing

| Feature | hypertrade | tradespace | Value | Cost on free tiers | Rec | Notes |
|---|---|---|---|---|---|---|
| Branches (allocations, rebalance, DCA, costs, cash flows, rolling starts, scheduled moves, GBM/bootstrap projection) | `sim/engine.ts`, `sim/montecarlo.ts`, `routes/branches.ts` | `src/branches/sim.ts`, `config.ts`, `candles.ts`, `store.ts` | med | KV per coin candle cache | **ported** | Same arithmetic and fixtures; candles cached in KV instead of Postgres. |
| Paths / SIMULATE chat (`simulate_paths`) | `sim/intent.ts`, `llm/sim.ts` | `src/branches/chat.ts` | med | Claude per question | **ported** | |
| Analyst chat (multi-provider, tool loop, web search) | `routes/analyst.ts`, `llm/*` | — | low | LLM per question | **drop** | Claude sessions with the agent API and MCP do this. |
| Multi-provider LLM catalog (Anthropic, OpenAI, Gemini, xAI, DeepSeek, Kimi, Qwen, OpenRouter) | `llm/presets.ts`, `catalog.ts`, `provider.ts` | Anthropic only (`src/research/claude.ts`) | low | none | **drop** | |
| LLM guard rails: daily call and USD cap that fails closed before the provider call; `completeStructured` retry-once-then-fail; cache | `intel/llm.ts`, `llm-cap` | — (one-at-a-time locks and a 30-min review wait only; no daily cap) | med-high on a hobby budget | 1 KV `INCR` per LLM call | **ported** (#51) | `src/llm-guard.ts`: daily call and USD cap in KV, checked before the provider call, fails closed. |
| Number validator and OBS/HYP claim tags (drop LLM lines whose numbers are not in the payload) | `intel/numbers.ts`, `intel/claims.ts` | — (plan research keeps only URLs the search returned) | med | none | **keep frozen** | Worth revisiting for the desk note if it ever cites wrong numbers. |
| Attention queue (one item per coin per day, cap, dismiss, staleness line) | `queue/merge.ts`, `routes/queue.ts` | `src/watch/queue.ts` (signal queue, KV CAS, ack) — being written now | high | ~1 KV write per tick with signals | **already equivalent** (in progress) | Carry the cap idea ("one attention budget, strongest first") into the wake text, not a new screen. |
| Coin page, board, MOVES, Desk, Lab and Terminal screens | `src/ui/pages/*` | `web/` (Today, Journal, Accounts, Performance, Regime, Simulate, Theses) | low | Vercel static | **drop** | One UI. The design system (Hyperdash tokens, themes) is already ported (`docs/frontend-spec.md`). |
| Chart history (HL + Binance + Bitstamp stitching, Postgres, all timeframes) | `market/candleSync.ts`, `fundingSync.ts` | browser HL (`web/src/lib/hl.ts`), Binance fallback for dailies (`src/branches/candles.ts`) | low | DB | **already equivalent** | |
| Collectors: Coinalyze (aggregated OI/liq/LS), Coinalyze OI backfill, snapshot seed | `collectors/coinalyze*.ts`, `platform/seed.ts`, `scripts/backfill-oi.ts` | direct Binance/Bybit/OKX from Fly `fra` (`src/sources/*`) | low | free key, 40 calls/min | **keep frozen** | Revisit only if a CEX starts refusing Fly's IPs. |
| Elfa social mentions | `collectors/elfa.ts` | — | low | 1,000 credits a month | **drop** | README there: no evidence counts lead price. |
| FRED, DVOL, Fear & Greed, CoinMetrics, bitcoin-data | `collectors/fred.ts`, `cryptoContext.ts`, `vector/sources.ts` | `src/intel/collect.ts`, `src/eval/collect.ts`, `src/cycle/sources.ts` | med | keyless (bitcoin-data 15 calls/day shared) | **already equivalent** | |
| Polymarket (FOMC odds) | `radar/macro.ts` | `src/macro.ts` | med | keyless | **ported** (with macro block) | |
| Hyperion strategy-engine proxy | `routes/engine.ts` | — | none | — | **drop** | |
| Ink terminal client | `tui/` | — | none | — | **drop** | |
| Scheduling plumbing (job manifest, `run-due`, pg_cron adapter, in-process loop, leases) | `cron/jobs.ts`, `routes/cronRunDue.ts`, `db/cron/*` | Fly watch loop, Vercel `schedules`, GitHub Actions | none | — | **drop** | |
| Auth (password cookie, `LAB_API_TOKEN` bearer, `PUBLIC_MODE`) | `auth.ts` | `src/core/auth.ts` (password, `tsk_` scoped keys, `AGENT_KEY`, audit log) | — | — | **already equivalent** | tradespace's scoped keys are stricter. |

Counts: **ported** 19 (12 of them carried by the 9 port PRs below), **already equivalent** 18, **port** 0, **keep
frozen** 20, **drop** 18, plus 3 tradespace-only rows listed for completeness. (A row counts once, by its bucket.)

### Tradespace-only capabilities (not to be traded away in the move)

Watch zones and the a/b/c sweep machine (`src/watch/sweep.ts`, `src/watch/zones.ts`); event narratives with
odds and crowding (`narratives/`, `src/watch/narratives.ts`); account profiles and plan (`radar/profiles.json`,
`docs/account-plan.md`); calm-desk cooldowns and the pre-trade gate (`src/journal/cooldown.ts`, `engine.ts`); plan
research, desk note and weekly review (`src/research/`); journal editor with style lint (`src/core/editor.ts`); agent
API with scoped keys and audit (`src/agent/`); session-end sweep; screenshot reading (`src/journal/vision.ts`); HIP-3
equities in the watch (`radar/assets.json`); scan replay with day-clustered CI (`src/replay.ts`).

## 3. Port queue

Ordered by value per cost. Each was one small PR; all nine are done (PR numbers in each row).

| # | Port | Scope (one PR) | tradespace files | Runtime cost |
|---|---|---|---|---|
| 1 | BTC-residual dislocation + `crowded_asymmetry` (**done**, #54) | Compute each coin's 30-day BTC beta and the 4h/24h/72h residual z from the 1h candles the watch already holds; make `move_2sigma` high only when the residual also clears its cut (BTC itself exempt); add `crowded_asymmetry` (funding at 30 d extreme, OI near 30 d high, 24 h price flat or against). Rank queued events by distance past their own cut (`pastCut`). Defaults from hypertrade's `DEFAULT_EXTREME_THRESHOLDS` (`src/shared/extremes.ts`), overridable in `radar/config.json`. Snapshot also carries `beta`, `residualPct`, `residualZ` (minimal moves attribution). | `src/watch/measure.ts`, `triggers.ts`, `config.ts`, `types.ts`, `test/watch.test.ts`, `docs/radar-watch.md` | none; fewer wakes, so fewer routine runs |
| 2 | Take/watch/pass rubric and verdict records (**done**, #53: recorded through the ack in KV, not git, see docs/radar-watch.md "Verdicts") | Routine writes one verdict per signal it reviews: `{signalId, coin, kind, stance, direction?, killPx?, cause, sources, at, mark}` as `verdicts/<date>/<HHMMSS>-<COIN>.json` in its existing per-run commit. Prompt gains the rules in §6. | `prompts/routine.md`, `docs/radar-watch.md` (format) | none (git) |
| 3 | Verdict grading (**done**, #53: `GET /api/v1/verdicts?graded=1` and the Today page's Verdicts panel instead of a CLI) | `bun run verdicts score [--days 30]`: read-time grading of verdict files at 4h/24h/72h, absolute and vs BTC, first touch of kill/stop/target on HL 1h candles, day clusters, mean with 95% CI (null under 5 clusters), per stance and kind. Reuse `src/replay.ts`'s grading and stats. Optional Today-page block later. | new `src/verdicts.ts` + CLI entry, `package.json` script, `test/verdicts.test.ts` | HL candle reads on demand; no KV, no LLM |
| 4 | LLM daily cap (**done**, #51: `src/llm-guard.ts`) | One wrapper around every Anthropic call: daily call count and USD estimate in KV (`llm:day:<date>`), checked before the call, fail closed with a 429/503 the UI already handles. Env `LLM_DAILY_CAP`, `LLM_DAILY_USD`. | `src/research/claude.ts` (shared helper), `src/branches/chat.ts`, `src/journal/vision.ts`, `src/core/editor.ts`, `src/intel/run.ts`, tests | 1-2 KV commands per LLM call |
| 5 | Breadth sweep (**done**, #58: `src/watch/breadth.ts`, state on the queue document, see docs/radar-watch.md "Breadth sweep") | Hourly in the watch: from the `metaAndAssetCtxs` calls it already makes (main dex + HIP-3 dexes), flag 24 h movers past a robust z, volume spikes, OI-cap hits and new listings outside `radar/assets.json`. Low severity: queued, never a wake on its own. Dedupe per coin per day. | `src/watch/collect.ts`, `triggers.ts`, `types.ts`, `test/watch.test.ts` | none (no extra HL calls on the main dex) |
| 6 | Macro block (**done**, #55) | Port `radar/macro.ts` as `src/macro.ts` (FRED CSV, Treasury DTS, Yahoo, Polymarket, DefiLlama; changes and z over each series' own history; risk-off tells count) and a `bun run macro` that prints it. The routine and the brief read it instead of searching for the numbers; `src/intel/collect.ts` reuses its FRED part. | new `src/macro.ts`, `src/intel/collect.ts`, `package.json`, `prompts/routine.md`, `prompts/brief.md`, test | keyless, about 20 HTTP calls per run; no storage |
| 7 | Watch-trigger replay and fire rates (**done**, #59: `bun run watch replay`, see docs/radar-watch.md "Replay and fire rates") | `bun run watch replay [--days 60]`: replay the price and funding triggers (OI ones cannot replay: HL has no OI history) over HL 1h candles and funding history with the live cooldowns, print events per week per kind, the busiest coin, and fade/ride forward returns at 4h/24h/72h with day clusters. Weekly GitHub Action writes it to the step summary. Thresholds still change only by a commit to `radar/config.json`. | new `src/watch/replay.ts`, `src/watch-cli.ts`, `.github/workflows/watch-replay.yml`, test | Actions minutes weekly |
| 8 | Novelty detector (**done**: `src/watch/novelty.ts`, one store key written once a day, see docs/radar-watch.md "Novelty") | Once per closed daily bar for the watch universe plus the breadth sweep's top 20: price/activity and funding features vs their full history (≥ 365 bars); push only new extremes, 3-day cooldown per coin, ≤ 3 per day; joint extremes go to the queue as low severity. Journal of hits as a git file per day or one KV key. | new `src/watch/novelty.ts`, `triggers.ts`, `src/sources/hyperliquid.ts`, test | HL `fundingHistory` pages once a day (cache the history in KV per coin, one write a day) |
| 9 | Trap score (**done**, #58: `src/watch/trap.ts`, parity with hypertrade's numbers in `test/breadth.test.ts`) | Pure port of `flow_diagnostics` (price vs OI change, funding z, premium, volume vs prior window, share of volume with the move, extension) into the watch snapshot as a number with its component reasons. Informational, never a trigger. | `src/watch/measure.ts`, `types.ts`, test | none |

## 4. Data worth keeping from hypertrade

| Data | What it is | Needed? | How to carry |
|---|---|---|---|
| `data/playbook.md` | Two graded lessons (L1 failed-breakout longs into a swept low before the reclaim close; L2 funding-premise setups break within 1-2 runs, re-check each run, partial at 1R MFE), with evidence ids | yes | Copy the two lessons into `prompts/routine.md` (§6) and keep the file text in tradespace git, e.g. under `docs/` |
| `data/review/postmortems/2026-10.md`, `data/review/weekly/2026-W45.md` | Per-setup post-mortems behind L1/L2 | as evidence | Copy beside the playbook (small text) |
| `data/setups/ledger.json` | Retired 4 h board: 20 closed, 19 triggered, hit rate 11%, avg −0.09R (90 d) | no (the result is the lesson) | Leave; cite the numbers |
| `data/radar/notes/2026-11-03..14.md`, `calls.json` (empty), `state.json` | Radar research notes; no call ever landed | no | Leave |
| `data/lab/*.json` | Daily Market Pulse: only catalogue rule **ids** (`fd4c0f75e3a152f3`, `02f027adc844355f`, `880aad52d0930040`, earlier `a3184481f0adc8cf`, `12cb9d5129185e2b`) and an hl-cycles regime | the rule bodies would be, the ids are not | **At risk:** rule bodies lived only in the Lab store (`lab_rules` in Postgres, or `~/.hypertrade/lab.json` locally; not present on this machine). If the old Supabase project still exists, export `lab_rules` (and `lab_trials`) to a JSON file in tradespace git before it is deleted; otherwise they are lost *(inferred: the DB's current state was not checked)* |
| Other Postgres tables (branches, thesis ledger rows, `extreme_events`, `extreme_calibrations`, `agent_records`) | Live state while prod had a DB | branches and open theses, if any exist | Same caveat: export from Supabase if reachable. Branch configs load as-is in tradespace (`src/branches/config.ts` mirrors the schema); thesis revisions can be replayed through `POST /api/v1/thesis/:kind/:key/revise` *(inferred)* |
| `data/marketstate/*`, `data/sectors/*`, `data/board/*`, `data/signals/*` | Routine-written briefings, sector baskets, retired board, daily signal digests (to 2026-11-02) | no | Leave |
| `DEFAULT_EXTREME_THRESHOLDS` (`src/shared/extremes.ts`) | Code defaults for the three detectors, tuned for frequency | yes (port 1) | Copy the numbers into `src/watch/config.ts` defaults |
| Research numbers in `docs/TASKS.md` and `docs/EXTREMES.md` | Event studies of funding windows, extremes fire rates | yes | Carry into §6 below; nothing to copy as files |
| `docs/FEATURES.md` appendix | Trial history (N = 9) of the authored daily setups, all insufficient or rejected | as a record | Leave; it says those setups are not an edge |
| `src/server/intel/graph-seed.ts`, `intel/calendar.ts` | Exposure edges; static 2026-2027 FOMC/CPI/NFP dates | no | Leave (tradespace reads a live calendar) |
| Design tokens and themes | Hyperdash and the theme contract | already ported | — |

## 5. Conflicts to resolve

| # | Conflict | Recommendation |
|---|---|---|
| 1 | **Up to three Propr order sources on one account**: hypertrade desk venue (`DESK_VENUE=propr`, tag `PRD`, `desk/propr/ids.ts`), tradespace scan executor (`PRX`), tradespace agent ladder (`AGT`). Each sweeps only its own tag; hypertrade's desk refuses to trade while `PRX` orders exist, tradespace does not look for `PRD`. Firm-rule counters (entries per day, open positions) are account-wide. | Remove `PROPR_*` and set `DESK_VENUE` to paper (or unset) on every hypertrade deployment, and disable its schedulers (#4). Then only `PRX` and `AGT` remain, which tradespace already serializes per instance. *(Hypertrade's live env values were not checked.)* |
| 2 | **Approval policy differs**: hypertrade sent every Propr entry and agent exit through manual approval (docs/PROPR.md); tradespace's executor places long shots automatically when `PROPR_LIVE=true` and the scan ran with its executor (since replaced by the execution engine). | Decide once and write it in `docs/account-plan.md`. If manual wins, keep every account on dry or approve and let the routine propose ladders. |
| 3 | **More than one routine**: "Hypertrade alerts" (hypertrade `CLAUDE_ROUTINE_URL`), the hypertrade radar scheduled task, "tradespace events", "Trading brief diario" (`prompts/brief.md`), and the "Duet radar" that the events routine fires on every run (`prompts/routine.md` "Hand-off to Duet"). | Delete the hypertrade routine's API trigger and the radar task. Keep "tradespace events" as the one routine; fold the daily brief into it as a mode started by the watch's daily idle wake (`RADAR_IDLE_WAKE_H`, `src/watch/wake.ts`). The Duet hand-off doubles routine runs per wake: keep it only if Duet is the owner's chosen reading surface, else drop it. Since #60 the Duet radar is deleted and the Duet relay's instructions live in `prompts/duet-relay.md`. |
| 4 | **hypertrade schedulers still on**: `.github/workflows/cron.yml` pings `/api/cron/run-due` every 15 min and `extremes-calibrate.yml` runs weekly against a prod with no database. | Disable both workflows (or delete their `schedule:`); also unset `CRON_IN_PROCESS` anywhere hypertrade still runs. Burns Actions minutes and could start a desk tick (#1). |
| 5 | **Duplicate push paths**: tradespace's watch and scan each pushed the phone besides firing the routine, and the routine's summary reaches the phone and Duet. | Done: one channel, the routine's summary; every event goes through the signal queue (#62; docs/radar-watch.md, "One push per event"). |
| 6 | **Two scanners with overlapping signals and several scan schedules**: the Fly watch (5 min) and the scan (Vercel `schedules.scan` 8×/day; `src/scheduler.ts`; `scan.yml`) both detect funding extremes and sweeps and both wake the routine. | Keep Vercel's scan schedule as the one scan path (README already says schedule it in one place), delete the Coolify/`scheduler.ts` route, and route scan ideas through the watch's queue rather than a separate wake. |
| 7 | **`HYPERTRADE_URL` dependency**: tradespace reads hypertrade's liquidation board (`src/sources/hypertrade.ts`, watch "Tracked" clusters, scan sweep text). Prod has no DB or crawler, so it is empty or failing. | Unset `HYPERTRADE_URL`/`HYPERTRADE_TOKEN` on Fly and Vercel; remove the source in a later cleanup. |
| 8 | **Supabase feed**: tradespace still writes the claude.ai Trading Desk artifact feed into hypertrade's Supabase (`sql/trading-desk-feed.sql`, `SUPABASE_URL`). | Drop it with the one-UI rule; unset the two variables. |
| 9 | **Two thesis ledgers, one contract**: hypertrade's Postgres ledger and MCP tools vs tradespace's KV ledger. | tradespace is the ledger. Remove any MCP connector pointing at hypertrade's `/api/mcp`. Export open theses first (§4). |
| 10 | **Word clashes**: "narrative" (hypertrade sector basket vs tradespace binary outcome), "regime" (`src/regime.ts` structure, `src/intel/` thesis, `src/cycle/` Vector), "queue" (hypertrade attention queue vs tradespace signal queue), "radar" (hypertrade twice-daily routine vs tradespace watch). | No code change; keep tradespace's meanings and note them in `docs/radar-watch.md` when ports land. |

## 6. What not to lose in the move

Rules and lessons encoded in hypertrade docs and prompts that the tradespace routine should carry (into
`prompts/routine.md` unless noted).

From `docs/EXTREMES-ROUTINE.md` (job B):

- One verdict per event key: **take**, **watch** or **pass**. Most events are pass or watch.
- **take needs all four**: (a) the imbalance is still there now; (b) the cause does not make the move permanent (an
  exploit, a delisting or an insolvency is the news, not an overshoot); (c) Hyperliquid 24 h volume ≥ $20M; (d) a 4H
  level where the idea is wrong (the kill level: below the move's low for a long, above its high for a short).
- **watch**: plausible but one condition is missing and could arrive (cause unknown, level not yet tested, macro print
  within 2 hours); name the missing condition.
- **pass**: retraced, explained and priced, the move is the news, thin liquidity, or the numbers could not be
  confirmed. If the mark has retraced more than half the event's move: pass, "retraced before review".
- Classify the cause: forced deleveraging with no news; a dated token event (listing, delisting, unlock, exploit,
  governance vote, migration); market beta (BTC and majors together, or a CPI/NFP/FOMC print in the window: use the
  residual); nothing found.
- Skip a coin that got a take in the last 24 h unless the facts changed.
- At most 4 web searches per event and 10 per run; dated primary sources only; drop anything undated.
- Never use a number that was not confirmed from the API or the signal file. Never set entry, target or size in the
  verdict: code prices them, the stop is the farther of the template stop and the kill, at least 0.75 ATR, and a take
  under 2:1 opens nothing.
- Describe the signal, the level and the risk; never "buy" or "sell". No verdict without a cause stated in one
  sentence.

From `docs/EXTREMES.md` (for the watch, port 1 and 7):

- At most 3 pushed events per UTC day; the rest stored. Rank by how far each is past its own kind's cut, not by raw
  severity (severities of different kinds are not comparable).
- Store before send; never retry a send (a lost alert is preferred to a repeat; a retried routine fire starts a second
  session).
- Calibrate for frequency only (about 1 a week per kind, band 0.5-1.5), with a per-coin cap of 2 events per kind in the
  window so one coin in a broken volatility regime cannot carry the estimate (on 2026-11-14, 7 of 10
  `price_dislocation` events were one coin). Forward returns are shown, never optimized.
- Grade on what was actually placed (the priced stop and target, first touch) as well as hold-to-horizon; say that
  snapshot-based touches undercount wicks.

From `CLAUDE.md` conventions and the Intel/Moves specs:

- Alerts are informational and rare: facts (n, clusters, interval), never a verdict; dedupe and cooldown; no repeat
  pings.
- Statistics: cluster by day (one market move fires many coins); confidence interval is null under 5 clusters; read a
  thin sample as thin.
- A layer that is unavailable says why; unknown is never zero ("news unknown" is not "no news").
- LLM output is validated and fails closed; the daily LLM cap fails closed before the provider call.
- A second evaluation path (replay vs live) needs a parity test.
- Hindsight timing is flagged as hindsight (already in tradespace branches).

From `data/playbook.md` (graded lessons, add to the routine's order rules):

- **L1**: longs entered into a swept low before the reclaim close (squeeze premise on negative or neutral funding)
  stopped out with MFE under 0.5R (3 cases). Wait for the reclaim close or pass. tradespace's sweep step c is that
  close: an order before c is against L1.
- **L2**: setups whose premise is an HL funding level or an HL-vs-CEX funding gap broke within 1-2 runs (8 cases);
  cancelling on the premise banked R. Re-check the funding premise on every run; take a partial once MFE passes 1R.

From research results (docs/TASKS.md, docs/FEATURES.md, README "Routine"):

- Fading high funding is flat on every window tested (z7, z14, z30; 8 majors, 2025-06-29 to 2026-11-09, 3-day hold,
  net of fees and funding). Do not treat `funding_extreme` on the crowded side as an edge by itself.
- The one lead: long after 30-day low funding (z30 < −2), +0.18R over 138 events, 46 weeks, holdout +0.18R on 37
  events. Untested on more coins; a daily condition, not intraday.
- The 4 h LLM setup board lost −1.77R over 24 setups (all low conviction; it never saw news, sectors or HIP-3) and was
  retired; the board's ledger closed 20 at an 11% hit rate. LLM-written setups without code-built levels and grading
  are not an edge.
- The authored daily setups (`negative_funding_squeeze`, `crowded_long_fade`, `capitulation_reclaim`,
  `trend_pullback_oi_reset`, trial N = 9) were insufficient or rejected; the regime block on `crowded_long_fade` was
  supported by the evidence.
- Extremes thresholds were tuned for frequency once, never for returns; ten events say nothing about edge.

From `docs/PROPR.md` and the radar macro block:

- Propr leverage is a per-trade choice from 1x to the coin's cap; it never changes the risk-sized size (already the
  rule in tradespace's executor).
- Macro bar (radar §3 condition 5): note when a call lands with 3 or more risk-off tells (net liquidity falling over
  4 weeks, HY spreads +25 bp over 4 weeks, vol z ≥ 2, dollar +2% over 4 weeks, FOMC move odds ≥ 60%) or a
  FOMC/CPI/NFP print inside its window, so the grading can compare those calls with the rest.
