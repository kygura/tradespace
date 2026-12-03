# Pending

Open work carried between sessions. Newest first. Remove an item when it is done.

## One backend: the monolith is built, the cut-over is the owner's (3 Dec 2026)

His words: "one dedicated monolith backend app that all these apps hook to. This is all the same thing, just wired for
different risk profiles and situations."

Built (`docs/server.md`): `bun run server` (`src/server/main.ts`) runs the journal app, the agent API and MCP, the desk's
owner commands (`/api/desk/*`, behind `JOURNAL_PASSWORD`) and `GET /healthz` in one Bun process, with the watch, the scan
slots, the session-end sweep, the goals job and the desk loop as supervised loops (crash isolated and restarted, per-loop
heartbeat), each switched on by `SERVER_LOOPS`. State is in Upstash (files mirrored and restored at boot), so the
process can move hosts. Leases (`server:lease:<loop>`) make the Fly watch, the Actions fallback, `src/scheduler.ts` and
Vercel's cron routes stand down while the server runs that loop. Accounts are risk profiles in
`radar/desk-accounts.json` (`breakout-eval`, `propr-eval`, `funded`). Checked locally: all loops ticked, a scan at
boot, balance and status over HTTP.

Left, in order (each in `docs/server.md`, "Cut-over"):

1. Merge to `main`; redeploy the Fly watch so it is lease-aware (step 0). Not before: the old hosts must know the lease.
2. Owner: set the secrets on the Ample service (`JOURNAL_PASSWORD`, `KV_REST_API_URL`, `KV_REST_API_TOKEN`, then
   `ANTHROPIC_API_KEY`, `CLAUDE_ROUTINE_TOKEN`, `RADAR_GITHUB_TOKEN`, …). No tool can copy them: Vercel keeps them
   sensitive, Fly secrets are write-only.
3. Start `bun run server` on Ample (`srv_00956470`, `/srv/tradespace`) with `SERVER_LOOPS=none`, then move the loops one
   at a time: desk (delete the stopgap `bun run desk` service first, if it was started; then set the real balances via
   `/api/desk/balance`), watch (then scale Fly to 0, set `WATCH_HEALTH_URL`, destroy the app a week later), scan (then
   drop `schedules.scan` from `vercel.json` and `test/schedule.test.ts`), session-end and goals.
4. After the competition (~7 Dec 2026): decide on the propr-desk profile, then delete the Ample `propr-agent` service.
   propr-desk itself stays untouched until then.
5. Optional: serve the frontend from the server (`bun run build:web`) and pause the Vercel project.

Ample pricing (read 3 Dec 2026): per app, Free 2, Pro $20 / 10, Scale $99 / 50; Fly bills per machine-second (the watch
is about $2.34 / month with its volume). The monolith is one app; with `propr-agent`, two.

## Desk follow-ups

- A ticket that expires before its fill is reported cannot be revived with `desk fill`; the position has to be entered
  by hand. Fix in `src/desk/ledger.ts` (fill from history).
- Propr: one account per process (`PROPR_ACCOUNT_ID`), and only balance and equity are synced, not positions. With
  accounts as profiles, a second Propr account needs the account id per account in `radar/desk-accounts.json`.
- `eventBlackout` (on in the `breakout-eval` profile) is not enforced yet: `entryGate` (src/desk/windows.ts) is never
  called, so `sizeOpen` gets no gate. Wire it in `src/desk/tools.ts` with the calendar (`loadEvents`, src/intel/events.ts)
  read hourly into the desk's context.
- The server's `/api/desk/*` has no page yet: buttons on the web frontend (status, fill, skip) would beat a Shortcut.
- Minimum stop is 1.0 × 1h ATR (`DESK_MIN_STOP_ATR`). Consider 1.5 for hand-placed tickets, at the cost of fewer
  tickets.
- Risk limits are the eval-safe defaults in `radar/desk-accounts.json` (0.5% / 0.75% per trade, 2 open, 3 entries a
  day, R:R ≥ 2). Adjust there, not in code. propr-desk's competition settings are not used and propr-desk stays as is.
- `radar/profiles.json` still lists `breakout-10k-turbo` and `propr-25k-turbo`; the routine sizes its own order
  suggestions from it. Update it to the two Breakout 25K/10K Pro accounts (and the current Propr state, if any).
- Market-session and news volatility windows for the intel layer: queued as a separate task (see the session's
  suggestion "Add market-session volatility windows to intel layer").
