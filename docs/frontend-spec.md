# Desk frontend: build spec

A prompt for Claude Code, run in a local checkout of `kygura/tradespace` with `kygura/hypertrade` checked out next to it
(`../hypertrade`). Paste this file, or point Claude Code at it, and let it build the whole thing.

## Goal

Rebuild the Trading Desk frontend from scratch as a proper trading app with real charts, ported from hypertrade's UI and
in hypertrade's look. The old frontend (plain HTML and two JS files) is gone from this repo; the backend is now an API
only (`src/journal/app.ts`, `/api/*`). Nothing in the backend's behaviour changes for this work, except the one
endpoint allowed below.

**Look:** one system, dark and light, following the device, with a choice in the menu. Tokens, sizes and shared parts are in
[design.md](design.md). It replaced hypertrade's themes (Hyperdash, Trade.xyz) and the Desk theme this file first asked for.

## Stack (same as hypertrade)

Vite, React 19, TypeScript strict, Tailwind 4 (`@tailwindcss/vite`), react-router 7, `lightweight-charts` for price
charts, `recharts` for equity, drawdown and distributions, `geist` for fonts. Bun for scripts. No other UI library.

## Where it lives

- `web/` holds the app: `web/index.html`, `web/src/**`. One Vite config at the repo root (`vite.config.ts`, `root: "web"`,
  `build.outDir: "../vercel-static"`, `emptyOutDir: true`). Keep `vercel-static/robots.txt` by putting it in
  `web/public/`.
- Scripts in the root `package.json`: `dev:web` (Vite, proxying `/api` to `http://127.0.0.1:8787`), `build:web`
  (typecheck plus `vite build`), and keep `journal` (the API locally: `bun run journal`).
- `tsconfig.json`: add `web` with the DOM lib in a separate `tsconfig.web.json` so the server's Bun types stay as they are.
- `vercel.json`: add `"buildCommand": "bun run build:web"` and `"installCommand": "bun install"`. Keep the function, the
  `/api/(.*)` rewrite and `outputDirectory: "vercel-static"`. Add an SPA fallback after it:
  `{ "source": "/((?!api/).*)", "destination": "/index.html" }`.
- Delete `vercel-static/index.html` (the placeholder); the build writes the real one.

## API (already built; read `src/journal/app.ts` for every field)

All JSON, same origin, session cookie (`credentials: "same-origin"`). Any 401 means signed out: show the sign-in screen.

- `GET /api/session` → `{ authed, passwordRequired }`. Public.
- `POST /api/login` `{ password }` → 204 and an HttpOnly cookie for 30 days; 401 on a wrong password. Public.
- Approving an order, switching an account to Automatic, changing exchange keys, letting an agent key trade (create, resume, limits, account) and letting a setup do more on an automatic account (`/api/inbox`: submit, change, arm, release, read) can answer 428 `{ code: "fingerprint", options }`: sign `options` with the phone and send the same request again with `fingerprint` (`web/src/lib/fingerprint.ts`).
- `POST /api/logout` → 204, clears the cookie and ends every copy of it.
- `GET /api/state` → the whole desk: `accounts`, `limits`, `pending` (limit changes waiting their 24 h), `rules`,
  `rows` (trades, newest first, with computed R:R, R, P&L), `stats` (per account: firm, balance, progress to target,
  day and week P&L, open risk, room to daily limit and floor), `payouts`, `propr` (enabled, last read, error, live
  account), `regime` (`headline`, `label`, `asOf`) or `regimeError`, `vision` (screenshot reading on), `storage`,
  `desk` (`accounts`: each desk account's balance, equity and day-start balance from the desk ledger, with `source`
  `ledger`, `seed` or `size` and `from` in words; `error` when the account list wasn't read). `desk` is the one home for
  balances; the balance in `stats` is the journal's own legacy estimate.
  Reading it may trigger a Propr read (at most once a minute) and a regime read (hourly).
- `GET /api/today` → `{ runs, source, settings }`: the scan's last runs (ideas with the executor's ladder) and the
  auto-trader settings.
