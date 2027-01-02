# The desk inside a mandate (PR #254, written 2027-01-02)

For a model picking this up. It says what changed and where each fact lives; the linked files win if they disagree.

## What it does

The routine's plans used to wait for the owner. Now, inside a mandate he writes, a plan arms once the checker keeps it.
Without a mandate nothing arms by itself, as before.

| Piece | Code | Read more |
|---|---|---|
| Mandates: coins, last day, loss budget, risk per trade, open trades, per account | `src/desk/mandate.ts`, `mandate-cli.ts` | `docs/setups-mcp.md`, "Mandates" |
| Self-arming, and resting limits that code asks back | `src/desk/inbox-run.ts` | same |
| Exit record: which 1d/1w trades are held, close and trail charts, fallback targets | `src/desk/exit-policy.ts`, `exits-cli.ts` | `docs/setups-mcp.md`, "The exit record" |
| Held trades: no take-profit, close past the thesis level, trailed stop | `src/desk/exit.ts`, `src/engine/orders.ts` (`exit: "hold"`) | same |
| Run log the routine reads first | `src/desk/runlog.ts`, `GET/POST /api/v1/runlog` | `prompts/routine/api.md` |
| API-key fallback when the Claude plan refuses a wake | `src/watch/fallback.ts`, `src/server/secret-cli.ts` | `docs/routine.md`, "API fallback" |
| Agents page: Mandates and Exits | `web/src/ui/components/DeskRules.tsx`, `/api/desk-rules` in `src/journal/app.ts` | |
| Routine prompt | `prompts/routine.md`, `prompts/routine/` | |
| Deploys | Ample tools, by hand | `docs/server.md`, "Ample runbook" |

## Rules the owner set

- No exit value lives in code or a prompt. He writes the record; with none, targets take profit as usual.
- The agent picks targets; his per-timeframe multiple of the risk is the fallback.
- Nothing sells on a calendar. He takes living money out himself.
- No agent key writes a mandate or the exit record.

## Two guards that are looser

- On an auto account, the checker's fresh keep counts as the read `auto` otherwise needs.
- Resting orders skip the 4% entry-distance cap.

## Not covered

- Conjectures ignore mandates and keep their own exits.
- A spent loss budget stops new trades and pulls resting entries; it closes no position.
- Held trades and the trailed stop are Propr accounts only; the stop doesn't step past a liquidation cluster.
- A monthly swing takes at least five months to form.
- A proposal already queued for a withdrawn setup can still be approved; the next pass asks it back.
- Tickets on hand-listed accounts can't be cancelled by code.
- The fallback covers radar wakes only, and needs the `claude` CLI and a root server.
- Not run against real accounts or a real `claude` binary when written.
