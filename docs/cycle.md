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
