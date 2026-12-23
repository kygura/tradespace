// The sweep pattern, as a state machine per zone. Pure.
//
// Short side (a short pocket above price):
//   a. a 15m bar opens under the pocket's far edge and trades through it (the squeeze takes the stops);
//   b. OI in coins falls from its peak in the 4h before a by SWEEP.resetZ of the coin's own 4h OI changes, with funding
//      back near its resting rate;
//   c. a closed 15m or 1h bar since a closes back under the pocket's near edge.
// Long side mirrors it (a long pocket below: flush through the low edge, close back over the high edge).
// The flags are facts. Whether a+b+c is a trade is the interpretation layer's call.
import { round } from "../stats.ts";
import type { Bar, OiPoint } from "../types.ts";
import { oiChangeZ } from "./units.ts";
import type { SweepFlags, SweepMachine, Zone } from "./types.ts";

const M = 60_000;
const H = 60 * M;

export type SweepConfig = { resetZ: number; flatFundingLean: number; expireMs: number; peakLookbackMs: number };

/** Starting values; radar/config.json overrides them (src/watch/config.ts). */
export const DEFAULT_SWEEP: SweepConfig = {
  /** OI drop from the pre-sweep peak that counts as a reset, in robust sigmas of the coin's own 4h OI changes. */
  resetZ: 2,
  /** Funding this close to its resting rate counts as flat (units.ts fundingLean), either way. */
  flatFundingLean: 0.015,
  /** A sweep that has not completed in this long is dropped, and a completed one stops being reported. */
  expireMs: 12 * H,
  /** Window before a in which the OI peak is taken. */
  peakLookbackMs: 4 * H,
};
export const SWEEP = DEFAULT_SWEEP;

export type SweepInput = { now: number; bars15m: Bar[]; bars1h: Bar[]; ring: OiPoint[]; /** The coin's hourly OI, for what a reset is. */ oi1h: OiPoint[] | null; fundingLean: number | null };
export type SweepStep = { machine: SweepMachine; flags: SweepFlags; done: Array<"a" | "b" | "c" | "abc"> };

const fresh = (z: Zone, now: number): SweepMachine => ({ zoneId: z.id, side: z.side, armedAt: null, extreme: null, oiPeak: null, oiLow: null, b: false, c: false, lastBarT: now });

export function stepSweep(prev: SweepMachine | undefined, zone: Zone, i: SweepInput, cfg: SweepConfig = DEFAULT_SWEEP): SweepStep {
  const short = zone.side === "short";
  // A new zone, or one whose side flipped, starts clean from now: history before it was drawn does not arm it.
  let m: SweepMachine = prev && prev.side === zone.side ? { ...prev } : fresh(zone, i.now);
  const done: SweepStep["done"] = [];
  if (m.armedAt != null && i.now - m.armedAt > cfg.expireMs) m = fresh(zone, i.now);

  const far = short ? zone.hi : zone.lo;
  const near = short ? zone.lo : zone.hi;
  const newBars = i.bars15m.filter((b) => b.t >= m.lastBarT);

  if (m.armedAt == null) {
    // a: a bar that opened on the near side of the far edge and traded through it.
    const hit = newBars.find((b) => (short ? b.o < far && b.h >= far : b.o > far && b.l <= far));
    if (hit) {
      m.armedAt = hit.t;
      m.extreme = short ? hit.h : hit.l;
      const before = i.ring.filter((p) => p.t >= hit.t - cfg.peakLookbackMs && p.t <= hit.t + 15 * M);
      m.oiPeak = before.length ? Math.max(...before.map((p) => p.oi)) : null;
      done.push("a");
    }
  }

  if (m.armedAt != null) {
    const since = i.bars15m.filter((b) => b.t >= m.armedAt!);
    for (const b of since) m.extreme = short ? Math.max(m.extreme ?? b.h, b.h) : Math.min(m.extreme ?? b.l, b.l);
    const after = i.ring.filter((p) => p.t >= m.armedAt!);
    if (after.length) m.oiLow = Math.min(m.oiLow ?? Infinity, ...after.map((p) => p.oi));
    const reset = m.oiPeak && m.oiLow != null ? (1 - m.oiLow / m.oiPeak) * 100 : null;
    const resetZ = reset == null ? null : oiChangeZ(-reset, i.oi1h, 4);
    if (!m.b && resetZ != null && resetZ <= -cfg.resetZ && i.fundingLean != null && Math.abs(i.fundingLean) <= cfg.flatFundingLean) {
      m.b = true;
      done.push("b");
    }
    if (!m.c) {
      const closed = [
        ...i.bars15m.filter((b) => b.t >= m.armedAt! && b.t + 15 * M <= i.now),
        ...i.bars1h.filter((b) => b.t + H > m.armedAt! && b.t + H <= i.now),
      ];
      if (closed.some((b) => (short ? b.c < near : b.c > near))) {
        m.c = true;
        done.push("c");
      }
    }
    if (m.b && m.c && (done.includes("b") || done.includes("c"))) done.push("abc");
  }
  const last = i.bars15m.at(-1);
  if (last) m.lastBarT = Math.max(m.lastBarT, last.t);

  const reset = m.oiPeak && m.oiLow != null ? round((1 - m.oiLow / m.oiPeak) * 100, 2) : null;
  const overshoot = m.extreme != null ? round(((short ? m.extreme - far : far - m.extreme) / far) * 100, 2) : null;
  return {
    machine: m,
    done,
    flags: { zoneId: zone.id, side: zone.side, a: m.armedAt != null, b: m.b, c: m.c, armedAt: m.armedAt, extreme: m.extreme, overshootPct: overshoot, oiResetPct: reset },
  };
}
