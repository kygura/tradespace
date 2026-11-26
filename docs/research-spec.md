# tradespace: research desk spec

Addendum to `docs/frontend-spec.md` and `docs/calm-desk-spec.md`. The calm rules still hold: research informs a
plan, it never places one, and its copy describes the plan, not the market's urgency.

## What it adds

1. **Your thesis.** Per coin: bias (long, short, neutral), a short written thesis, an invalidation price, a review-by
   date. Written by you, stored in the journal. The plan form says when a plan goes against your own thesis (advice,
   never a block). A thesis past its review date is marked stale.
2. **Daily desk note.** Once a day (and on demand), Claude reads the desk's own data — regime and cycle overlay,
   Hyperliquid funding / OI / 24 h moves for the universe, the scan's latest ideas, open trades, your theses — searches
   the web for news and catalysts, and writes a short note per coin: what's going on, whether it agrees with your
   thesis, catalysts, risks, with sources linked.
3. **Weekly journal review.** Every Monday (and on demand), the numbers are computed from the journal by pure code
   (trades, win rate, R, R by coin / weekday / regime fit / thesis fit, losses in clusters, plans refused, cooldowns
   hit), then Claude reads those numbers plus the week's trades and notes and writes findings with evidence: what to
   keep doing, what to change. No web search.

## Model and API

- `@anthropic-ai/sdk`, `claude-opus-5-5` (override `RESEARCH_MODEL`), adaptive thinking (always on), effort
  `medium` for the note and `high` for the review, server-side refusal fallbacks
  (`betas: ["server-side-fallback-2026-07-01"]`, `fallbacks: "default"`), streaming with `finalMessage()`.
- Web search: server tool `web_search_20260209`, `max_uses` 8, handle `pause_turn` by continuing.
- Output: structured JSON (`output_config.format`, JSON schema) for both note and review. Sources come from the
  `web_search_tool_result` blocks, deduped, and the note refers to them by index.
- Key: `ANTHROPIC_API_KEY` (already used by screenshot reading). Without it the research endpoints answer
  `{ enabled: false }` and the desk says research is off.
- Vision fix: `src/journal/vision.ts` forces `tool_choice` on `claude-sonnet-5-5`, which that model rejects. Move it
  to the SDK with structured output instead.

## Storage (KV via `journal.kv`)

- `journal.theses`: `Thesis[]` inside `JournalData` (normalized to `[]` for old data).
- `research:note`: the latest `DeskNote`; `research:notes`: the last 14, newest first.
- `research:review`: the latest `WeeklyReview`; `research:reviews`: the last 8.
- `research:lock:note` / `research:lock:review`: `{ startedAt }`, so two generations don't run at once (stale after
  6 min).

## Shapes

```ts
type Thesis = { coin: string; bias: "long" | "short" | "neutral"; text: string; invalidation: number | null;
  review_by: string | null /* YYYY-MM-DD */; updated: string /* ISO */ };

type Source = { title: string; url: string };
type CoinNote = { coin: string; read: string /* 2–4 sentences */; thesis_fit: "agrees" | "disagrees" | "mixed" | "no_thesis";
  catalysts: string[]; risks: string[]; sources: number[] /* indexes into DeskNote.sources */ };
type DeskNote = { id: string; created: string; model: string; summary: string; coins: CoinNote[]; watch: string[];
  sources: Source[]; usage: { input_tokens: number; output_tokens: number; web_searches: number } };

type ReviewNumbers = { week_start: string; trades: number; wins: number; win_rate: number | null; total_r: number | null;
  avg_r: number | null; by_coin: { key: string; trades: number; total_r: number }[];
  by_weekday: { key: string; trades: number; total_r: number }[];
  against_regime: { trades: number; total_r: number }; against_thesis: { trades: number; total_r: number };
  plans: { saved: number; placed: number; refused: number }; stop_outs: number; overrides: number };
type Finding = { title: string; detail: string; evidence: string[] };
type WeeklyReview = { id: string; created: string; model: string; numbers: ReviewNumbers; findings: Finding[];
  keep_doing: string[]; change: string[]; usage: { input_tokens: number; output_tokens: number } };
```

## API

- `/api/state` adds `theses: Thesis[]` and `research: { enabled, note: { id, created } | null, review: { id, created } | null }`.
- `PUT /api/theses/:coin` `{ bias, text, invalidation?, review_by? }` → `{ state }`. `DELETE /api/theses/:coin` → `{ state }`.
- `GET /api/research` → `{ enabled, note: DeskNote | null, review: WeeklyReview | null, running: { note, review } }`.
- `POST /api/research/note` and `POST /api/research/review` → generate now, `{ note }` / `{ review }`. 409 while one is
  running, 429 if the last one is under 30 minutes old (body says when), 503 when not enabled.
- `POST /api/plans/check` `checks` gains `thesis: { fit: "with" | "against" | "neutral" | "none" | "stale", note: string }`.
  Advice only: never in `blocks`, never changes `ok`.

## Schedule

