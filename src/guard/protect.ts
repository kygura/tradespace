// Day protection: when every open stop hitting would take the day past his day stop, the guard moves the stops of trades
// well in profit, only as far as it takes. Losses add up across trades that each fit their own cap.
//
// The sum is the day's loss so far (equity against the day-start balance, open profit included, as the day stop itself
// measures it) plus what each position gives back from the price now to its stop. The new stop goes to the entry or
// behind the last swing of the trade's own chart, whichever is the smaller move that is enough. A stop is never loosened
// and never put where price would hit it at once. The math is pure; src/guard/propr-guard.ts acts on it.
//
// Settings (src/guard/propr-guard.ts guardConfig):
//   PROPR_GUARD_PROTECT      on (default) | off. Like the rest of the guard, "dry" only records
//   PROPR_GUARD_PROTECT_AT   act when the sum passes this share of the day stop, %, default 100 (lower keeps room for fees and slippage)
//   PROPR_GUARD_PROTECT_R    how far in profit a trade must be, in multiples of its first risk, default 1
//   PROPR_GUARD_PROTECT_GAP  the least distance from price to the new stop, in the same multiples, default 0.25
//   PROPR_GUARD_PROTECT_TF   the chart for a trade whose own is not known (opened by hand), default 4h
import { trailedStop } from "../desk/conjecture.ts";
import type { LivePosition } from "../journal/propr-sync.ts";
import type { Timeframe } from "../timeframe.ts";
import type { Bar } from "../types.ts";
import { tightRound } from "./upkeep.ts";

export type ProtectConfig = { at: number; minR: number; gapR: number; tf: Timeframe };

/** What the position gives back from the price now to `stop`. */
export const givesBack = (p: Pick<LivePosition, "side" | "qty" | "mark">, stop: number) => p.qty * Math.max(0, p.side === "long" ? p.mark - stop : stop - p.mark);

/** One open position as the sum sees it. `stop`: where its stop will stand after the guard's other actions this tick.
 * `risk0`: the distance from entry to its first stop, when known. `tf`, `bars`: its own chart, closed bars only. */
export type Held = { pos: LivePosition; stop: number; risk0: number | null; tf: Timeframe; bars: Bar[] };
export type Move = { pos: LivePosition; stop: number; basis: string; frees: number };

const gain = (p: LivePosition) => (p.side === "long" ? p.mark - p.entry : p.entry - p.mark);
/** The trade's unit of risk. Not known (first seen with its stop already past the entry): its gain so far. */
const unit = (h: Held) => (h.risk0 != null && h.risk0 > 0 ? h.risk0 : gain(h.pos));
const rOf = (h: Held) => (unit(h) > 0 ? gain(h.pos) / unit(h) : 0);

export const winning = (h: Held, cfg: ProtectConfig) => gain(h.pos) > 0 && rOf(h) >= cfg.minR;

/** The day's loss if every stop hit now, and how far that is over the line (0 when inside). */
export function dayAtStops(day: { dayStart: number; equity: number; limitUsd: number }, held: Array<Pick<Held, "pos" | "stop">>, cfg: ProtectConfig) {
  const lossUsd = day.dayStart - day.equity + held.reduce((t, h) => t + givesBack(h.pos, h.stop), 0);
  const lineUsd = (day.limitUsd * cfg.at) / 100;
  return { lossUsd, lineUsd, overUsd: Math.max(0, lossUsd - lineUsd) };
}

/** Where the stop could go, the smallest move first. */
function places(h: Held, cfg: ProtectConfig): Array<{ stop: number; basis: string }> {
  const { pos: p } = h;
  const long = p.side === "long";
  const opened = p.opened ? Date.parse(p.opened) : NaN;
  const swing = Number.isFinite(opened) ? trailedStop(p.side, h.stop, opened, h.bars, p.mark) : null;
  const all = [{ px: p.entry, basis: "entry" }, ...(swing == null ? [] : [{ px: swing, basis: `last ${h.tf} swing` }])];
  return all
    .map((x) => ({ stop: tightRound(x.px, p.side), basis: x.basis }))
    .filter((x) => (long ? x.stop > h.stop && x.stop < p.mark : x.stop < h.stop && x.stop > p.mark) && Math.abs(p.mark - x.stop) >= cfg.gapR * unit(h))
    .sort((a, b) => (long ? a.stop - b.stop : b.stop - a.stop));
}

/** The stops to move so the day fits, the trade furthest in profit first. `leftUsd`: what is still over after them. */
export function protectMoves(overUsd: number, held: Held[], cfg: ProtectConfig): { moves: Move[]; leftUsd: number } {
  const moves: Move[] = [];
  let left = overUsd;
  for (const h of held.filter((x) => winning(x, cfg)).sort((a, b) => rOf(b) - rOf(a))) {
    if (left <= 0) break;
    const all = places(h, cfg).map((x) => ({ ...x, frees: givesBack(h.pos, h.stop) - givesBack(h.pos, x.stop) }));
    const to = all.find((x) => x.frees >= left) ?? all[all.length - 1];
    if (!to) continue;
    moves.push({ pos: h.pos, ...to });
    left -= to.frees;
  }
  return { moves, leftUsd: Math.max(0, left) };
}
