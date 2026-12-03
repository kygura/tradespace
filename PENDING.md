# Pending

Open work carried between sessions. Newest first. Remove an item when it is done.

## Desk loop: not running yet (3 Dec 2026)

The desk (`src/desk/`, `docs/desk.md`) is built and tested (branch `claude/kind-feynman-pylvsq`) but not running
anywhere. A dry `bun run desk --once` worked on the Ample server (`srv_00956470`, checkout `/srv/tradespace`, state
`/data/desk`, next to `propr-agent`); no service was started.

Blocked on three variables: `ANTHROPIC_API_KEY`, `KV_REST_API_URL`, `KV_REST_API_TOKEN`. Without the KV pair, tickets
only reach the log, not the phone (they go out as `manual_order` / `limit_breach` items on the signal queue). In the
tradespace Vercel project (team `projects-8bb1`) all three are stored as *sensitive*: Vercel never returns them, so they
cannot be copied by a tool. The KV pair belongs to the `tradespace-kv` Upstash store (free plan, 500K commands a
month).

Decide first: **one consolidated backend** for the always-on parts (the radar watch, the desk loop, the scheduler).
Candidates explored so far: Fly.io (the watch runs there now, `deploy/fly-watch.sh`), Render, Ample. Then either:

1. Run the desk where the secrets already are: a scheduled `/api/cron/desk` tick on Vercel every 10–15 min, desk state
   in Upstash instead of files (`src/desk/ledger.ts` already mirrors to it), owner commands (`fill`, `skip`, `ack`,
   `close`, `balance`) through the journal page or the CLI against the store.
2. Or run the loop as a long-lived process on the chosen backend, with the three values set there by the owner (Upstash
   console → REST tab; a fresh Anthropic key).

Never run two desk loops on the same accounts: each would send every ticket.

Before the first ticket: `bun run desk balance breakout-10k-pro <balance>` and the same for `breakout-25k-pro`.

## Desk follow-ups

- A ticket that expires before its fill is reported cannot be revived with `desk fill`; the position has to be entered
  by hand. Fix in `src/desk/ledger.ts` (fill from history).
- Propr: one account per process (`PROPR_ACCOUNT_ID`), and only balance and equity are synced, not positions.
- Minimum stop is 1.0 × 1h ATR (`DESK_MIN_STOP_ATR`). Consider 1.5 for hand-placed tickets, at the cost of fewer
  tickets.
- Risk limits are the eval-safe defaults in `radar/desk-accounts.json` (0.5% / 0.75% per trade, 2 open, 3 entries a
  day, R:R ≥ 2). Adjust there, not in code. propr-desk's competition settings are not used and propr-desk stays as is.
- `radar/profiles.json` still lists `breakout-10k-turbo` and `propr-25k-turbo`; the routine sizes its own order
  suggestions from it. Update it to the two Breakout 25K/10K Pro accounts (and the current Propr state, if any).
- `bun run typecheck` reports one error in `test/backtest-flip.test.ts:70` (TS2769), not from the desk work.
- Market-session and news volatility windows for the intel layer: queued as a separate task (see the session's
  suggestion "Add market-session volatility windows to intel layer").
