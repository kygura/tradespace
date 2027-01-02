# The setups inbox and the Tradespace connector

Submit a trade plan from any client (Claude, Claude Duet, Claude Code, curl) straight into the desk. No PR, no
hardcoded position: the plan lands in Upstash (`desk:inbox`), the desk loop on Ample watches it, the "tradespace
events" routine researches it, and the desk decides at the trigger and routes by each account's mode. The
inbox, the modes and the setups log are copied once a day to the private history (`src/history/docs.ts`), never to git:
the repo is public.

## Add the connector

- URL: `https://tradespace-projects-8bb1.vercel.app/api/mcp` (Streamable HTTP).
- Auth: `Authorization: Bearer tsk_...`. Make the key with `bun run agent key create <name> journal:read,journal:write`.
  That key submits, annotates and tracks; it cannot send an order or switch a mode.
- `trade:execute` goes on its own key (`bun run agent key create <name> trade:read,trade:execute <account>`): it can set an
  account to `dry` or `approve`. `auto` is switched on only from the desk page signed in (`APP_PASSWORD`).
- With that key, `account: "paper"` (or `accounts: ["paper"]`) on any `propr_*` tool trades the paper account at live
  prices and sends nothing: `docs/algos.md`.
- **One key, one account.** A key with `trade:execute` is made for one account, on the Agent keys page or with the command
  above. A call that names no account uses it. A call that names another account, or an algo, setup or guard review of
  another, is refused (403) before anything runs; so is an entry that would have gone to every account. `paper` stays open
  to every trading key on the `propr_*` tools, and a key made for `paper` reaches nothing else. The account's mode decides the rest: on auto its orders go
  out without asking.
  - A key with `journal:write` can submit setups, which the desk trades on accounts in auto. An account is optional there:
    with one, its setups go to that account only, and it can't touch a setup for another account or for all of them, nor
    submit a conjecture (those run on every account). It still reads the whole journal and inbox.
  - A key made before keys had an account keeps working on every account until you tie it on the page
    (or `bun run agent key account <id> <account>`). The agent keeps the same key. A tie can't be changed: another account
    takes a new key. An algo the key left running elsewhere goes on, and that key can no longer steer it.
- **A last day and a loss limit.** The owner can give a key either. After the day (UTC), or once its trades have lost that
  amount, the key's entries, arming, releasing and plan changes are
  refused (403); closing, cancelling, exits and reads still work. A setup it armed is skipped then, as after a revoke, unless the
  owner armed or released it himself (`docs/algos.md`, "Getting out, resends and keys").
- `AGENT_KEY` (the routine) reaches REST only, never MCP: it reads the inbox, submits setups (logged, not armed,
  unless `SETUP_ROUTINE_ARMS=1`), annotates, writes reads and holds. It cannot arm, cancel, fill or change modes. A mandate (below) is how the owner lets its plans arm without being asked.

## Mandates

A mandate is the owner's standing permission for one account: coins, last day, loss budget, risk per trade, open
trades. It is written on the Agents page (signed in, with the fingerprint that Automatic takes) or from the server's
shell. The exit record below is on the same page. No agent key or tool can write either.

```
bun run mandate list
bun run mandate set <account> coins=BTC,ETH until=<YYYY-MM-DD> lossUsd=<usd> maxRiskPct=<pct> maxOpenTrades=<n>
bun run mandate end <account>
```

- Every field is required. The account's equity when it is written is the mark the loss budget is counted from.
- Inside a live one, a routine plan that names an open thesis arms once the checker keeps it, and is cancelled when the
  checker drops it. Answers older than the mandate don't count. The account's mode still decides what arming does:
  dry logs, approve queues, auto sends.
- On an auto account the checker's fresh keep stands for the fresh read `auto` otherwise needs.
- A limit with `rest: true` and `invalidation_level` goes out once armed and is exempt from the 4% entry-distance cap.
  Code asks it back when that level trades, its thesis closes, the mandate ends or is spent, or the desk is stopped.
- The kill switch, the desk's pause and a pause on agents stop all of it.

### The exit record

One dated record, written on the server and read by code and the routine (`src/desk/exit-policy.ts`). Nothing in it has
a default, and with no record trades take profit at their targets as usual.

```
bun run exits show
bun run exits set hold=1d,1w close=own trail=1M fallback=4h:<R>,1d:<R> until=<YYYY-MM-DD> [note="..."]
bun run exits end
```

- `hold`: timeframes whose self-armed trades rest no take-profit. Nothing is sold at a target.
- `close`: `1d`, `1w`, `own` or `none`. That chart's close past the setup's `invalidation_level` closes what is held. A
  wick doesn't. Unless `none`, a held plan without the level waits for the owner.
- `trail`: `1d`, `1w`, `1M` or `none`. The stop moves behind that chart's last swing and only tightens. Months are
  built from daily bars, and a monthly swing takes at least five months to form.
- `fallback`: the target, as a multiple of the risk, for a submitted limit setup that names none.
- `until`: the last day new trades take the record. Held trades keep following the latest one, so `set` changes them.

Off auto, each exit step is a `setup_exit` wake asking the owner. Held trades are Propr accounts only. A swing at a
liquidation cluster is not stepped past, as it is for a conjecture. Conjecture exits are unchanged.

Limits: conjectures are not restricted by mandates. A spent budget stops new trades and pulls resting entries but
closes nothing (positions keep their stops). A proposal already in the approval queue can still be approved, and is
asked back on the next pass. Hand-listed accounts' tickets can't be cancelled by code.

## What a setup goes through

