# Intel: the living regime thesis

One document about where the crypto market sits, BTC-led, rewritten in place each time new intelligence arrives,
with a dated changelog of how each piece of intel moved the call. It grows out of the Weekly Tape (his Notion page,
fed by Glassnode's weekly emails) and keeps its layout, but it reads every open source it can reach. Glassnode is the
reference: read first, weighted highest, and compared against the rest of the field. It is not the verdict.

Like the rest of the research desk it informs a written plan and never places one. Read only in the web app
(Regime screen, `GET /api/intel`); written on its schedule (`bun run intel update`).

## Pipeline

```
collect ──► fresh? ──► one Claude call (web search, up to 12) ──► build (checks, weights, consensus) ──► save
```

1. **Collect** (`src/intel/collect.ts`). Keyless, every piece optional; a failure is a note the model sees.
   - **Glassnode**: the newest "Week On-chain" report and other posts from the last 8 days, full text, from
     `research.glassnode.com/rss/`, else the Ghost sitemap, else the slug guessed from the ISO week (Glassnode's
     number trails the ISO week it is published in by one). The emails are teasers; the site carries the full
     report, so no mailbox access is needed.
   - **Feeds**: `INTEL_FEEDS`, more RSS/Atom feeds, comma-separated (recent items, summary only).
   - **The Weekly Tape**: when `NOTION_TOKEN` and `INTEL_NOTION_PAGE_ID` are set and the page is shared with that
     integration. His own synthesis, so it counts lightly (it repeats the sources it summarizes).
   - **Market snapshot**: the metrics Glassnode's reports quote, from free sources, reusing the desk's own clients
     where it already has them, so the model can check a report's numbers against live ones:

     | Metric | Source | Client |
     |---|---|---|
     | STH and LTH realized price, STH-SOPR, NUPL, spot ETF net flow | bitcoin-data.com (`BGEOMETRICS_TOKEN` optional; keyless is ~15 calls a day, shared with the cycle refresh) | `fetchBitcoinData` (cycle model) |
     | Realized price, MVRV, realized cap change | CoinMetrics community API | new call, same API as the cycle model |
     | Exchange in/outflows | CoinMetrics community, when the tier serves `FlowInExNtv`/`FlowOutExNtv`; otherwise web search | new |
     | Funding by venue, OI change 24 h / 7 d, liquidations | Hyperliquid, Binance, Bybit, OKX | the scan's `src/sources/` clients |
     | Liquidation clusters (heatmaps) | web search only (CoinGlass needs a paid key) | none |
     | DVOL, option OI, put/call, 30-day skew and ATM vol | Deribit public API | existing, skew added |
     | Bid and ask depth within 1/2/5% of the mid | Coinbase level-2 book, Hyperliquid `l2Book` | new |
     | 2y and 10y yields, broad dollar | FRED keyless CSV | new |
     | The week's US calendar (high and medium impact) | the free weekly JSON behind ForexFactory | new |
     | Fear & Greed, stablecoin supply, dominance, Coinbase premium | alternative.me, DefiLlama, CoinGecko, Coinbase | existing |
     | Structure and cycle overlay | the desk's regime read | existing |
2. **Fresh?** Reports and notes count as new once (`intel:seen`); data snapshots are read every run. `--if-new`
   skips the call when no report or note is new (the Tuesday and Wednesday evening runs that catch Glassnode).
3. **Rewrite** (`src/intel/core/prompt.ts`). The model gets the previous version, the last dozen changelog rows, the
   new reports in full and the snapshot, then searches the open web across on-chain research, ETF and fund flows,
   derivatives, macro (yields, dollar, FedWatch, equities), desks and analysts, and news. It returns the next version
   as JSON: phase, stance, conviction, TL;DR, macro, alts, key levels, the lines that change the call, scenarios,
   **one read per source** (lean −2..+2, confidence 0..1, the claim with its numbers), where sources agree and part,
   catalysts, narratives, what changed and why, and the changelog entry.
4. **Build** (`src/intel/core/build.ts`). Every field checked and clamped; duplicate reads of one source merged;
   scenario odds normalised; URLs kept only when the run saw them (a search result or a collected report).
   Weights come from the catalog (`src/intel/core/sources.ts`), never from the model.
5. **Consensus** (`src/intel/core/consensus.ts`), computed by code: the field score is the mean lean weighted by
   weight × confidence; agreement is aligned, split, contested (real weight on both sides) or thin (under 3 sources);
   the reference (Glassnode) is compared with the field without it (agrees / differs).

## Weights

| Kind | Default | Catalog examples |
|---|---|---|
| On-chain research | 0.8 | Glassnode 1.0 (reference), CryptoQuant 0.8, Checkonchain 0.75, bitcoin-data 0.7, CoinMetrics 0.7 |
| Flows | 0.75 | Farside 0.85, CoinShares 0.7, DefiLlama 0.7, order book depth 0.45 |
| Derivatives | 0.7 | Deribit 0.65, perp positioning 0.65, Hyperliquid 0.6, CoinGlass 0.6, desk regime 0.6 |
| Macro | 0.7 | CME FedWatch 0.75, Treasury 0.7, FRED 0.7, US calendar 0.4 |
| Analysts | 0.55 | K33 0.6, 10x / Galaxy / Wintermute 0.55 |
| Sentiment | 0.45 | Coinbase premium 0.5, Fear & Greed 0.35, CoinGecko 0.3 |
| News | 0.25 | CoinDesk, The Block 0.3 |
| His notes | 0.3 | The Weekly Tape |

A source found by search that is not in the catalog gets its kind's weight (matched by host where possible).

## Storage

On the journal's Kv (Upstash on the desk, a JSON file locally):

| Key | What |
|---|---|
| `intel:thesis` | the current version |
| `intel:versions` | the last 12 full versions, newest first |
| `intel:history` | one changelog row per version, the last 200: the long arc of the regime |
| `intel:evidence` | the last 200 pieces of evidence read (text cut to 4,000 characters) |
| `intel:seen` | evidence ids already read (400) |
| `intel:lock` | while a rewrite runs; stale after 8 minutes |

## Seed

`bun run intel seed` writes v1 from `src/intel/seed/weekly-tape-2026-11-18.json`: the Weekly Tape of Nov 18 condensed
into the thesis shape, with the Tape's changelog since Aug 19 as history rows. Refused over an existing thesis
unless `--force`.

## Schedule

The server has it rewritten in full daily after its 21:05 UTC scan (`src/ask/schedule.ts`): over the API, or by the Claude
routine with no key or no credits (docs/routine.md "Questions from the desk"). The next morning's desk note reads it as `regime_thesis`. `bun run intel update` does the same over
the API. The GitHub workflow is gone: it wrote to a store the server no longer reads.

With the API, rough cost at Opus 5.5 prices: a rewrite is about $0.50–1.00 (most of it search results read as input), so the daily
run is roughly $15–30 a month.

## Portability

`src/intel/core/` has no imports outside itself, so Hypertrade carries the same files; each repo keeps its own
collectors, storage and screen.
