# Session and event windows

The owner's rule of thumb: the opens and closes of the world's major markets, scheduled macro releases and outlier
moves are when crypto moves out of turn. This page is what code computes for each, what it measured on Hyperliquid
history before anything weighs it, and where the windows show up.

## The vocabulary

One shape, `VolWindow` (`src/intel/windows.ts`), for three kinds of window:

| Kind | Source | Window |
| --- | --- | --- |
| session | `src/intel/sessions.ts`: Tokyo, Hong Kong, Shanghai, Frankfurt (Xetra), London, NYSE, CME's weekly open (Sun 17:00 CT) and close (Fri 16:00 CT) | 15m before to 60m after each open and close (`WINDOW`, configurable) |
| event | `src/intel/events.ts`: FOMC, CPI and NFP from `src/macro-dates.ts`; ECB, BoJ, PCE, earnings and one-offs from `radar/events.json` | high impact: heightened T-60m..T+120m, manual-entry blackout T-30m..T+15m; medium T-30m..T+60m; low T-15m..T+30m |
| outlier | the watch's own signals (`src/watch/triggers.ts`): `move_2sigma` (sigma move), `liq_burst` (liquidation flush), `oi_drop` (OI shock) | from the signal to 60m after it |

`windowsNow(now, {events, signals})` answers `state` (event, outlier, session or quiet, in that order), the open
windows, the next edges and releases, the blackout if any, and lines such as `US open (NYSE) in 25m` or
`Asia close (Tokyo) 10m ago`. `bun run sessions` prints it.

Session times are local wall-clock times in each venue's IANA zone, converted through `Intl`, so daylight saving is
per region: NYSE opens 13:30Z in US summer and 14:30Z in winter, London 07:00Z or 08:00Z, and the weeks when the US
and Europe change on different Sundays come out right (tests in `test/sessions.test.ts`). Weekends have no cash
edges; NYSE, LSE and Xetra holidays for 2026-2027 and NYSE early closes are listed, Asia only its longest closures.
CHECK EVERY YEAR, as `src/macro-dates.ts`: each list names the last day it covers (`listed.through`, `MACRO_LISTED`), a
test goes red 60 days before, and the calendar's note (`bun run sessions`, the briefing) says how far the releases go.

### Outlier coverage

What the watch already fires, read as volatility windows:

- **Sigma moves**: `move_2sigma`, the robust z of the last closed 15m or 1h return (medium at 3, high at 5), net of
  BTC for alts (residual z 2.4 / 4). Covered and replayable.
- **Liquidation flushes**: `liq_burst`, one-sided OKX liquidations of $1M+ in an hour, 80% or more on one side.
  Covered live; not replayable (no liquidation history).
- **OI shocks**: `oi_drop`, Hyperliquid OI in coins down 4% (medium) or 10% (high) over 1h or 4h. Only drops: a fast
  OI build-up is not a trigger. Not replayable (HL has no OI history). A surge trigger is left for when it can be
  measured; nothing was added here.

## Measured