1. `setup_submit`: coin, side, limit entries (several make a ladder) or a market entry, stop, 1 to 6 targets, target
   accounts (empty: every enabled one), optional trigger, expiry (default 72 h), risk cap, optional R:R bar (`min_rr`: the publisher's own condition; without it no R:R bar applies), rationale and
   invalidation. Armed by default.
2. The next desk poll sizes it per account (`preview`), nothing sent.
3. Near the trigger (`SETUP_NEAR_PCT`, default 1%) the desk wakes the routine once (`setup_near`). On the review
   cadence it wakes it with every live setup (`setup_review`); with nothing live there is no review wake.
4. The routine researches and writes `setup_read`: verdict go, hold or skip; bias; thesis; invalidation; evidence; sources. Annotations carry the long-form narrative.
   Every number its thesis, invalidation, evidence lines and consensus line print is checked against what the server
   holds for the setup (`src/numbers-check.ts`, ported from hypertrade): the setup's levels and caps, what code
   derives from them (distance to the stop and targets in %, R:R gross and after fees), the trapped-side map for the
   coin, and the read's own fields. Within rounding (one unit of the last printed decimal or 0.5 %; a percent also
   matches a fraction × 100). A line with a number nothing backs is kept, and `read.unbacked` records the line and the
   numbers (`[{ line: "evidence 3", numbers: ["14%", "2.1B"] }]`), so a figure taken from a web page shows as having no
   source on the server. It changes no decision: the read's evidence is never counted as proof. The setup-timing panel
   shows it.
5. At the trigger the desk asks the decider (`docs/decider.md`), re-reads the live price, and on a take marks the setup
   fired (once, compare-and-set) and routes it per account:
   - `dry` (default): sized and logged, nothing sent.
   - `approve`: Propr's approval queue, a phone ticket for Breakout.
   - `auto`: sent to Propr, but only with a fresh read; without one it falls back to `SETUP_AUTO_WITHOUT_READ`
     (default `approve`).
6. `trade_fill`, `trade_close` record what happened; `trade_log` records a trade taken elsewhere.

## Timing settings

Every duration is written as a timeframe: `15m`, `30m`, `1h`, `4h`, `1d`, `1w`, or in words (`30 minutes`, `4 hours`,
`1h30m`). A bare number still reads as minutes, and the old `*_MINUTES` names still work when the new one isn't set.

| Setting | Default | What it sets |
|---|---|---|
| `SETUP_REVIEW_EVERY` | the scan schedule | When the routine gets a review wake. Unset follows `SCAN_TIMES` (else the scan cron, 01:05 … 21:05 UTC: 2h apart overnight, 4h by day). Also takes a timeframe (`4h`), a cron line (`0 */4 * * *`), `HH:MM` slots or `off`. |
| `SETUP_READ_MAX_AGE` | longest review gap + 30m | How long a read stays fresh; `4h30m` on the scan schedule, `3h` with reviews off. |
| `SETUP_WINDOW` | `6h` | The window `SETUP_MAX_FIRES` counts over. |
| `SETUP_HOLD` | `15m` | How long a hold waits before the routine is asked again. |
| `SETUP_RULES_CONTEXT_MAX_AGE` | `4h` | How fresh an annotation must be when `SETUP_RULES_REQUIRE_CONTEXT=1`. |

A limit's default trigger sits 0.25% before its nearest entry, so the ladder goes in resting. Rungs the price already
went through are dropped; if all are, the entry goes in at market after the live re-check.

## Guards, in code, on every route

- The execution engine's checks and sizing on every account (stop distance against the ATR of the setup's own `timeframe`, or the 1h ATR when it names none, and the
  preview says so; the stop in normal days, for context (docs/volatility.md); limit through the mid,
  daily loss and the drawdown floor per account policy); no count or time limits, only total-risk limits.
- `SETUP_MAX_FIRES` setups (default 2) per `SETUP_WINDOW` (default `6h`).
- `SETUP_MAX_RISK_PCT` and the setup's own `max_risk_pct`: a cap on the risk per account; the engine sizes under it.
- Size comes from the account policy. The read and the decider carry no size and no confidence.
- A trade the model starts is a conjecture (docs/conjecture.md). It sits in this inbox, tagged `conjecture`, and never
  replaces a setup of the owner's.
- Live re-check before routing: no price holds, past the stop skips, more than `SETUP_NEAR_PCT` away from the trigger
  holds, no reward left to the first target skips (a low R:R only shrinks size; no R:R cutoff).
- `TRADING_ENABLED` not `true` sends nothing in any mode; with it on, the firm's key and
  key (`PROPR_API_KEY`; every Propr account it lists) still applies. Those are the owner's to set.

## REST

Same tools over `/api/v1`: `GET/POST /api/v1/inbox`, `GET/PATCH /api/v1/inbox/:id`,
`GET /api/v1/inbox/checks`, `GET /api/v1/inbox/checker`, `POST /api/v1/inbox/:id/{annotate,read,check,hold,release,arm,cancel,fill,close}`, `POST /api/v1/trades/log`,
`PUT /api/v1/desk-modes`. The desk page uses `/api/inbox...` and `/api/desk-modes` with its session; what lets a setup do more on an auto account takes a fingerprint there (docs/server.md).

## Propr's rules on bots

Propr's rulebook (https://www.propr.xyz/rules, read Dec 7 2026) lists automated trading as permitted ("Automated
trading is permitted") and copy trading between your own Propr accounts as permitted. It prohibits opposing positions
across your Propr accounts or on outside venues, latency arbitrage against its feed, wash trading, and strategies that
cannot be replicated live. The inbox sends the same side to every account it routes, so it never hedges across them.
