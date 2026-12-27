# Built-in market views: audit of 23 Dec 2026

The rule: code and prompts take a view as an input (side, timeframe, horizon, levels) and check it against live data. They
do not hold one. A size is "large" only against that coin's own history or range, and a long and a short pass the same
tests. Nothing was tuned on past results. Nothing here changes `TRADING_ENABLED` or `PROPR_GUARD`.

## Fixed

| Where | What it assumed | What it does now |
| --- | --- | --- |
| Regime (`src/regime.ts`) | A place in the range favours a side: longs ×1.25 at the low, shorts ×1.2 at the high. Only crashes counted as stress. | No side and no score. One size and leverage limit per structure, the same for longs and shorts. Stress works both ways. |
| Regime arithmetic | Sizes in percent, so a fall read bigger than the same rise. | Log terms and the coin's own swing size. A chart and its mirror give the mirrored label (tested). |
| Scan (`src/config.ts`, `src/signals.ts`) | Fixed cuts for every coin: OI −6% in 4h, funding 40% APR, spread 25%, $1M liquidated. Hot funding and cold funding had different cuts. | Sigmas of the coin's own history, and liquidations as a share of its OI. Without history there is no signal. |
| Flow events (`src/flow-events.ts`) | A 12% drop is a flush to buy; only a buying climax is worth following. | The coin's largest hour in 30 days, up or down, with a target from its own usual run. The 12% rule is gone. |
| Weekly review (`src/research`) | Trades "against the regime" were counted as a fault. | The statistic is gone. |
| Radar alerts (`src/watch/triggers.ts`) | 1% from a level, OI −4%, funding 40% APR, spread 25%, $1M, for BTC and a small coin alike. | ATRs for distance, sigmas for OI, funding as a share of the coin's daily range, liquidations as a share of OI. |
| Trapped-side map (`src/watch/forced.ts`) | Funding 50% APR is extreme for all. An account ratio over 1 means crowded longs, though most coins sit there always. | Funding in the coin's daily range. The account ratio against its own week on that venue. OI builds in sigmas. |
| Trap score (`src/watch/trap.ts`) | Longs are hot at 30% APR, shorts at −15%. A move starts at 1.5%. | One cut both ways, in the coin's own units. |
| Narrative crowding (`src/watch/narratives.ts`) | Longs crowded at 30% APR or a 2.5 ratio, shorts at −5% or 0.9. | The same distance either way. |
| Sweep machine (`src/watch/sweep.ts`) | A 4% OI drop is a reset, funding under 10% APR is flat. | A 2-sigma drop for the coin, funding near resting. |
| Tape (`src/tape/read.ts`) | Fixed move sizes per timeframe. High OI was labelled "fade context". | Moves against the coin's own. OI is high, low or normal for its month, with no reading of where it goes. |
| Zones (`radar/zones.json`) | A level drawn once stayed live forever. The file still held the 6 Dec range and a short at 48,250. | A zone lapses at its `validUntil`, or after 7 days. The 6 Dec zones no longer count. |
| Desk score (`src/desk/confidence.ts`) | An entry under 2 of 5 was refused, and the points favour trades with the bigger trend and a stored story. | Shown, and it refuses nothing (the owner's call, 23 Dec). It still sets the size: 0 to 2 use half the account's risk, 3 three quarters, 4 and 5 all of it. |
| Desk size steps (`src/desk/confidence.ts`) | Size up after wins, and for a far target with a catalyst. | Neither moves size. |
| Executor "conviction" (`src/exec/config.ts`, settings page) | More risk and leverage at 6 sigma and 5R. | Deleted. Nothing was reading it. |
| Desk prompt | "Against-regime ideas need a stronger reason." | The regime favours neither side; the trade names its timeframe, horizon and level. |
| Routine prompt | The long-term story "sets the lean"; against both stories skip, unless it is a crowded fade; a take had to be an overshoot; news could only kill a long. | A story counts only on its own horizon and never picks or vetoes a side. A take can go with or against a move. News can kill either side. |
| Conjectures (`src/desk/conjecture.ts`) | Every trade goes against the crowd; no crowd, no trade. A resting order was cancelled when the crowd joined it. | The idea says with, against or none, and why. Code reads the crowd and refuses a stance that does not match. The order is cancelled when the crowd is no longer where the idea said. |
| Crowd gate (`src/gates.ts`), for signal takes and setups | With the crowd passes; against it waits until the crowd breaks. | The same line, checked the same way. A take without it is a watch. |
| On-chain summary (`src/intel/core/metrics.ts`) | Short-term holders selling at a loss is "capitulation". | It says they sell at a loss. |
| Setup prompt | "A crowded side that is breaking is the trade." | No credit for going against the crowd, and no penalty. |

## Smaller size, on purpose

Taking the side out of the regime also took out its size cuts, so each limit is now the tighter of the two sides it
replaced. It applies to every scan idea and to the trades checked in the journal, the owner's included. The largest change:
a trade at a range edge could use 10x and now stops at 3x. The desk's size steps can only be lower than before.

## What to expect

- More desk entries get through: those scoring 0 or 1 used to be refused and now go in at half the account's risk.
- Funding is compared with 7 days, all the watch keeps. Funding that stays hot for more than a week starts to read as normal in the
  scan. The trapped-side map also reads its absolute level, so it still sees it.
- A coin without about two days of OI history gives no OI signal. The account-ratio part of the map stays out for the
  first two days after a deploy, while its history fills.
- Sweep step b and the OI alerts need that OI history too, so they stay quiet on a new coin.
- `radar/config.json` keys that were renamed are dropped and named in the log. The repo has no such file today.
- The sigma, ATR and share cuts are still chosen numbers. They say how unusual a reading must be, not which way price goes.

## Left as it is

| Where | Why |
| --- | --- |
| Account and firm limits, stop and order safety, data age and sources | Safety, not a market view. |
| A setup with no crowd line, the owner's included: against a crowd it waits until the crowd breaks | The rule of 8 Dec, kept so the owner's setups work as they do now. Add `crowd` to a setup and the line decides instead. |
| `trendSetups` in `src/config.ts`: which trend setups are proposed (since 27 Dec 2026: `setups` by chart in `radar/timeframes.json`) | An on/off list that works both ways. It was picked from a replay, which is a view on what works. The breakout setup was removed at the owner's word on 27 Dec 2026; the pullback stays off. |
| `docs/account-plan.md`: long-only once a cycle hold is open, no crypto short beside it | The owner's plan, in the owner's words. |
| On-chain labels (`src/chain/signals.ts`), such as 3% weekly loss is "capitulation" | Labels on a page. A conjecture reads the raw series against its own past year, not the label. |
| Macro tells (`src/macro.ts`) | They only count risk-off. They decide no trade, and the prompt now says that none on is no reason for a long. |
| Goals (`src/goals`), with their dated BTC levels | The owner's plan. Its checks send alerts and open no trade. |
| Narratives and theses | Dated inputs with sources. |
