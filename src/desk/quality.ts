// Entry quality, ported from propr-desk's open_bracket: before sizing, a desk-built entry (the API decider's, a
// routine take, a rules-only idea) must sit at a real level, rest (not chase), and score enough confidence. His own
// inbox setups skip this: they are his levels. Configured with DESK_* (qualityConfig); off when the ctx has none.
//
// - Limits: anchored to a level of the thesis Levels tables or a recent 4h / daily swing. A routine take or a rules idea
//   that sits at none snaps to the nearest real level on the resting side; the decider's is refused with the nearest
//   levels named. Then the limit must rest >= minEntryOffsetPct from the mid and not sit at the last hour's extreme.
// - Market entries chase: they must go with the coin's BIAS (newest journal line, then LTF, then HTF).
// - Confidence 0..5 (confidence.ts); under minConfidence refused. The rung sets each account's risk share.
import type { Narrative } from "../watch/narratives.ts";
import type { Bar } from "../types.ts";
import { DEFAULT_RISK_RUNGS, parseRungs, scoreEntry, scoreTag, type Confidence } from "./confidence.ts";
import type { CalEvent } from "../intel/events.ts";
import { anchorOf, closedOnly, extremeError, levelPool, parseBias, restError, snapLevel, thesisLevels, type Level } from "./levels.ts";
import type { SetupSource } from "./setups.ts";
import type { Side } from "./types.ts";

type Env = Record<string, string | undefined>;
const H = 3_600_000;

export interface QualityCfg {
  /** An entry within this % of a level sits at it. */
  levelTolerancePct: number;
  /** A limit rests at least this % from the mid. */
  minEntryOffsetPct: number;
  minConfidence: number;
  /** A catalyst counts within this many hours. */
  catalystHorizonH: number;
  /** Default share of the account's risk per rung, R1..R5. */
  rungs: number[];
}
export const DEFAULT_QUALITY: QualityCfg = { levelTolerancePct: 0.15, minEntryOffsetPct: 0.1, minConfidence: 2, catalystHorizonH: 12, rungs: [...DEFAULT_RISK_RUNGS] };

/** DESK_QUALITY=off turns it off; otherwise DESK_LEVEL_TOL_PCT, DESK_MIN_ENTRY_OFFSET_PCT, DESK_MIN_CONFIDENCE,
 * DESK_CATALYST_HOURS (a timeframe like 12h is read as hours) and DESK_RISK_RUNGS ("0.5,0.75,1,1,1"). */
export function qualityConfig(env: Env): QualityCfg | null {
  if (/^(off|0|false)$/i.test(env.DESK_QUALITY?.trim() ?? "")) return null;
  const n = (k: string, d: number, lo: number, hi: number) => {
    const v = Number((env[k] ?? "").trim().replace(/h$/i, ""));
    return env[k]?.trim() && Number.isFinite(v) && v >= lo && v <= hi ? v : d;
  };
  return {
    levelTolerancePct: n("DESK_LEVEL_TOL_PCT", DEFAULT_QUALITY.levelTolerancePct, 0.01, 2),
    minEntryOffsetPct: n("DESK_MIN_ENTRY_OFFSET_PCT", DEFAULT_QUALITY.minEntryOffsetPct, 0, 2),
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
  /** The level the caller says the entry sits at (optional: found when absent). */
  level?: number;
  mid: number; mids: Record<string, number>; now: number; maxAwayPct: number;
  candles: (iv: "15m" | "4h" | "1d", bars: number) => Promise<Bar[]>;
  /** The thesis documents, raw markdown (LTF first, then HTF, then the desk's THESIS.md). */
  docs: string[];
  /** The desk journal's recent lines (for BIAS). */
  journal: string;
  events: CalEvent[];
  narratives: Narrative[];
}
export type QualityOut =
  | { ok: false; why: string }
  | { ok: true; entry: number; level: Level | null; confidence: Confidence | null; notes: string[] };

export async function assessEntry(i: QualityIn): Promise<QualityOut> {
  if (i.source === "manual") return { ok: true, entry: i.entry, level: null, confidence: null, notes: [] };
  const [b15, b4, b1] = await Promise.all([i.candles("15m", 8), i.candles("4h", 60), i.candles("1d", 40)].map((p) => p.catch(() => [] as Bar[])));
  const closed4h = closedOnly(b4!, 4 * H, i.now), closed1d = closedOnly(b1!, 24 * H, i.now);
  const thesis = thesisLevels(i.docs.join("\n\n"), i.mids);
  const pool = levelPool(i.coin, thesis, closed4h, closed1d);
  const notes: string[] = [];
  let entry = i.entry;
  let level: Level | null = null;
  const tol = i.cfg.levelTolerancePct;
  const nearest = () => pool.slice().sort((a, b) => Math.abs(a.px - i.mid) - Math.abs(b.px - i.mid)).slice(0, 4).map((l) => `${l.px} (${l.source})`).join(", ") || "none";
  if (i.orderType === "limit") {
    if (i.level != null) {
      if (Math.abs(entry - i.level) > (i.level * tol) / 100) return { ok: false, why: `entry ${entry} is not within ${tol}% of the level ${i.level}: place the limit at the level` };
      level = anchorOf(i.level, pool, tol);
      if (!level) return { ok: false, why: `level ${i.level} is not a thesis level or a recent 4h / daily swing (nearest: ${nearest()})` };
    } else level = anchorOf(entry, pool, tol);
    if (!level) {
      if (i.source !== "routine" && i.source !== "rules") return { ok: false, why: `entry ${entry} sits at no real level (a thesis Levels price or a recent 4h / daily swing, within ${tol}%); nearest: ${nearest()}` };
      const snap = snapLevel(i.side, i.mid, pool, { minOffsetPct: i.cfg.minEntryOffsetPct, maxAwayPct: i.maxAwayPct });
      if (!snap) return { ok: false, why: `entry ${entry} sits at no real level and none rests within ${i.maxAwayPct}% ${i.side === "long" ? "below" : "above"} the mid ${i.mid}` };
      notes.push(`entry snapped from ${entry} to the ${snap.source} level ${snap.px}`);
      entry = snap.px;
      level = snap;
    }
    const rest = restError(i.side, entry, i.mid, i.cfg.minEntryOffsetPct);
    if (rest) return { ok: false, why: rest };
    const ext = extremeError(i.side, entry, b15!.filter((b) => b.t >= i.now - H));
    if (ext) return { ok: false, why: ext };
  } else {
    const bias = parseBias([i.journal, ...i.docs], i.coin);
    if (bias !== i.side) return { ok: false, why: `a market entry chases: it must go with the ${i.coin} BIAS, which is ${bias ?? "missing"} (write "BIAS ${i.coin} long|short|flat" in the journal or the LTF thesis)` };
    level = anchorOf(entry, pool, tol);
  }
  const confidence = scoreEntry({ coin: i.coin, side: i.side, now: i.now, entry, stop: i.stop, target: i.target, level, tolerancePct: tol, horizonH: i.cfg.catalystHorizonH, closed4h, closed1d, events: i.events, narratives: i.narratives });
  if (confidence.score < i.cfg.minConfidence) {
    const why = (Object.entries(confidence.factors) as [string, { ok: boolean; why: string }][]).filter(([, f]) => !f.ok).map(([k, f]) => `${k}: ${f.why}`).join("; ");
    return { ok: false, why: `${scoreTag(confidence)} is under the minimum ${i.cfg.minConfidence} (${why})` };
  }
  notes.push(scoreTag(confidence));
  return { ok: true, entry, level, confidence, notes };
}