`bun run sessions measure` (`src/intel/sessions-measure.ts`), run on 2026-12-03: BTC, ETH and SOL, the 5000 most
recent Hyperliquid 1h bars each (2026-05-16 to 2026-12-03, after the 168-bar warm-up). Each bar's range
((high - low) / open) and USD volume are divided by the coin's median of the previous 168 bars, so 1.00 is a typical
hour and a crash month weighs like a calm one. Outliers are bars whose 1h return is 3 or more robust sigmas from the
previous 720 returns (`move_2sigma`'s medium cut, without the BTC residual). Intervals are 95% over UTC-day clusters.
The watch-replay table runs `replayWatch` (`src/watch/replay.ts`) with the default thresholds over the last 150 days.

| Bars | n | Range | vs off-window | Volume | vs off-window | Outliers |
| --- | --: | --: | --: | --: | --: | --: |
| weekday, in a session window | 5463 | 1.52 [1.43, 1.61] | 1.21x | 2.12 [1.91, 2.32] | 1.36x | 8.6% |
| weekday, off every window | 4785 | 1.25 [1.17, 1.32] | 1.00x | 1.56 [1.39, 1.73] | 1.00x | 5.1% |
| weekend (Sat-Sun UTC, off every window) | 3891 | 0.86 [0.76, 0.96] | 0.69x | 0.94 [0.78, 1.09] | 0.60x | 3.9% |
| release bar (FOMC/CPI/NFP/events.json) | 48 | 3.37 [2.51, 4.23] | 2.70x | 6.39 [4.60, 8.18] | 4.10x | 29.2% |
| bar after a release | 48 | 2.96 [2.01, 3.92] | 2.37x | 5.02 [3.54, 6.49] | 3.21x | 37.5% |

By coin (range, then volume; in a window / off / weekend):

| Coin | In window | Off window | Weekend | In/off range | In/off volume |
| --- | --: | --: | --: | --: | --: |
| BTC | 1.58 / 2.10 | 1.26 / 1.51 | 0.77 / 0.78 | 1.25x | 1.39x |
| ETH | 1.55 / 2.23 | 1.28 / 1.62 | 0.86 / 0.94 | 1.21x | 1.38x |
| SOL | 1.42 / 2.02 | 1.21 / 1.55 | 0.95 / 1.10 | 1.18x | 1.30x |

Per edge: the bar holding the edge and the bar after it, against weekday bars off every window and against the same UTC hours on weekends.

| Edge | UTC bar | n | Range | Next bar | vs off-window | vs weekend same hour | Volume | vs off-window | Outliers |
| --- | --- | --: | --: | --: | --: | --: | --: | --: | --: |
| Asia open (Tokyo) | 00h | 408 | 1.28 [1.16, 1.41] | 1.57 | 1.03x | 1.57x | 1.67 | 1.07x | 3.9% |
| Asia close (Tokyo) | 06h | 408 | 1.14 [1.03, 1.25] | 1.15 | 0.91x | 1.41x | 1.29 | 0.83x | 2.9% |
| Asia open (Hong Kong) | 01h | 432 | 1.57 [1.43, 1.71] | 1.45 | 1.26x | 1.90x | 1.73 | 1.11x | 9.7% |
| Asia close (Hong Kong) | 08h | 432 | 1.35 [1.16, 1.53] | 1.18 | 1.08x | 1.56x | 1.55 | 0.99x | 8.1% |
| Asia open (Shanghai) | 01h | 417 | 1.57 [1.43, 1.71] | 1.44 | 1.26x | 1.90x | 1.74 | 1.11x | 9.4% |
| Asia close (Shanghai) | 07h | 417 | 1.14 [1.04, 1.24] | 1.35 | 0.91x | 1.49x | 1.25 | 0.80x | 2.9% |
| Europe open (Frankfurt) | 07h/08h | 432 | 1.14 [1.05, 1.24] | 1.36 | 0.92x | 1.40x | 1.24 | 0.79x | 4.2% |
| Europe close (Frankfurt) | 15h/16h | 429 | 2.06 [1.76, 2.35] | 1.58 | 1.65x | 2.15x | 3.44 | 2.20x | 17.0% |
| Europe open (London) | 07h/08h | 426 | 1.15 [1.05, 1.24] | 1.36 | 0.92x | 1.41x | 1.25 | 0.80x | 4.2% |
| Europe close (London) | 15h/16h | 423 | 2.07 [1.77, 2.37] | 1.59 | 1.66x | 2.17x | 3.47 | 2.22x | 17.3% |
| US open (NYSE) | 13h/14h | 381 | 2.22 [2.01, 2.43] | 2.49 | 1.78x | 2.15x | 3.58 | 2.30x | 14.4% |
| US close (NYSE) | 18h/20h/21h | 414 | 1.23 [1.01, 1.45] | 1.23 | 0.98x | 1.23x | 1.82 | 1.17x | 6.5% |
| US weekly open (CME) | 22h/23h | 87 | 1.98 [1.65, 2.32] | 1.59 | 1.59x | 1.69x | 2.51 | 1.61x | 23.0% |
| US weekly close (CME) | 21h/22h | 84 | 1.07 [0.63, 1.51] | 1.00 | 0.85x | 0.85x | 1.32 | 0.85x | 4.8% |

Scheduled releases: the bar holding the release and the one after, against weekday bars at the same UTC hours with no release.

| Release | n | Range | Next bar | vs control | Volume | vs control | Outliers | Control outliers |
| --- | --: | --: | --: | --: | --: | --: | --: | --: |
| CPI | 18 | 4.08 [2.32, 5.85] | 3.26 | 2.32x | 7.71 | 3.01x | 61.1% | 9.1% |
| FOMC | 12 | 3.67 | 3.40 | 2.68x | 7.76 | 4.08x | 0.0% | 5.5% |
| NFP | 18 | 2.46 [0.74, 4.18] | 2.38 | 1.40x | 4.16 | 1.62x | 16.7% | 9.1% |

Daylight-saving test: the UTC hour that holds the edge under US/UK summer time and not in winter. Weekday/weekend range at that hour in summer over the same ratio in winter (1.00 = the edge adds nothing).

| Edge | UTC hour | Summer wd/we (n) | Winter wd/we (n) | Effect |
| --- | --: | --: | --: | --: |
| US open (NYSE) | 13h | 2.61 (330/144) | 1.23 (66/27) | 2.12x |
| US close (NYSE) | 20h | 1.63 (360/147) | 0.89 (69/27) | 1.83x |
| Europe open (London) | 07h | 1.56 (360/144) | 1.23 (72/27) | 1.27x |

Watch replay, move_2sigma (150 days, 803 signals) signals at or above medium per 100 hours:

| Time | Hours | Signals | Per 100h |
| --- | --: | --: | --: |
| weekday, in a session window | 957 | 264 | 27.58 |
| weekday, off every window | 1605 | 349 | 21.75 |
| weekend, off every window | 979 | 145 | 14.82 |
| weekend, in a window (CME weekly open) | 30 | 19 | 64.41 |
| release T-30m..T+2h | 30 | 26 | 86.67 |

### What it says

- **Session windows are busier than the rest of the weekday, and weekends are quiet.** Weekday hours in a window had
  1.21x the range and 1.36x the volume of weekday hours outside every window, and 8.6% of them were 3-sigma bars
  against 5.1%. Weekend hours ran at 0.69x range and 0.60x volume. Same on each coin (1.18x-1.25x range).
- **The edges are not equal.** Clearly above the off-window weekday: the **US cash open** (1.78x range, 2.30x volume,
  14% outlier bars; 2.12x in the daylight-saving test, so it is the open and not the hour), the **London/Frankfurt
  close** (1.65x, 2.2x volume, 17% outliers; it is also the US morning and the 16:00 London fix, so the close alone
  is not isolated), **CME's Sunday weekly open** (1.59x, 23% outliers) and the **Hong Kong/Shanghai open** (1.26x,
  ~10% outliers). Near or under 1: the Tokyo open and close, the Shanghai and Hong Kong closes, the **European open**
  (0.92x against the weekday, though 1.4x a weekend hour and 1.27x in the daylight-saving test), the **US close**
  (0.98x; the daylight-saving test says 1.83x on 27 winter weekend bars, so it is unsettled) and CME's Friday close
  (0.85x).
