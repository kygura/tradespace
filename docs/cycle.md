# Bitcoin's cycle on the Regime page

This cycle beside each past one, each with its own figures. Context for the reader: no score, size, limit, order, prompt
or agent route reads it.

- **Code:** `src/cycle/history.ts` (pure), kept as `history` on the day's cycle read (`refreshCycle`), served by
  `GET /api/cycle` (signed in), drawn by `web/src/ui/pages/Cycle.tsx`.
- **Source:** CoinMetrics' daily closes, the same call the cycle overlay already makes. It is worked out again at most once
  a UTC day, when that read runs. No dates, prices or cycle names are typed anywhere.

## What counts

| Word | Rule |
|---|---|
| Cycle high | an all-time high by daily close that no later close passed for `STOOD_DAYS`. The latest all-time high is the current cycle, whatever its age |
| Low | the lowest close between that high and the first close above it; for the current cycle, the lowest so far |
| Near the low | closes within `NEAR_LOW` above the low, and the days from the low to the last of them |
| Volatility | 30-day realized volatility at a yearly rate, `VOL_SIDE_DAYS` before the low, on it, and `VOL_SIDE_DAYS` after |
| Phase | `computeHtf`'s phase (`src/cycle/htf.ts`) and the day it began |

A past low is known only in hindsight, so "near the low" can be counted for a past cycle and only "so far" for this one.
The sample is a handful of cycles: the page says how many and gives no odds.

A close depends on the source. Two closes that are nearly equal can swap places: the lowest close of one cycle can fall
on another day at another source.

## The regime board

The owner's hl-cycles views, under the cycle section. Daily and slower only: the 1h and 4h charts stay on Trade.

- **Code:** `src/cycle/board.ts` (`buildBoard` is pure), `compass.ts` (the lenses), `vector.ts` (the regime), `extra.ts`
  (the extra sources). Drawn by `web/src/ui/pages/CycleBoard.tsx`.
- **When:** a complete cycle read (`refreshCycle`) hands its inputs to `boardKeeper`, which fetches the rest on its own
  time and saves `cycle:board`, one document of about 36 KB, written over once a day. The desk's regime read never waits for it.
- **One regime:** the state is `computeRegime` on the same inputs as the desk's overlay, so the two can't differ.
- **Sources:** none of the extra ones is bitcoin-data, whose keyless quota is 15 calls a day. A source that fails is
  asked once more; after that its figures are missing for the day, and the page names it.

| Part | What it reads |
|---|---|
| Regime, stress signs, gauges | the cycle read's inputs; On-chain and Money flows are two Compass lenses |
| Price by regime | the states, the phases, the flips and the 200-day average. Halvings are counted from CoinMetrics' daily blocks, to within a day |
| Key levels | short-term cost and true market mean (bitcoin-data), long-term cost (Bitview, as in `src/chain`), realized price (CoinMetrics), and an ETF cost estimated from inflows |
| Compass | the mean of each input's percentile over four years. A lens with under half its inputs, and the score with under half its lenses, is blank |
| Rotation | the share of the 12 coins with the most open interest on Hyperliquid (Bitcoin aside) that beat Bitcoin over 30 days |

Left out of the port, and why:

- **% of BTC to hold per state:** a view on size, which stays out of code.
- **Derivatives lens:** three of its five inputs (open interest, skew, premium) have no kept history here, and the model
  blanks a lens with under half its inputs. **Alts with high funding** in Rotation: it needs a week of funding for every coin.
- **Next halving date:** an estimate typed in hl-cycles.
- **1h and 4h chart, derivatives panel, Assets tab, combined bias:** Trade already has the first three, and the last one mixes the short and long views.
- **The written brief:** its sentences are on the parts they are about (the rule under the state, the closes in a row on each level).
