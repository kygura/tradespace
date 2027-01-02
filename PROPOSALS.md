# Proposals

Ideas that are scoped but not built. Each one says what it costs, what it needs, and what would make it worth
building. Nothing here is queued work until the owner says so.

## 1. Stop map: where other traders' stops rest (Dec 2026)

**Status:** built as option B (hypertrade's crawler as the `stops` server loop, PR #104; measured liquidation map in
PR #108). How it runs now is in `docs/stops.md`. The rest of this entry is the original proposal, kept for its options
and costs.

### What it is

The estimated liquidation map (`src/watch/clusters.ts`) guesses where forced flow rests from OI build and a leverage
mix. A stop map shows where traders actually placed stop orders. Liquidations tell you about leverage, while stops
tell you what traders intend to do, and they tend to sit just past the obvious levels.

Exact stops can only be seen on Hyperliquid, where trigger orders are on-chain and public. Binance, Bybit and OKX publish
nobody's stops. Hyperliquid holds roughly 9% of global perp OI (late 2026), so any stop map is a sample of the
market, not the whole of it. It also misses mental stops.

### Why it was frozen, and what changed

`docs/CONSOLIDATION.md` keeps the crawled liquidation and stop maps frozen until there is "an always-on crawler and a
positions store, no fit for KV". Part of that is now in place:

- The Ample server (`bun run server`, desk and watch loops) is always on and has a `/data` volume.
- The on-chain listener (`docs/onchain.md`) runs on the same box with one Hyperliquid trades websocket, so it already
  sees the address on both sides of every fill.

That leaves two gaps: a stops store, and Hyperliquid API budget.

### What hypertrade did

The code is still in hypertrade's git history, about 500 lines in `src/server/platform/crawler.ts`, `stopmap.ts`,
`stopmapLoop.ts` and migration `030_stopmap.sql`:

1. The trades websocket collects addresses.
2. The crawler polls positions (`clearinghouseState`, weight 2). It ranks wallets by notional, closeness to
   liquidation and staleness, and uses at most 500 weight a minute.
3. Every 15 minutes it polls the open orders (`frontendOpenOrders`, weight 20) of the 100 largest wallets in the top
   30 coins. It keeps reduce-only stops and sums them into 25 bp buckets (the same grid as `clusters.ts`).
4. Each snapshot is one Postgres row per coin, with a coverage figure (tracked notional over 2 × OI) shown next
   to the map.

It went dark with the database in late November, so there is no coverage number on record.

### Limits that shape the design

- Hyperliquid REST allows 1,200 weight a minute per IP. Positions cost 2 and open orders cost 20.
- On the Ample IP, the listener takes 600 and the watch takes some, which leaves roughly 300 to 400 a minute. That's
  15 to 20 open-order polls a minute, so about 250 to 300 wallets per 15-minute cycle.
- Websockets allow only 10 user subscriptions per IP, so we can't stream everyone's orders ourselves. The data has
  to come from polling or from someone else's feed.
- A second IP, from a cheap EU VPS, doubles the budget.

### Options

| Option | What you get | Monthly cost | Build | Main risk |
|---|---|---|---|---|
| A. MarketLens feed | Live TP/SL per coin over websocket (`wss://api.marketlens.app/data/hyperliquid/l4/tpsl/<coin>`): trigger price, address, position size. Snapshot, then deltas. | $0 for BTC and HYPE (no key). ETH on request, price not listed. | 1 to 2 days | The free tier can end. The page implies all users' stops are covered but doesn't say so. |
| A2. Paid vendors | 0xArchive: `/trigger-levels` snapshot and TP/SL history. Dwellir: L4 book with addresses. | 0xArchive Build $49. Dwellir $199 plus usage. | 1 to 2 days | Neither confirms resting stops of all users. Verify before paying. |
| B. Own crawler on Ample | Port of hypertrade's crawler and stop loop, fed by the listener's addresses. | $0 if the Ample plan has room. A few euros more for a VPS as a second IP. | 4 to 6 days | Partial coverage, only the largest few hundred wallets per coin. Shares the rate budget with the listener. |
| C. Own Hyperliquid node | Every user's trigger orders, exact (`l4Snapshots` with trigger orders). 16 vCPU, 128 GB RAM, about 100 GB of logs a day. | Hetzner AX102 at €259 plus €129 setup | 1 to 2 weeks, then upkeep | Too much cost and upkeep for one trader. |

### Storage

No Postgres. SQLite on the `/data` volume holds positions and snapshots. For BTC and ETH at one snapshot every 15
minutes that comes to about 1 MB a day, or 30 MB a month. KV gets one small key per coin with the nearest long and
short stop clusters, about 6,000 writes a month, well inside the 500K free budget.

### How it plugs in

- **Runs** as a third loop in `bun run server` (`SERVER_LOOPS=desk,watch,stops`), or next to the on-chain listener on
  the same box. It reuses the listener's address stream instead of opening a second websocket.
- **Read by:**
  - the watch snapshot (nearest stop cluster per coin)
  - `level_sweep` facts ("stops cleared: $X, coverage Y%", as hypertrade's sweep did)
  - `GET /api/v1/stops?coin=`
  - the Today page, next to the estimated liquidation map
- **Rule:** record-only, like the listener's `record` mode. It is never a wake trigger by itself until it has a graded
  record.

### Steps

1. Add a consumer for the MarketLens BTC TP/SL stream inside the server. Bucket at 25 bp, save a snapshot to SQLite
   every 15 minutes, and write the latest clusters to KV. (1 to 2 days)
2. Add "stops cleared" to `level_sweep` facts and record for 2 to 4 weeks.
3. Grade it: do sweeps through a stop cluster reverse more often than sweeps through empty levels?
4. If yes, get ETH coverage: ask MarketLens, or port hypertrade's crawler (option B). If no, stop. The estimate stays.

### Open questions

- Does the Ample plan allow another loop and a growing volume? `ample_plan` answers it before building.
- Check MarketLens coverage against a few known wallets before trusting its numbers.

### Sources

- [Hyperliquid rate limits](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/rate-limits-and-user-limits)
- [MarketLens Hyperliquid data](https://marketlens.app/data/hyperliquid/)
- [0xArchive TP/SL data](https://0xarchive.io/resources/product-updates/l4-tpsl-data) and
  [pricing](https://hyperdash.com/learn/hyperdash-vs-0xarchive)
- [Dwellir prices](https://www.dwellir.com/blog/0xarchive-alternatives)
- [Hyperliquid node requirements](https://github.com/hyperliquid-dex/node)
- [Hetzner AX102](https://hetzner.com/dedicated-rootserver/ax102)
- [Hyperliquid at 9% of perp OI](https://cryptobriefing.com/hyperliquid-record-9-percent-perp-open-interest/)

## 2. Deploy the server to Ample from GitHub Actions (23 Dec 2026)

**Retired (2 Jan 2027):** the owner dropped this. The workflow and its script are deleted; deploys use the Ample tools
(docs/server.md, Ample runbook). The text below is history.

**Update (24 Dec 2026):** option B is in the workflow: a deploy waits for the owner's approval, and stops when the
`production` environment has no required reviewer. The secrets below go in that environment (docs/server.md, Ample runbook).

**Update (26 Dec 2026):** option C as well: the `push` trigger is gone, so a merge starts no deploy. The owner starts each
one, and the approval click stays.

**Status:** the workflow is merged (`.github/workflows/ample-deploy.yml`, `deploy/ample-deploy.sh`, PR #169) but off in
practice: four of its five secrets are not set. Its first run passed the typecheck and tests, then stopped before
reaching Ample. The live server is still on #167. The entry fix (#168) goes live with the first deploy that works.

### Why

Nothing goes live on a merge. The web page is published from `main` once a day through Vercel's API, or when asked.
The server is separate: Ample runs an uploaded copy of the code, so each server change waits for a hand deploy. That
deploy must also pass every secret again, because Ample unsets any it isn't given.

### How it works

Someone starts it: Actions > ample deploy > Run workflow, on `main`. It runs the typecheck and tests, waits for the owner's
approval, deploys the `tradespace` app and waits for `/healthz`. A merge starts nothing. It deploys nothing when a secret is missing or the Ample account has no `tradespace` app. Ample rolls back a release
that fails to start.

### What it needs from the owner

Under Settings > Environments > `production`: the owner as required reviewer, `main` as the only deployment branch, and these
secrets:

| Secret | Where it comes from |
|---|---|
| `AMPLE_CLIENT_ID`, `AMPLE_CLIENT_SECRET` | `ample auth login`, then `ample auth agent create --name github-deploy --scope servers:read,servers:write`. The secret is shown once. |
| `APP_PASSWORD` | A new password. It signs the owner out, and what was encrypted with the old one may need entering again. |
| `AGENT_KEY` | A new random value, the same one in the Vercel project. |
| `CLAUDE_ROUTINE_TOKEN` | Already set, age unknown. Replace it with a new token from the "tradespace routine": an old one deploys fine, but the desk can no longer wake the routine. |

Then Actions > ample deploy > Run workflow, on `main`. Check that `/healthz` is ok, trading is still off and a desk wake
reaches the routine.

### Options

| Option | What you get | Catch |
|---|---|---|
| A. Deploy on every server merge (as first merged) | Nothing to remember. | A merge is a production deploy, after tests but with no second look. |
| B. Same, with an approval click (a GitHub environment with a required reviewer) | A pause before anything goes live. | One more step per merge. |
| C. Run it by hand only (drop the `push` trigger) | Several merges in one deploy. | Easy to forget. |

**Chosen:** C with B's approval click. `ample.toml` holds `TRADING_ENABLED` and `PROPR_GUARD`, so a merged change to either
goes live with the next deploy.

### Until the secrets are set

A run started by hand stops before it reaches Ample and changes nothing on the server.

### Not proven yet

The Ample login and deploy from a GitHub runner. Everything before them has run there.

## 3. Delegated trading: what an agent may do on its own (1 Jan 2027)

### The owner's words (1 Jan 2027)

> Hyperdash Agents is a good starting point (though we don't want just a gptwrapper that trades for you, we are aiming for
> autonomously delegated trading)

> Most of these agentic wallets and agentic trading infra want to lock you in their own ecosystem or wallet provider, and so
> I think building your own is a much better alternative than delegating your trust to someone like Coinbase, for example.

### What is built (1 Jan 2027)

An agent key is the mandate: one account, coins, risk on a trade, entries a day, a last day and the most it may lose. The
desk's own code holds it to them before anything is sent. A revoked, ended or spent key's waiting setups, algos and plan
steps open nothing. Each key's results are on the Agents page (`docs/algos.md`).

### Suggestions, not decided: each waits for the owner's yes

1. **Moving up and down by results.** Paper, then ask first, then automatic. Code moves a key down when it breaks a limit;
   only the owner moves it up. The owner sets the numbers: no product or paper read on 1 Jan 2027 gives tested ones.
2. **Ideas written by the routine ask first.** `AGENT_KEY` can hand in a conjecture and answer its own checker while it also
   reads web pages, so a planted page could reach an account on automatic, inside the coin, level and size checks. Capping
   those at ask first closes that, and ends fully automatic conjectures (`docs/conjecture.md`).
3. **The guard live.** With `PROPR_GUARD = "dry"` it closes nothing, and the locks on entries a day, losses a day and the
   rest after a loss stay off. The journal's day and week stops still block new entries.
4. **Shared positions.** When two keys, or a key and the owner, trade one position, its result is no one's and doesn't count
   towards a loss budget. One key to an account avoids it.
5. **The secrets file.** `secrets.enc` is keyed by a fast hash of the password, so a stolen copy can be guessed at quickly.
   A slow one (scrypt, as the sign-in cookie has) needs a change of format that older releases can't open.
6. **Wrong passwords from many addresses** lock a new device out for 15 minutes, the owner's too. A delay instead of a stop
   would avoid that.
