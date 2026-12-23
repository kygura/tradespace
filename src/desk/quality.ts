// Entry quality, ported from propr-desk's open_bracket: before sizing, a desk-built entry (the API decider's, a
// routine take, a rules-only idea) must have its stop on the right side and score enough confidence. His own inbox
// setups skip this: they are his levels. Configured with DESK_* (qualityConfig); off when the ctx has none.
//
// - The setup decides where the entry goes; nothing here moves it. A setup that waits for a level names it (`level`): the
//   decider's must be a thesis Levels price or a recent 4h / daily swing, a rules idea's is its own (src/setups.ts
//   ENTRY_AT). An entry that names none may sit anywhere, and the level factor does not count against it.
// - Market entries chase: they must go with the coin's BIAS (newest journal line, then LTF, then HTF).
// - Confidence 0..5 (confidence.ts); under minConfidence refused. The rung sets each account's risk share.
import type { Narrative } from "../watch/narratives.ts";
import type { Bar } from "../types.ts";
import { DEFAULT_RISK_RUNGS, parseRungs, scoreEntry, scoreTag, type Confidence } from "./confidence.ts";
import type { CalEvent } from "../intel/events.ts";
import { anchorOf, closedOnly, levelPool, parseBias, thesisLevels, type Level } from "./levels.ts";
import type { SetupSource } from "./setups.ts";
import type { Side } from "./types.ts";

type Env = Record<string, string | undefined>;
const H = 3_600_000;

export interface QualityCfg {
  /** An entry within this % of a level sits at it. */
  levelTolerancePct: number;
  minConfidence: number;
  /** A catalyst counts within this many hours. */
  catalystHorizonH: number;
  /** Default share of the account's risk per rung, R1..R5. */
  rungs: number[];
}
export const DEFAULT_QUALITY: QualityCfg = { levelTolerancePct: 0.15, minConfidence: 2, catalystHorizonH: 12, rungs: [...DEFAULT_RISK_RUNGS] };

/** DESK_QUALITY=off turns it off; otherwise DESK_LEVEL_TOL_PCT, DESK_MIN_CONFIDENCE,
 * DESK_CATALYST_HOURS (a timeframe like 12h is read as hours) and DESK_RISK_RUNGS ("0.5,0.75,1,1,1"). */
export function qualityConfig(env: Env): QualityCfg | null {
  if (/^(off|0|false)$/i.test(env.DESK_QUALITY?.trim() ?? "")) return null;
  const n = (k: string, d: number, lo: number, hi: number) => {
    const v = Number((env[k] ?? "").trim().replace(/h$/i, ""));
    return env[k]?.trim() && Number.isFinite(v) && v >= lo && v <= hi ? v : d;
  };
  return {
    levelTolerancePct: n("DESK_LEVEL_TOL_PCT", DEFAULT_QUALITY.levelTolerancePct, 0.01, 2),
    minConfidence: n("DESK_MIN_CONFIDENCE", DEFAULT_QUALITY.minConfidence, 0, 5),
    catalystHorizonH: n("DESK_CATALYST_HOURS", DEFAULT_QUALITY.catalystHorizonH, 1, 72),
    rungs: parseRungs(env.DESK_RISK_RUNGS) ?? [...DEFAULT_QUALITY.rungs],
  };
}

export interface QualityIn {
  cfg: QualityCfg;
  source: SetupSource;
  coin: string; side: Side; orderType: "limit" | "market";
  entry: number; stop: number; target: number;
  /** The level the setup waits at; absent when it waits for none. */
  level?: number;
  mids: Record<string, number>; now: number;
  candles: (iv: "4h" | "1d", bars: number) => Promise<Bar[]>;
  /** The thesis documents, raw markdown (LTF first, then HTF, then the desk's THESIS.md). */
  docs: string[];
  /** The desk journal's recent lines (for BIAS). */
  journal: string;
  events: CalEvent[];
  narratives: Narrative[];
}
export type QualityOut =
  | { ok: false; why: string }
  | { ok: true; level: Level | null; confidence: Confidence | null; notes: string[] };

export async function assessEntry(i: QualityIn): Promise<QualityOut> {
  if (i.source === "manual") return { ok: true, level: null, confidence: null, notes: [] };
  const { entry } = i;
  if (i.side === "long" ? i.stop >= entry : i.stop <= entry) return { ok: false, why: `stop ${i.stop} is on the wrong side of the entry ${entry} for a ${i.side}` };
  const [b4, b1] = await Promise.all([i.candles("4h", 60), i.candles("1d", 40)].map((p) => p.catch(() => [] as Bar[])));
  const closed4h = closedOnly(b4!, 4 * H, i.now), closed1d = closedOnly(b1!, 24 * H, i.now);
  const thesis = thesisLevels(i.docs.join("\n\n"), i.mids);
  const pool = levelPool(i.coin, thesis, closed4h, closed1d);
  const tol = i.cfg.levelTolerancePct;
  let level = anchorOf(i.level ?? entry, pool, tol);
  if (i.orderType === "limit") {
    if (i.level != null) {
      if (Math.abs(entry - i.level) > (i.level * tol) / 100) return { ok: false, why: `entry ${entry} is not within ${tol}% of the level ${i.level}: place the limit at the level` };
      if (i.source === "rules") level = { coin: i.coin, px: i.level, source: "setup" };
      if (!level) {
        const nearest = pool.sort((a, b) => Math.abs(a.px - entry) - Math.abs(b.px - entry)).slice(0, 4).map((l) => `${l.px} (${l.source})`).join(", ") || "none";
        return { ok: false, why: `level ${i.level} is not a thesis level or a recent 4h / daily swing (nearest: ${nearest})` };
      }
    }
  } else {
    const bias = parseBias([i.journal, ...i.docs], i.coin);
    if (bias !== i.side) return { ok: false, why: `a market entry chases: it must go with the ${i.coin} BIAS, which is ${bias ?? "missing"} (write "BIAS ${i.coin} long|short|flat" in the journal or the LTF thesis)` };
  }
  const confidence = scoreEntry({ coin: i.coin, side: i.side, now: i.now, entry, stop: i.stop, target: i.target, level, tolerancePct: tol, horizonH: i.cfg.catalystHorizonH, closed4h, closed1d, events: i.events, narratives: i.narratives });
  // Of a setup that waits for no level, the level factor is not asked: one point fewer to find.
  const min = i.orderType === "limit" && i.level == null ? i.cfg.minConfidence - 1 : i.cfg.minConfidence;
  if (confidence.score < min) {
    const why = (Object.entries(confidence.factors) as [string, { ok: boolean; why: string }][]).filter(([, f]) => !f.ok).map(([k, f]) => `${k}: ${f.why}`).join("; ");
    return { ok: false, why: `${scoreTag(confidence)} is under the minimum ${min} (${why})` };
  }
  return { ok: true, level, confidence, notes: [scoreTag(confidence)] };
}