- `bun run research note` and `bun run research review` (CLI, `src/research/cli.ts`) generate and write to KV.
- `.github/workflows/research.yml`: note daily at 07:13 UTC, review Mondays at 07:43 UTC, plus `workflow_dispatch`.
  Needs `ANTHROPIC_API_KEY`, `KV_REST_API_URL`, `KV_REST_API_TOKEN` as repo secrets.
- `vercel.json`: `api/server.ts` `maxDuration` 300, so the on-demand button can wait for a run.

## Desk

- **Today**: a "Desk note" panel under the regime strip: summary, a card per coin (read, thesis fit, catalysts, risks,
  sources as links), "watch" list, when it was written and by which model, a quiet "Write a fresh note" button. No
  note yet: "No note yet today. Nothing to read." Research off: says the key isn't set.
- **Theses**: an editor (new tab `/theses`, also linked from Today's coin cards): one row per coin with bias,
  thesis, invalidation, review-by; stale ones marked.
- **Plan form**: the thesis fit line under the plan's numbers.
- **Performance**: a "Weekly review" panel: the numbers, findings with evidence, keep doing / change, "Run the review".

## Change: no on-demand note, research per plan

The "Write a fresh note" button is gone: an on-demand market read invites the impulse the calm desk slows down.
The daily note arrives on its schedule only; with none yet, the panel says when the next one comes (07:13 UTC).
`POST /api/research/note` is removed; `bun run research note` (the workflow) still writes it. The weekly review keeps
its button.

**Plan research.** Research happens at the one moment it matters: when a plan is written.

- After a plan is saved (draft, placed or refused), the desk calls `POST /api/plans/:id/research`. Claude researches
  that one coin and side with web search and the desk's data (regime, Hyperliquid funding / OI / 24 h for the coin,
  your thesis, the plan's ladder, stop and target) and answers:
  - `summary`: 2–3 sentences on the setup as it stands,
  - `since_thesis`: what changed since your thesis was written (or "No thesis for this coin."),
  - `against`: up to 4 concrete things that would prove the plan wrong, beyond the stop,
  - `positioning`: whether funding and open interest lean with or against this side, in one or two sentences,
  - `stance`: `"supports" | "challenges" | "mixed"`, the research's read of the plan relative to your own reasons,
  - `sources`: links, only URLs that came back from the search.
- Once per plan. Stored on the plan as `plan.research` (`PlanResearch | null`) and
  `plan.research_status` (`"none" | "running" | "done" | "failed"`, with `research_error` on failure).
  409 if running or done, 503 without a key, 502 on a failed call (status `failed`; it can be retried once more).
- Advice only: never a block, never changes `checks.ok`, never delays placing.
- Model and API as the note (Opus 5.5, `web_search_20260209` with `max_uses` 5, structured output, effort
  `medium`, fallbacks, the same two-call fallback). About $0.15–0.40 per plan.

```ts
type PlanResearch = { created: string; model: string; summary: string; since_thesis: string; against: string[];
  positioning: string; stance: "supports" | "challenges" | "mixed"; sources: Source[];
  usage: { input_tokens: number; output_tokens: number; web_searches: number } };
```

**Review link.** `ReviewNumbers` gains `by_research: { key: "supports" | "challenges" | "mixed" | "none"; trades: number;
total_r: number }[]` (closed trades grouped by their plan's research stance), and the review prompt is told to say
whether trades the research challenged did worse, once the sample allows it.

**Desk.** The plan form shows "Researching this plan…" after a save and the result under the plan's numbers when it
lands (poll `/api/state` every 15 s while any plan is `running`, at most 4 minutes). Each plan in the plans list
shows its research collapsed: stance as text, summary, against, positioning, sources. The Performance review shows
the by-research table.

## Signal evidence: the replay and the score

- **Replay** (`src/replay.ts`, `bun run replay`): a pure walk-forward of the scanner on Hyperliquid 1h candles. At
  scan hour t a coin is the bars closed before t plus t's open; the ideas come from the live functions
  (`computeFeatures`, `detectSignals`, `buildIdeas`, `bestIdea`, `selectIdeas`), so the replay cannot drift from the
  scan (`test/replay.test.ts` holds the parity and no-lookahead checks). Fresh ideas are graded to stop, target or 72h
  on 1h bars (stop first inside one bar), net of a 0.15% round-trip fee.
- **Output**: per setup and side, n, UTC-day clusters, hit rate, breakeven hit rate at the mean quoted R:R, mean net R
  and its 95% day-clustered bootstrap interval; `insufficient` under 30 clusters. Facts only.
- **Summary file**: `bun run replay --write` rewrites `src/replay-summary.json`; `src/format.ts` quotes one line of it
  under every idea (CLI table and push). No row for a setup reads `replay: no evidence`; an empty file reads
  `replay: not run`. The numbers are never written by hand.
- **Limits**: price-only (only `fade_extension` and `sweep_reclaim` fire), no regime weighting, fixed coin list, one
  window, overlapping 72h outcomes.
- **Score**: surprise × confluence. R:R was removed from it (it ranked ideas backwards in the replay); `rr` stays a
  field and the minRR gate stays. Any note or review that reads `score` should treat it as "how unusual", not as
  expected value.