- **Scheduled releases dwarf every session edge.** The bar holding a CPI print ran 2.3x the range and 3.0x the volume
  of the same UTC hour on other weekdays, with 61% of those bars 3-sigma moves (9% in the control); FOMC 2.7x range
  and 4.1x volume (its move spreads over the hour and the next, so few single bars pass 3 sigma); NFP 1.4x, with a
  wide interval. The bar after a release is still 2.4x. Small samples: 6 CPI, 4 FOMC and 6 NFP releases.
- **The watch fires more in the windows.** `move_2sigma` at medium or above: 27.6 signals per 100 hours in weekday
  session windows, 21.8 off-window, 14.8 at weekends off-window, 64 in the CME Sunday-open window and 87 from 30
  minutes before to 2 hours after a release.

Limits: 6.5 months of one venue's bars, one regime change (the November flush) inside the US winter part of the
daylight-saving test, and the release rows on 4-6 releases each. Rerun `bun run sessions measure` before changing
anything below.

## What uses it, and what changed

No threshold or score changed: the triggers, the scan's scoring and the sizing maths are as they were. What is new:

- **The watch's wake** (`src/watch/windows.ts`, rule 0b in `src/watch/wake.ts`): a `window` desk item is queued at the
  start of a session window for the edges the measurement put clearly above the rest (`nyse-open`, `london-close`,
  `cme-open`), and for each high-impact release at T-60m (high, wakes in quiet hours too) and at T+15m when its
  blackout ends. A fresh window item wakes the routine once 10 minutes have passed since the last wake, without
  waiting out the 60-minute gap; session items are not queued in quiet hours. `radar/config.json`
  `{"wake": {"windows": {"sessions": [...], "events": ["high"], "graceMin": 10}}}` changes the set without a deploy.
  That is about two session wakes per weekday, one on Sunday evening, and two per high release.
- **The routine** (`prompts/routine.md`, "Read" and "Check"): reads `GET /api/v1/windows` (`windows_read`) once per
  run, opens its summary with where the clock is, and treats a blackout as information, positioning before and after a
  priced-in release.
- **The research layer**: the desk note's context carries `windows` (`src/research/context.ts`), and the intel
  collectors add a `vol-windows` snapshot to the regime-thesis evidence (`src/intel/collect.ts`).
- **The desk** (`src/desk/windows.ts`): `entryGate(now, events, {coin, signals})` and `deskWindowsBlock()` for the
  desk agent's prompt. `checkIntent` takes the gate (the engine has its own `event_blackout` check) as an optional last argument: an account whose policy
  sets `eventBlackout` refuses a new open ticket inside a high-impact release's blackout (T-30m..T+15m); otherwise the
  gate only adds warnings (the window, and what its hour measured). Since 10 Dec 2026 every account has `eventBlackout: false`
  in `radar/desk-accounts.json` (and `PROPR_POLICY`): a binary release priced in at obvious levels is positioned before
  and after, with resting entries at the priced levels, a stop beyond the expected spike and size that keeps a gap
  through the stop inside the daily limit. Set it true on an account to bring the refusal back.