- `PUT /api/desk-settings` → saves auto-trader settings.
- `POST /api/gate` `{ line | fields }` → `{ draft, missing, gate }`: GO/BLOCK with reasons and size. Never logs.
- `POST /api/trades` `{ line | fields, kind }` → logs (gated; blocked ones are kept as attempts).
- `DELETE /api/trades/:id`, `POST /api/trades/:id/fill | close | cancel | edit`.
- `PUT /api/limits`, `PUT /api/accounts/:breakout|propr`, `POST /api/payouts`, `DELETE /api/payouts/:id`.
- `POST /api/propr/sync` → reads Propr now.
- `POST /api/screenshot` (multipart `image`, up to 4 MB) → `{ fields }` read from a Breakout screenshot.
- `GET /api/branches` → saved branches (`id`, `name`, `config`, `created_at`, `updated_at`). `POST /api/branches`
  `{ name, config }` → 201 with the branch. `GET /api/branches/:id` → the branch plus `result` (its last run or null).
  `PUT /api/branches/:id` `{ name?, config? }` (a changed config clears the last run), `DELETE /api/branches/:id`.
  `POST /api/branches/:id/run` → `{ computed_at, result, notes }`: `result` is `{ equity, benchmarks: { btc, usdc },
  stats: { finalValue, cagrPct, maxDrawdownPct, vsBtcPct, vsUsdcPct }, montecarlo?: { median, p10, p90 }, warnings }`
  (points are `{ ts, value }`), `notes` says where Binance filled history below Hyperliquid's. 400 names the bad
  field, 422 names a coin with no candles. `config` is hypertrade's `BranchConfig` (`src/branches/config.ts`),
  including `endDate` and `schedule` (dated moves: at the day's close the book is re-opened at the move's allocations;
  with `until`/`at` the move fills on the window's lowest or highest `ref` close, hindsight timing). A scheduled
  branch's `result` also carries `moves: [{ step, date, valueUsd }]`, the day each move filled and the value after it.

Every write returns `{ state }` (or more); replace the client state with it instead of re-fetching.

The feature set the old page had is the floor: see `README.md` "Trading Desk web app" and the old files in git
(`git show 9c81e87:src/journal/web/app.js`, `desk.js`, `index.html`). Everything there must still be reachable.

## Market data: self-contained, free sources only

The app gets every piece of market data it shows itself, from free public sources with no keys, accounts or paid
plans. It must not depend on hypertrade, its Supabase, the perp-radar scan or any other project of ours to render: with
only the API above and the internet, every screen works. Hypertrade is a source of components to copy at build time,
never a runtime dependency.

**Hyperliquid's public info API** (`POST https://api.hyperliquid.xyz/info`, JSON, no auth) is the main source. Write a
small typed client in `web/src/lib/hl.ts`, modelled on `src/sources/hyperliquid.ts` and hypertrade's `hl-client.ts`,
using these read-only request types:

- `metaAndAssetCtxs`: universe with mark, oracle, funding, open interest, 24 h notional volume and previous day price.
  One call fills the whole markets table.
- `allMids`: live mids for the header ticker and P&L on open trades, refreshed every 15 s while the tab is visible.
- `candleSnapshot` (`{ coin, interval, startTime, endTime }`, intervals 15m, 1h, 4h, 1d): OHLCV for every price chart.
- `fundingHistory` (`{ coin, startTime }`): funding chart per coin.
- `l2Book` (`{ coin }`): optional book depth beside the chart.
- Live updates are optional: Hyperliquid's WebSocket (`wss://api.hyperliquid.xyz/ws`, `allMids` and `candle`
  subscriptions) may replace polling on the chart in view; close the socket when the tab is hidden.

Call Hyperliquid straight from the browser. First check that it answers a cross-origin request from the dev server.
Only if it doesn't, add one read-only pass-through, `POST /api/hl`, which forwards a body whose `type` is in the list
above, caches answers in memory for 15 s (candles 30 s), sits behind the same session, and has a test in `test/`. That
pass-through is the only backend change allowed. Either way, cache responses in memory on the client and never ask
more than the charts on screen need, so the free limits are never near.

**Other free sources the app may use:** the regime headline already in `/api/state` (its cycle part is computed in
`src/cycle/` from free public data). Nothing else unless it is free with no key.

**What stays outside, and is optional:** the journal, limits and accounts (our own API, required), Propr balances (his
account; when Propr isn't set up or errors, Accounts shows the journal's own numbers and says Propr isn't connected),
the scan's ideas from `/api/today` (shown when present; when empty, Today still works from Hyperliquid data and says no
scan ideas are in yet), and screenshot reading (`vision`, uses a paid key; hide the drop zone when it is off). None of
these may block a screen from loading.

## Screens

Since the redesign the app opens on **Trade**, which took the chart, the markets, the plan form and the open trades from
Today and the Journal. [design.md](design.md) has the layout; the list below is what each screen first had to do.

Hypertrade's app shell (`AppShell`, `SectionTabs`, `Panel`, `MetricStat`, `StatCell`, `Badge`, `Segmented`,
`DataTable`, `HowToRead`, `state` for loading/empty/error). Desktop first, works at 375 px.

1. **Sign-in.** One password field and a button, in a centered panel. No user name. A wrong password says so inline.
   Hidden `username` input with `autocomplete="username"` so password managers save it.
2. **Today**. Regime headline as a strip at the top, with one plain volatility line for the selected coin. A **markets** table for his universe (BTC, ETH, HYPE,
   SOL, LIT, ZEC, XPL, plus a box to add any Hyperliquid coin, kept in `localStorage`): price, 24 h change, funding
   (hourly and annualised), open interest in dollars, 24 h volume, all from `metaAndAssetCtxs`. Selecting a coin opens its
   price chart with a funding strip under it. Under that, the scan's ideas, when there are any, as a table (coin, side, setup, entry
   ladder, stop, target, R:R, size, Auto badge); selecting one opens its **price chart** (ported `MarketChart`,
   lightweight-charts candles plus volume) with the ladder rungs, stop and target drawn as price lines. "Gate it" sends
   it to the Journal's gate. Auto-trader settings in a collapsible panel.
