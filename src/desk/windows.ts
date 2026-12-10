// The desk's side of the volatility windows (src/intel/windows.ts): the gate a new manual-entry ticket passes at
// sizing time, and the block the desk agent's prompt opens with, so it knows which window it is in and what comes next.
// Orders on the Breakout accounts are typed by hand: a ticket sent minutes before a high-impact print can fill on it,
// at a price nobody planned. Pure.
import type { CalEvent } from "../intel/events.ts";
import { windowsBlock, windowsNow, type OutlierInput, type WindowsNow } from "../intel/windows.ts";

/** Range of the bar holding each edge against a weekday off-window hour, BTC/ETH/SOL on Hyperliquid 1h bars,
 * 2026-05-16..2026-12-03 (docs/sessions.md). Only the edges clearly above 1; shown in warnings, never used to size. */
export const MEASURED_EDGE_RANGE: Record<string, number> = { "nyse-open": 1.78, "london-close": 1.66, "frankfurt-close": 1.65, "cme-open": 1.59, "hongkong-open": 1.26, "shanghai-open": 1.26 };
/** Release bars against the same UTC hours without a release (same source). */
export const MEASURED_RELEASE_RANGE: Record<string, number> = { cpi: 2.32, fomc: 2.68, nfp: 1.4 };

export type EntryGate = {
  /** Why a new manual-entry ticket should wait (a high-impact release's blackout), or null. */
  blackout: string | null;
  /** The other windows a ticket opens into: the agent and the owner read them, sizing does not change. */
  warnings: string[];
  windows: WindowsNow;
};

/** The gate for a new ticket on `coin` at `now`. Outlier windows count only on the ticket's own coin. */
export function entryGate(now: number, events: CalEvent[], opts: { coin?: string; signals?: OutlierInput[] } = {}): EntryGate {
  const windows = windowsNow(now, { events, signals: opts.signals });
  const warnings: string[] = [];
  for (const w of windows.active) {
    if (w.kind === "event" && !w.blackout) {
      const m = MEASURED_RELEASE_RANGE[w.key.split("-")[0]!];
      warnings.push(`event window: ${w.text}${m ? ` (release bars measured ${m}x a normal hour's range)` : ""}`);
    } else if (w.kind === "session") {
      const m = MEASURED_EDGE_RANGE[w.key.split("|")[0]!];
      if (m) warnings.push(`session window: ${w.text} (that hour measured ${m}x a weekday off-window hour's range)`);
    } else if (w.kind === "outlier" && (!opts.coin || w.coin === opts.coin)) warnings.push(`outlier window: ${w.text}`);
  }
  return { blackout: windows.blackout ? `event blackout: ${windows.blackout.text}` : null, warnings, windows };
}

/** The prompt block: the windows, then the rules the agent follows with them. */
export function deskWindowsBlock(w: WindowsNow): string {
  return [
    windowsBlock(w),
    "",
    "Rules with the windows:",
    "- A scheduled release is never a reason on its own to skip a setup. When a binary release is priced in at obvious levels, position before and after it: ahead of it, a resting limit entry at a level the market has priced (a liquidation cluster or structure) so a spike into it fills; after it, an entry on the reaction (a reclaim or a held retest of the level the print broke or defended).",
    "- A ticket open across a high-impact release: stop beyond the expected spike range, sized so a gap through the stop on the print stays inside the daily limit. Only an account whose policy sets eventBlackout refuses new tickets inside the blackout; say so when it does.",
    "- In an event or session window, a ticket's entry and stop must allow for the wider hourly range: no stop inside the last hour's noise.",
    "- Before a high-impact release, say what the print could do to each open position and whether its stop holds.",
  ].join("\n");
}
