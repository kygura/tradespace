# The setups inbox and the Tradespace connector

Submit a trade plan from any client (Claude, Claude Duet, Claude Code, curl) straight into the desk. No PR, no
hardcoded position: the plan lands in Upstash (`desk:inbox`), the desk loop on Ample watches it, the "tradespace
events" routine researches it, and the desk decides at the trigger and routes by each account's mode. The hourly
`ledger` workflow copies the inbox, the modes and the setups log to the `ledger` branch as JSON, so the history is
also in git.

## Add the connector

- URL: `https://tradespace-projects-8bb1.vercel.app/api/mcp` (Streamable HTTP).
- Auth: `Authorization: Bearer tsk_...`. Make the key with `bun run agent key create <name> journal:read,journal:write`.
  That key submits, annotates and tracks; it cannot send an order or switch a mode.
- `trade:execute` goes on its own key (`bun run agent key create <name> trade:read,trade:execute`): it can set an
  account to `dry` or `approve`. `auto` is switched on only from the desk page signed in (`JOURNAL_PASSWORD`).
- `THESIS_AGENT_KEY` (the routine) reaches REST only, never MCP: it reads the inbox, submits setups (logged, not armed,
  unless `SETUP_ROUTINE_ARMS=1`), annotates, writes reads and holds. It cannot arm, cancel, fill or change modes.

## What a setup goes through

1. `setup_submit`: coin, side, limit entries (several make a ladder) or a market entry, stop, 1 to 6 targets, target
   accounts (empty: every enabled one), optional trigger, expiry (default 72 h), risk cap, R:R bar, rationale and
   invalidation. Armed by default.
2. The next desk poll sizes it per account (`preview`), nothing sent.
3. Near the trigger (`SETUP_NEAR_PCT`, default 1%) the desk wakes the routine once (`setup_near`). On a cadence
   (`SETUP_REVIEW_MINUTES`, off by default; 30, 60 or 1440 are the usual) it wakes it for every live setup
   (`setup_review`).
4. The routine researches and writes `setup_read`: verdict go, hold or skip; bias; confidence 0 to 1; size_mult 0.1
   to 1; thesis; invalidation; evidence; sources. Annotations carry the long-form narrative.
5. At the trigger the desk asks the decider (`docs/decider.md`), re-reads the live price, and on a take marks the setup
   fired (once, compare-and-set) and routes it per account:
   - `dry` (default): sized and logged, nothing sent.
   - `approve`: Propr's approval queue, a phone ticket for Breakout.
   - `auto`: sent to Propr, but only with a fresh read; without one it falls back to `SETUP_AUTO_WITHOUT_READ`
     (default `approve`).
6. `trade_fill`, `trade_close` record what happened; `trade_log` records a trade taken elsewhere.

A limit's default trigger sits 0.25% before its nearest entry, so the ladder goes in resting. Rungs the price already
went through are dropped; if all are, the entry goes in at market after the live re-check.

## Guards, in code, on every route

- The desk's own entry guards and sizing (stop distance against the 1h ATR, limit through the mid, entries a day,
  open trades, daily loss and the drawdown floor per account policy).
- `SETUP_MAX_FIRES` setups (default 2) per `SETUP_WINDOW_MINUTES` (default 360).
- `SETUP_MAX_RISK_PCT` and the setup's own `max_risk_pct`: a ticket over the cap is refused.
- The read's `size_mult` and the decider's `risk_scale` only shrink risk; nothing raises it above the account policy.
- Live re-check before routing: no price holds, past the stop skips, more than `SETUP_NEAR_PCT` away from the trigger
  holds, R:R under 1 skips.
- `DESK_DRY=1` (the Ample default) sends nothing in any mode; the firm's own flags (`PROPR_LIVE`, `PROPR_API_KEY`,
  `PROPR_ACCOUNT_ID`) still apply. Those are the owner's to set.

## REST

Same tools over `/api/v1`: `GET/POST /api/v1/inbox`, `GET/PATCH /api/v1/inbox/:id`,
`POST /api/v1/inbox/:id/{annotate,read,hold,release,arm,cancel,fill,close}`, `POST /api/v1/trades/log`,
`PUT /api/v1/desk-modes`. The desk page uses `/api/inbox...` and `/api/desk-modes` with its session.

## Propr's rules on bots

Propr's rulebook (https://www.propr.xyz/rules, read Dec 7 2026) lists automated trading as permitted ("Automated
trading is permitted") and copy trading between your own Propr accounts as permitted. It prohibits opposing positions
across your Propr accounts or on outside venues, latency arbitrage against its feed, wash trading, and strategies that
cannot be replicated live. The inbox sends the same side to every account it routes, so it never hedges across them.