3. **Journal.** The gate as the first panel: one line input (Spanish numbers like `91.200` are 91200), the fields, the
   screenshot drop when `vision` is on, the GO/BLOCK verdict with reasons, size, units and leverage for both accounts,
   and the log buttons (including "I already entered it", two taps). Open and planned trades as cards, each with its
   price chart and entry, stop and target lines. Closed trades in a `DataTable`. The gate log (blocked and
   entered-against-gate).
4. **Performance** (new). Per account and combined: **equity curve** from closed trades (ported `EquityChart`, without
   benchmarks or the fan), **drawdown** (ported `DrawdownChart`), **R-multiple distribution** (recharts bar chart),
   win rate, average R, expectancy, profit factor, best and worst trade, longest losing streak, P&L by coin and by
   weekday. All computed client-side from `state.rows` in pure functions with tests.
5. **Accounts.** Each account's stage and progress to target as `MetricStat`s with a progress bar, day and week P&L
   against their stops as meters (ported `LeanBar`), open risk, room to the daily limit and the floor, the $10K to
   $100K plan, payouts, account settings, limits (with the 24 h pending loosen shown), Propr sync status and its error.

6. **Branches** (ported from hypertrade's `/branches` and `/branches/:id`: `pages/Branches.tsx`, `BranchDetail.tsx`,
   `components/branches/*`, `components/charts/EquityChart.tsx` and `FanChart.tsx`). A list with each branch's
   allocations, rebalance and start; NEW BRANCH. The detail: the editor (allocation table with coin, weight, side and
   leverage; rebalance; start date and capital; DCA legs; scenario with horizon, paths and per-coin return and
   volatility; end date; the scheduled moves with their fill dates, removable), RUN, and the result: equity against HODL BTC and USDC with the Monte Carlo fan when present, drawdown,
   the stats row, `warnings` in hypertrade's `LabWarnings` style (a branch with a short or levered leg gets no fan and
   says why), `notes`, and the line "Historical simulation on daily candles. Perp legs ignore funding, fees and
   slippage. Not financial advice." Formatting helpers from `components/branches/format.ts` go in `web/src/lib/` with
   their tests.

7. **Simulate** (`/simulate`, built: `pages/Simulate.tsx`). A chat thread over `POST /api/branches/chat`: example
   prompts when empty, his messages, and per answer one card per `simulate_paths` run: title, assumptions, the paths
   side by side (return and max drawdown on a phone; final, volatility, Sharpe, longest drawdown and vs BTC wider),
   then the picked path in full: start holdings and scheduled moves with fill dates, CAGR / vol / Sharpe / Sortino /
   Calmar / longest drawdown, the curve against holding BTC and USDC with the moves marked, drawdown, month returns,
   warnings and SAVE AS BRANCH. A 503 says the chat is off (no `ANTHROPIC_API_KEY` and no Claude routine).
   **Cash out** (`/research/simulate/cashout`, `pages/CashOut.tsx`) runs one perp trade at several sizes and leverages over
   `POST /api/branches/liquidity`: a table with the gain on paper and cashed out per run, then the picked run in full
   (both curves, what took the difference, entry and exit through the day's volume, warnings).

Header: tradespace name, Propr sync state with a Sync button, a menu with the look, agent keys and sign out.

## Rules

- Port, don't redesign: copy hypertrade components and tokens, then trim. Keep hypertrade's file comments that say
  where a component came from.
- No order is ever placed from the frontend: the desk reads Propr and logs to the journal only.
- Numbers in Geist Mono with tabular figures; P&L green/red from the tokens; never colour alone (sign and text too).
- Every chart gets hypertrade's `HowToRead` guide under it.
- Pure helpers (stats, equity, drawdown, R buckets, number parsing) in `web/src/lib/`, tested with `bun test`.
- Market data only from Hyperliquid's public API (see Market data); no keys in the frontend, no paid source, no
  runtime call to hypertrade or any other project of ours.
- Poll `/api/state` once a minute while the tab is visible, never while hidden (the old page's behaviour, and it keeps
  Vercel and Upstash on the free tier).

## Done when

- `bun test`, `bun run build:web` and `bunx tsc -p .` pass; the old 133 backend tests still pass.
- `bun run journal` plus `bun run dev:web` gives a working desk locally with data in `data/`.
- A Vercel preview deploy serves the app at `/`, the API at `/api/*`, and signs in with `APP_PASSWORD`.
- With Propr unset, the scan feed empty and vision off, every screen still loads and shows Hyperliquid data.
- Every feature of the old page is reachable, Performance shows the charts above, and a branch can be created, run
  and re-opened with its last result.
- The switcher offers Desk, and Desk looks right in both system light and dark mode.
- Open a PR against `main` with screenshots of each screen at desktop and 375 px, in Hyperdash and in Desk light and dark.
