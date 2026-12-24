// Day protection: when every open stop hitting would take the day past his day stop, the guard moves the stops of trades
// well in profit, only as far as it takes. Losses add up across trades that each fit their own cap.
//
// The sum is the day's loss so far (equity against the day-start balance, open profit included, as the day stop itself
// measures it) plus what each position gives back from the price now to its stop. The new stop goes to the entry or
// behind the last swing of the trade's own chart, whichever is the smaller move that is enough. A stop is never loosened
// and never put where price would hit it at once. The math is pure; src/guard/propr-guard.ts acts on it.
//
// Each place is checked against the market now (src/market-read.ts). One that sits at a liquidation or stop cluster goes
// past the cluster's far side; when that is no tighter than the stop there now, the trade is left and the next one is
// tightened. Trades that entered on a wick price has not come back to go first: their entry is the safest stop. Only when
// no clear stop makes the day fit is one put at a cluster: the account's limit wins, and the reason says so.
//
// Settings (src/guard/propr-guard.ts guardConfig):
//   PROPR_GUARD_PROTECT      on (default) | off. Like the rest of the guard, "dry" only records
//   PROPR_GUARD_PROTECT_AT   act when the sum passes this share of the day stop, %, default 100 (lower keeps room for fees and slippage)
//   PROPR_GUARD_PROTECT_R    how far in profit a trade must be, in multiples of its first risk, default 1
//   PROPR_GUARD_PROTECT_GAP  the least distance from price to the new stop, in the same multiples, default 0.25
//   PROPR_GUARD_PROTECT_TF   the chart for a trade whose own is not known (opened by hand), default 4h
import { trailedStop } from "../desk/conjecture.ts";
import { clearOf, edgeOf, onWick, zoneAt, type MarketRead } from "../market-read.ts";
import { atr } from "../stats.ts";
import type { LivePosition } from "../journal/propr-sync.ts";
import type { Timeframe } from "../timeframe.ts";
import type { Bar } from "../types.ts";
import { tightRound } from "./upkeep.ts";

export type ProtectConfig = { at: number; minR: number; gapR: number; tf: Timeframe };

/** What the position gives back from the price now to `stop`. */
export const givesBack = (p: Pick<LivePosition, "side" | "qty" | "mark">, stop: number) => p.qty * Math.max(0, p.side === "long" ? p.mark - stop : stop - p.mark);

/** One open position as the sum sees it. `stop`: where its stop will stand after the guard's other actions this tick.
 * `risk0`: the distance from entry to its first stop, when known. `tf`, `bars`: its own chart, closed bars only. */
export type Held = { pos: LivePosition; stop: number; risk0: number | null; tf: Timeframe; bars: Bar[]; /** The market around it; absent: not read. */ read?: MarketRead | null };
export type Move = { pos: LivePosition; stop: number; basis: string; frees: number };
type Place = { stop: number; basis: string; clear: boolean; frees: number };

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

const wicked = (h: Held) => (h.pos.opened ? onWick(h.pos.side, h.pos.entry, Date.parse(h.pos.opened), h.bars) === true : false);

/** Where the stop could go, the smallest move first. `clear`: away from every known cluster. */
function places(h: Held, cfg: ProtectConfig): Place[] {
  const { pos: p } = h;
  const long = p.side === "long";
  const opened = p.opened ? Date.parse(p.opened) : NaN;
  const swing = Number.isFinite(opened) ? trailedStop(p.side, h.stop, opened, h.bars, p.mark) : null;
  const all = [{ px: p.entry, basis: wicked(h) ? "entry, on a wick price has not come back to" : "entry" }, ...(swing == null ? [] : [{ px: swing, basis: `last ${h.tf} swing` }])];
  const a = atr(h.bars, Math.min(14, Math.max(2, h.bars.length - 1)));
  return all
    .flatMap((x) => {
      const stop = tightRound(x.px, p.side);
      const edge = edgeOf(stop, a);
      const z = zoneAt(h.read, p.side, stop, edge);
      if (!z) return [{ stop, basis: x.basis, clear: true }];
      const to = clearOf(h.read, p.side, stop, edge);
      // Rounded away from the price, so it stays past the cluster.
      return [
        { stop: tightRound(to.px, long ? "short" : "long"), basis: `past ${to.past.map((y) => y.name).join(" and ")}, where the ${x.basis} sits`, clear: true },
        { stop, basis: `${x.basis}, at ${z.name}: no clear stop fits the day's limit`, clear: false },
      ];
    })
    .filter((x) => (long ? x.stop > h.stop && x.stop < p.mark : x.stop < h.stop && x.stop > p.mark) && Math.abs(p.mark - x.stop) >= cfg.gapR * unit(h))
    .map((x) => ({ ...x, frees: givesBack(p, h.stop) - givesBack(p, x.stop) }))
    .sort((x, y) => (long ? x.stop - y.stop : y.stop - x.stop));
}

/** The stops to move so the day fits: trades that entered on a wick first, then the one furthest in profit. Clear places
 * first, on every trade; a place at a cluster only for what is still over. `leftUsd`: what is over after them all. */
export function protectMoves(overUsd: number, held: Held[], cfg: ProtectConfig): { moves: Move[]; leftUsd: number } {
  const order = held
    .filter((x) => winning(x, cfg))
    .map((h) => ({ h, wick: wicked(h), all: places(h, cfg) }))
    .sort((a, b) => Number(b.wick) - Number(a.wick) || rOf(b.h) - rOf(a.h));
  const chosen = new Map<string, Place>();
  let left = overUsd;
  for (const any of [false, true])
    for (const { h, all } of order) {
      if (left <= 0) break;
      const has = chosen.get(h.pos.key)?.frees ?? 0;
      const more = all.filter((x) => (any || x.clear) && x.frees > has);
      const to = more.find((x) => x.frees - has >= left) ?? more[more.length - 1];
      if (!to) continue;
      chosen.set(h.pos.key, to);
      left -= to.frees - has;
    }
  const moves = order.flatMap(({ h }) => {
    const x = chosen.get(h.pos.key);
    return x ? [{ pos: h.pos, stop: x.stop, basis: x.basis, frees: x.frees }] : [];
  });
  return { moves, leftUsd: Math.max(0, left) };
}
