# The desk (`bun run desk`)

An agentic trading loop for the owner's prop-firm evaluation accounts, ported from the propr-desk agent and retargeted
from the Propr paper competition (indices, gold, oil, ranking by P&L) to crypto perps and **passing evaluations**:

1. Two **Breakout Pro 1-step evaluations** ($10K and $25K). Breakout has **no API**: the desk never places orders there. It
   sends fully sized, rule-checked **tickets**; the owner places them by hand and reports the fill.
2. Pass, withdraw the profit as USDC, buy **Propr** evaluations with it (`bun run desk path`).
3. Propr has an API. A Propr account is a line in `radar/desk-accounts.json` with `"broker": "propr"`; switching it on is a
   config change (`"enabled": true`), no code change. Orders go through the repo's Propr agent path (`src/core/propr.ts`),
   dry run unless `PROPR_LIVE` says otherwise.

Passing matters more than profit size: a breached daily limit or drawdown floor ends the account; a slow week costs nothing.

## Architecture

| File | What it does |
|---|---|
| `src/desk/types.ts` | Shared contract: accounts, rules, state, intents, tickets, sizing. |
| `src/desk/rules.ts` | `radar/desk-accounts.json` → accounts with the firm's rules (Breakout Pro, Propr). |
| `src/desk/risk.ts` | Room under the daily limit and the floor after every open stop and unconfirmed ticket; sizing per account (risk %, fixed leverage, position caps, near-target protection); the hedge ban; stop moves only tighten. |
| `src/desk/ledger.ts` | One JSON state per account in `DESK_STATE_DIR` (balance, positions, unconfirmed tickets, history, closes). |
| `src/desk/alerts.ts` | Ticket texts; delivery through the signal queue (one channel to the owner, see below). |
| `src/desk/path.ts` | The funding path Breakout → USDC → Propr evaluations. |
| `src/desk/loop.ts` | Config, spend ledger, fingerprint gate, wake triggers, routing, screener, decider tool loop, rules-only mode, upkeep alerts. |
| `src/desk/tools.ts` | The decider's tools and the one code path every entry takes: guards → sizing per account → ticket → broker. |
| `src/desk/prompt.ts` | System prompt (eval-passing mindset, each account's rules), the live room text, the screener prompt. |
| `src/desk/broker*.ts` | `manual` (record + alert, idempotent per ticket) and `propr` (adapter onto `src/core/propr.ts`). |
| `src/desk/verdicts.ts` | Routine mode: the routine's fresh take verdicts → entry intents for `proposeOpen`. |
| `src/desk/setups.ts` | The setups log (`desk:setups`): every entry built or refused, one record per account, read by the web app and the routine. |
| `src/desk/main.ts` | Wiring and the forever loop: poll, upkeep, wait for a wake, tick; health endpoint. |
| `src/desk/cli.ts` | `bun run desk ...` commands. |

### One tick

Every `DESK_POLL_SECONDS` (60) the loop reads Hyperliquid mids and runs **code-only upkeep**: expire tickets past their
time, mark positions to market (Propr: read the balance from the API), and alert once when a price crosses a position's
stop or target (the ledger learns of a fill only from the owner), when the worst case of all stops leaves less than the
account's buffer to the daily limit or the floor, or when the target is reached. Then it looks for **wake triggers**:

| Trigger | Tier |
|---|---|
| The book changed (the owner reported a fill, close or balance) | hard |
| A move of 2 × `DESK_MOVE_ATR` × the 1h ATR since the last tick (BTC, held coins, radar coins) | hard |
| Price within `DESK_NEAR_ATR` × ATR of a position's stop or target; a position without a stop | hard |
| An account's daily reset within `DESK_RESET_WARN_MINUTES` with risk open | hard |
| A smaller move (1 × `DESK_MOVE_ATR`), price at an unconfirmed ticket's entry | soft |
| An unconfirmed ticket's entry the market ran 1 × the 1h ATR away from, in the trade's direction (re-armed under 0.5 ATR) | soft |
| A fresh radar idea at or above `DESK_MIN_IDEA_SCORE`, a new medium/high watch signal | soft |
| The review backstop every `DESK_REVIEW_MINUTES` | soft |

### Routine mode (the default)

With `DESK_DECIDER` unset or `routine` the loop calls no model. The same triggers decide whether a wake is worth sending;
a wake goes on the signal queue as one `desk_wake` item (high when a trigger is hard, medium otherwise) with the desk's
snapshot in its detail, and the watch wakes the "tradespace events" routine with it through the routine's API trigger,
which runs on the owner's plan usage, not API credits. A high one wakes past the 10-minute floor; watch signals are not
re-sent (the watch already queued them) and a review or a startup with nothing open is skipped. The fingerprint gate and
`DESK_MAX_DECISIONS_PER_HOUR` still hold (open-risk triggers exempt). Every 2 minutes the loop reads the routine's
verdicts (`signals:verdicts`): a fresh `take` (under 30 minutes old) with a kill and a target goes through the guards and
sizing below as a limit at the better of the mark it was judged at and the mid, one ticket per enabled account; a take
without both levels is journaled as not ticketed. The routine decides; code sizes and refuses.

### API mode (`DESK_DECIDER=api`)

Hard triggers run the **decider** (`DESK_DECIDER_MODEL`, default `claude-opus-5-5`) with the tools. Soft ones first ask the
**screener** (`DESK_SCREENER_MODEL`, default `claude-haiku-5-5`) for a JSON yes/no on a compact snapshot. Every call is paid
into `spend.json` per UTC day against `DESK_DAILY_BUDGET_USD`: from 80% only triggers about open risk (fills, stops,
targets, a missing stop, a manual tick) still run, from 100% nothing does; an unreadable spend file counts as spent until
midnight. At most `DESK_MAX_DECISIONS_PER_HOUR` decider runs an hour (open-risk triggers are exempt). A review with nothing
material changed since the last evaluation (same book, thesis and radar ideas, no 0.5 ATR move on a held coin) is
skipped for up to `DESK_MAX_IDLE_MINUTES`; a restart within 20 minutes with the same book is free.

The **radar** is the repo's own scan (`src/scan.ts`: ideas, features, regime, narratives) over the crypto coins of
`radar/assets.json`, re-run every `DESK_SCAN_MINUTES`, plus the watch's signal queue when the desk's store is configured.

### Guards on every entry (LLM or rules-only)

Ported from propr-desk's `backend/src/guards.ts` and agent tools, adapted to crypto: stop at least `DESK_MIN_STOP_ATR`
(1) × the 1h ATR14 from the entry and at most `DESK_MAX_STOP_PCT` (8%); a limit must rest (a long limit above the mid is
refused) and sit within `DESK_MAX_ENTRY_AWAY_PCT` (4%) of the mid; at most `DESK_MAX_ENTRIES_PER_DAY` (3) proposals a UTC
day across accounts; no re-entry on a coin for `DESK_COOLDOWN_MINUTES` (240) after a losing close. Then `risk.ts` sizes
the ticket per enabled account (R:R ≥ the account's minimum after fees, room after every stop, the buffer, max open
trades, Breakout's fixed leverage per coin, the firm's position caps, risk cut near the target) and refuses a side
opposite to anything another desk account holds or has unconfirmed (hedge ban). The same idea is not ticketed twice
while its ticket is unconfirmed. Tickets expire after `DESK_LIMIT_TTL_MINUTES` (240) for limits and
`DESK_MARKET_TTL_MINUTES` (15) for market orders; the decider may set `expiry_min`.

Event blackouts, the race and competition end date, session windows and the desk-HTTP/Blob heartbeat of propr-desk were
not ported (crypto trades around the clock; there is no desk server for this loop).

### Rules-only mode

With `DESK_DECIDER=rules`, or `api` without `ANTHROPIC_API_KEY`, there is no LLM spend: on each wake the best fresh radar idea at or above the score bar goes
through the same guards and sizing as a limit at the better of its entry and the mid, one proposal a tick. The owner
still gets tickets at the bare minimum.

## The setups log (dry mode)

Every entry `proposeOpen` builds or refuses is one record per account on `desk:setups` (Upstash, newest first, 500
kept): source (Claude routine, radar rules, API decider), status (`dry`, `ready`, `refused`, `skipped`, `failed`),
coin, side, order type, entry, quantity, notional and the firm's leverage, stop, take-profits, $ risk and % of
balance, R:R, the room to the daily limit and to the floor before it and the risk as % of each, the trigger (which
signal, when, at what price, when the routine took it), the reason, the invalidation, the checks it passed, warnings and
when it lapses. A refusal before any account (no price, a guard) is one record with no account.

It is written in every mode. With `DESK_DRY=1` (the Ample default) it is the desk's only output: the owner reads it on
Today and per firm on Accounts, copies a ticket as text (for the order form or a chat with Claude) or opens it in the
Journal's plan form, and places what he wants by hand. The routine reads it with `GET /api/v1/setups`
(`account`, `status`, `limit`) to talk a setup over. `GET /api/setups` is the web app's read.

## The manual Breakout workflow

1. A ticket arrives (the signal queue → the "tradespace events" routine → phone push, `docs/radar-watch.md`, "One push per
   event"): account, side, coin, order type and price, **quantity**, notional and the firm's fixed leverage, stop, targets,
   risk in $ and %, R:R, room left, the ticket id (`T7K2`) and its expiry.
2. Place it on Breakout exactly as written (quantity, limit price, stop, take-profit). Late or price gone: skip it.
3. Report back from the checkout (or the host's shell):

   ```sh
   bun run desk fill T7K2 --price 99480 [--qty 0.043]   # filled: creates position P-T7K2
   bun run desk skip T7K2                               # not placed
   bun run desk ack T8M3 [--price P]                    # a stop move / reduce / close ticket was done
   bun run desk close P-T7K2 --price 98510              # the position closed (stop, target or by hand)
   bun run desk balance breakout-10k-pro 10234.5 [--equity 10180]   # sync from Breakout's dashboard
   bun run desk status                                  # room, positions, unconfirmed tickets, spend
   bun run desk path                                    # Breakout -> USDC -> Propr
   ```

   The running loop sees the changed book at its next poll and wakes the decider (to manage the new position).
   Sync the balance from the dashboard now and then: fees and funding drift the ledger's estimate.

## Propr accounts come from its API

Propr accounts are not written into `radar/desk-accounts.json`. With `PROPR_API_KEY` set, the desk reads every active
challenge and funded account the key can see (`GET /challenge-attempts`, then `GET /accounts/{id}` for the balance), at
start and every hour (`src/desk/propr-accounts.ts`). Those two reads are the only calls it makes for this, so listing
accounts can never place, change or cancel an order. Each account gets:

- **size and stage** from the API (an active challenge is an evaluation, a passed one is funded);
- **plan** (target and floor) from the challenge's name; if the API doesn't name one, `PROPR_PLAN`, else the strictest
  floor Propr sells (Turbo, 3%), so the desk never sizes against a floor lower than the real one. The journal says which;
- **policy** from the `propr` block of `radar/desk-accounts.json` (0.5% a trade, 2 open, R:R 2 by default);
- **balance** read now; it replaces the ledger's figures while the account is flat.

An account the API stops listing is disabled. In dry mode (`DESK_DRY=1`) its setups go to the setups log like any other
account's and nothing is sent. Outside dry mode the Propr broker stays a **dry run** until `PROPR_LIVE=true` and
`TRADING_ENABLED=true`, and the account's trade mode decides the rest: in **Ask me first** (the default) each ladder
waits in the desk's **Orders to approve**; only **Automatic**, switched on for that account on the desk, sends. The kill
switch (`PROPR_KILL`, the desk's pause) refuses entries. Stop moves and partial reduces have no Propr API path here: they
go to the phone like a Breakout ticket. Each account reads and trades its own Propr id; `PROPR_ACCOUNT_ID` is no longer
needed by the desk.

Breakout has no API: its accounts stay in the file, with the owner's last dashboard read in `lastRead` (balance, equity,
`dayStartBalance` if it differs from the balance, `readAt`). A newer read there replaces the ledger's figures while the
account is flat; `bun run desk balance <id> <balance> [--day-start D]` does the same from the shell.

## Environment

| Variable | Default | |
|---|---|---|
| `DESK_DECIDER` | `routine` | `routine`: no model is called; a wake goes on the signal queue as one `desk_wake` item and the watch wakes the "tradespace events" routine with it (plan usage, not API credits); the routine's fresh `take` verdicts with a kill and a target are read every 2 minutes and sent through the guards and sizing as tickets (`src/desk/verdicts.ts`). `api`: the screener and decider below, on API credits. `rules`: the best fresh radar idea through the guards, no model. |
| `ANTHROPIC_API_KEY` | — | Read only with `DESK_DECIDER=api`. Without it there: rules-only. |
| `DESK_DECIDER_MODEL`, `DESK_SCREENER_MODEL` | `claude-opus-5-5`, `claude-haiku-5-5` | |
| `DESK_DAILY_BUDGET_USD` | 5 | LLM spend cap per UTC day. |
| `DESK_STATE_DIR` | `state/desk` | Ledger, `journal.md`, `THESIS.md`, `spend.json`. Keep it outside the checkout on a host. |
| `DESK_ACCOUNTS_PATH` | `radar/desk-accounts.json` | |
| `KV_REST_API_URL`, `KV_REST_API_TOKEN` | — | The desk's store: tickets and breaches go on the signal queue (the owner's one channel), watch signals come back as radar input, ledger states are mirrored. Without it alerts stay on the console. |
| `DESK_DRY` | — | `1`: the loop runs in full (routine wakes, each take handled once, the journal) and every setup goes to the setups log, but no ticket is recorded in the ledger, pushed or sent to a firm. `--once` writes nothing at all. |
| `PROPR_API_KEY` | — | Secret. Lets the desk list the Propr accounts and read their balances (GETs only). Without it no Propr account is on the desk. Never printed; scrubbed from every error. |
| `PROPR_PLAN` | — | `classic`, `pro` or `turbo`: the plan for a Propr account whose challenge name doesn't say. Unset: the strictest floor. |
| `PORT`, `PUBLIC_URL` | — | Health endpoint (`{"ok":true}` only) and a self-ping through the public URL every 25 s, for hosts that pause idle servers (Ample). |
| `DESK_POLL_SECONDS`, `DESK_SCAN_MINUTES`, `DESK_REVIEW_MINUTES`, `DESK_MAX_IDLE_MINUTES` | 60, 30, 60, 240 | |
| `DESK_MOVE_ATR`, `DESK_MOVE_PCT`, `DESK_NEAR_ATR`, `DESK_RESET_WARN_MINUTES` | 1.5, 2, 0.3, 45 | Wake thresholds. |
| `DESK_MAX_DECISIONS_PER_HOUR`, `DESK_MAX_TURNS`, `DESK_MIN_IDEA_SCORE` | 4, 12, 3 | |
| `DESK_MIN_STOP_ATR`, `DESK_MAX_STOP_PCT`, `DESK_MAX_ENTRY_AWAY_PCT`, `DESK_MAX_ENTRIES_PER_DAY`, `DESK_COOLDOWN_MINUTES`, `DESK_LIMIT_TTL_MINUTES`, `DESK_MARKET_TTL_MINUTES` | 1, 8, 4, 3, 240, 240, 15 | Entry guards (clamped). |
| `PROPR_*`, `TRADING_ENABLED` | — | Only for a Propr account: see above and README, "Propr executor". |

## Running it

```sh
bun install
bun run desk --once     # one manual tick, dry: what would it do now
bun run desk            # forever
```

`deploy/desk.Dockerfile` builds the same for a container host (state on a `/data` volume).

**Never run two loops at once** on the same state or the same accounts: each would send every ticket. To move hosts,
stop and disable the old one first, copy `DESK_STATE_DIR` (the account JSON files, `journal.md`, `THESIS.md`,
`spend.json`), then start the new one.

## Ample

The desk is the Ample app `tradespace` (https://pedqpq3xjnzx.ample.run), deployed from `ample.toml`: one web service
(`bun run desk`, health on `/`) with the `data` volume at `/data`, state in `/data/desk`. Releases are rebuilt from
source, so state lives only on the volume.

To ship a change: push it, then `ample_workspace_create` with `from_app` (or import the branch), and `ample_deploy`.
Env values set on an earlier deploy stay set (Ample warns the `secret = true` ones will be unset; on 7 Dec they were
not), so pass only what changes: `KV_REST_API_URL`, `KV_REST_API_TOKEN`, `ANTHROPIC_API_KEY` (empty means rules-only),
`PUBLIC_URL=https://pedqpq3xjnzx.ample.run` (Ample does not set it; without it the self-ping is off and the server
can pause), `DESK_DRY` (`1`: setups go to the setups log only, nothing recorded, pushed or sent). Check the process env afterwards. Ample starts the new release next to the old one and then switches,
so check afterwards that exactly one `bun run src/desk/cli.ts` process is running and that the log shows
`desk: ... | LLM (...)`.

A balance set mid-day leaves the day start at the old value until the firm's reset; Breakout's daily limit is 97% of
its day start, so match `dayStartBalance` in the account file if they differ. Owner commands (`desk balance`, `desk fill`, `desk status`, ...) run with `ample_server_exec` in the live release's
directory (the desk process's `/proc/<pid>/cwd`) with `DESK_STATE_DIR=/data/desk`.

To retire it, delete the app or service (`ample_service_delete`, not just a stop, or it comes back), and only then
start a loop anywhere else.

Fallback host: the same `ample.toml` runs unchanged on Outpost, the self-hosted stand-in ([kygura/outpost](https://github.com/kygura/outpost)). See `docs/hosting.md`.
