// Sector rotation (docs/radar-watch.md § Sectors): each basket of radar/sectors.json read as one composite asset from
// the hourly rows the breadth sweep stores (src/watch/sector-store.ts), its stage against BTC, and the stage changes
// worth one low queue item. Ported from hypertrade src/server/intel/narratives.ts (the composite, the stage rules, the
// LTF quadrants) and the stage-commit half of src/server/intel/narrativeWatch.ts (confirmation, cooldown, the return
// rule). Pure; no LLM. Not src/watch/narratives.ts, which is the routine's binary-outcome narratives.
//
// The composite, chained hour to hour over the coins present at both hours (a coin entering coverage is never a move):
//   price    equal weight: each step multiplies by the mean price ratio
//   oi       each step multiplies by Σ contracts_now × price_then / Σ contracts_then × price_then: the change in
//            positions at constant price, so a rally with flat positioning reads flat OI. (hypertrade chained the USD
//            notional here; its own windows.ts takes every OI change on contracts, which is what this does.)
//   funding  OI-weighted mean hourly rate at each hour (a level)
//
// Stage (HTF). "Beating"/"lagging" BTC means by more than relMinPp percentage points, OI "up"/"down" by more than
// oiMinPct %, so noise around zero never names a stage:
//   unknown    7d relative strength or 7d OI change missing (under 7 days of history)
//   crowded    funding level z ≥ crowdedFundingZ while 7d OI is up
//   emerging   beating BTC over 7d with OI up, not over 30d (or no 30d yet)
//   expanding  beating BTC over 7d and 30d with OI up
//   fading     beat BTC over 30d, now lagging over 7d or 7d OI down
//   quiet      anything else
// LTF quadrant per 1h/6h/24h window: OI z ≥ 1 with price z ≥ 1 long_build, ≤ −1 short_build; OI z ≤ −1 with price
// z ≥ 1 short_cover, ≤ −1 long_unwind. A crowded or fading stage is as reportable as an emerging one: the stage says
// where the basket stands, never which side to take.
//
// Stage commits (once per breadth run, the watch's hour): unknown changes nothing; the first known stage is recorded
// silently; a different known stage must hold confirmRuns consecutive runs and confirmAfter since it was first seen;
// a committed change is silent inside the cooldown since the sector's last item, and when it returns to the stage it
// left less than returnWithin ago (a threshold never ping-pongs).
import { parseTimeframe } from "../timeframe.ts";
import { median, robustSigma, round } from "../stats.ts";

const tfMs = (s: string) => parseTimeframe(s)! * 60_000;

export const SECTORS = {
  /** Beating or lagging BTC by more than this many percentage points. */
  relMinPp: 1,
  /** OI up or down by more than this %. */
  oiMinPct: 1,
  crowdedFundingZ: 2,
  quadrantZ: 1,
  /** A run must see the new stage this many times in a row, and it must be at least confirmAfter old. */
  confirmRuns: 2,
  confirmAfter: "2h",
  /** A committed change inside this long of the sector's last item is committed silently. */
  cooldown: "12h",
  /** Going back to the stage left less than this long ago is committed silently. */
  returnWithin: "24h",
  /** A sample counts for a grid point this close to it (the sweep runs once an hour, a few minutes past it). */
  tolerance: "30m",
  /** Rows read per coin: the longest window (the 24h funding z reads 90 days, LTF_LOOKBACK) and a day of tolerance.
   * sectors.db keeps 90 days (SECTORS_RETENTION) and the read is local, so the extra rows cost nothing. */
  lookback: "91d",
  /** The latest rows older than this read as stale. */
  stale: "3h",
} as const;

export const BENCHMARK = "BTC";

export type SectorDef = { id: string; label: string; coins: string[] };
export type SectorsFile = { updatedAt?: string; note?: string; sectors: SectorDef[] };

/** One stored row: a coin at one breadth run. `oi` in contracts, `funding` the hourly rate; null when not read. */
export type SectorRow = { coin: string; ts: number; price: number; oi: number | null; funding: number | null };

export type Point = { t: number; v: number };
export type BasketSeries = { price: Point[]; oi: Point[]; funding: Point[] };

export type Stage = "unknown" | "quiet" | "emerging" | "expanding" | "crowded" | "fading";
export type Quadrant = "long_build" | "short_build" | "short_cover" | "long_unwind" | "quiet" | "unknown";
export type LtfWindow = "1h" | "6h" | "24h";

export type SectorHtf = {
  pricePct7d: number | null;
  pricePct30d: number | null;
  relBtc7d: number | null;
  relBtc30d: number | null;
  oiPct7d: number | null;
  oiPct30d: number | null;
  /** The OI-weighted hourly funding at the latest run, null when that run did not read it. */
  funding: number | null;
  /** Its robust z against the last 30 days of hourly levels (≥ 48 of them), else null. */
  fundingZ: number | null;
};
export type SectorLtf = { window: LtfWindow; pricePct: number | null; priceZ: number | null; oiPct: number | null; oiZ: number | null; quadrant: Quadrant };

export type SectorFlow = {
  id: string;
  label: string;
  coins: string[];
  /** Coins with rows in the lookback, and the rest (not listed on the perps, or not stored yet). */
  covered: string[];
  missing: string[];
  /** Σ OI in USD at the latest run, null when no coin was read then. */
  oiUsd: number | null;
  htf: SectorHtf;
  stage: Stage;
  ltf: SectorLtf[];
  /** The strongest LTF window with a direction against the basket's own 7d price direction. */
  alignment: "with" | "against" | "none";
  /** max |z| over the LTF windows, null without any. */
  flowScore: number | null;
  /** Hours of history behind the composite (first to last run). */
  historyH: number;
};

// ---------------------------------------------------------------- taxonomy

const ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const COIN_RE = /^(?:[a-z0-9]+:)?[A-Za-z0-9]{1,20}$/;

/** radar/sectors.json: sectors without an id, label or a usable coin are dropped (named in `dropped`); a coin listed
 * twice in one sector counts once; at most 30 sectors of 20 coins. */
export function parseSectors(text: string): { file: SectorsFile; dropped: string[] } {
  const raw = JSON.parse(text) as { updatedAt?: unknown; note?: unknown; sectors?: unknown };
  const dropped: string[] = [];
  const seen = new Set<string>();
  const sectors: SectorDef[] = [];
  for (const s of Array.isArray(raw?.sectors) ? raw.sectors : []) {
    const id = typeof s?.id === "string" ? s.id.trim() : "";
    const label = typeof s?.label === "string" && s.label.trim() ? s.label.trim().slice(0, 60) : id;
    const coins = [...new Set((Array.isArray(s?.coins) ? s.coins : []).filter((c: unknown): c is string => typeof c === "string" && COIN_RE.test(c.trim())).map((c: string) => c.trim()))].slice(0, 20) as string[];
    if (!ID_RE.test(id) || seen.has(id) || !coins.length || sectors.length >= 30) {
      dropped.push(id || "(no id)");
      continue;
    }
    seen.add(id);
    sectors.push({ id, label, coins });
  }
  return { file: { ...(typeof raw?.updatedAt === "string" ? { updatedAt: raw.updatedAt } : {}), ...(typeof raw?.note === "string" ? { note: raw.note } : {}), sectors }, dropped };
}

/** Every coin the rows are kept for: the benchmark and each basket's, deduped. */
export const sectorCoins = (f: SectorsFile): string[] => [...new Set([BENCHMARK, ...f.sectors.flatMap((s) => s.coins)])];

// ---------------------------------------------------------------- the composite

/** The basket composite from its coins' rows (any order), ascending in time. */
export function basketSeries(members: SectorRow[][]): BasketSeries {
  const byTs = new Map<number, Map<string, SectorRow>>();
  for (const rows of members) for (const r of rows) if (Number.isFinite(r.ts)) (byTs.get(r.ts) ?? byTs.set(r.ts, new Map()).get(r.ts)!).set(r.coin, r);
  const times = [...byTs.keys()].sort((a, b) => a - b);
  const out: BasketSeries = { price: [], oi: [], funding: [] };
  let px = 1;
  let oiIdx = 1;
  let prev: Map<string, SectorRow> | null = null;
  for (const t of times) {
    const cur = byTs.get(t)!;
    if (prev) {
      const ratios: number[] = [];
      let now = 0;
      let then = 0;
      for (const [coin, r] of cur) {
        const p = prev.get(coin);
        if (!p || !(r.price > 0 && p.price > 0)) continue;
        ratios.push(r.price / p.price);
        if (r.oi != null && p.oi != null && r.oi > 0 && p.oi > 0) {
          now += r.oi * p.price;
          then += p.oi * p.price;
        }
      }
      if (ratios.length) px *= ratios.reduce((s, x) => s + x, 0) / ratios.length;
      if (then > 0) oiIdx *= now / then;
    }
    out.price.push({ t, v: px });
    out.oi.push({ t, v: oiIdx });
    let w = 0;
    let f = 0;
    for (const r of cur.values()) {
      if (r.funding == null || r.oi == null || !(r.oi > 0) || !(r.price > 0)) continue;
      w += r.oi * r.price;
      f += r.funding * r.oi * r.price;
    }
    if (w > 0) out.funding.push({ t, v: f / w });
    prev = cur;
  }
  return out;
}

// ---------------------------------------------------------------- windows (hypertrade's windows.ts, log kind only)

const H = 3_600_000;
const D = 24 * H;
const LTF_HOURS: Record<LtfWindow, number> = { "1h": 1, "6h": 6, "24h": 24 };
/** Trailing non-overlapping windows a z needs, over this many days (hypertrade's LOOKBACK). */
const LTF_LOOKBACK: Record<LtfWindow, { days: number; min: number }> = { "1h": { days: 30, min: 48 }, "6h": { days: 30, min: 20 }, "24h": { days: 90, min: 30 } };
const LOG_FLOOR = 1e-4;
const FUNDING_FLOOR = 1e-6;

/** The sample nearest `t` within the tolerance, else null. `points` ascending. */
export function valueAt(points: Point[], t: number): number | null {
  let lo = 0;
  let hi = points.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (points[mid]!.t <= t) lo = mid + 1;
    else hi = mid;
  }
  let best: Point | null = null;
  for (const p of [points[lo - 1], points[lo]]) if (p && (!best || Math.abs(p.t - t) < Math.abs(best.t - t))) best = p;
  return best && Math.abs(best.t - t) <= tfMs(SECTORS.tolerance) ? best.v : null;
}

const logStat = (points: Point[], end: number, ms: number) => {
  const a = valueAt(points, end - ms);
  const b = valueAt(points, end);
  return a != null && b != null && a > 0 && b > 0 ? { stat: Math.log(b / a), pct: (b / a - 1) * 100 } : null;
};

/** % change over (now − ms, now], and its robust z against the trailing non-overlapping changes of the same length when
 * there are enough of them. An index whose history does not move (σ at the floor) gives no z. */
export function spanChange(points: Point[], now: number, ms: number, lookback?: { days: number; min: number }): { pct: number | null; z: number | null } {
  const cur = logStat(points, now, ms);
  if (!cur) return { pct: null, z: null };
  const out = { pct: round(cur.pct, 2), z: null as number | null };
  if (!lookback) return out;
  const hist: number[] = [];
  for (let end = now - ms; end - ms >= now - lookback.days * D; end -= ms) {
    const s = logStat(points, end, ms);
    if (s) hist.push(s.stat);
  }
  if (hist.length < lookback.min || !(robustSigma(hist, 0) > LOG_FLOOR)) return out;
  out.z = round((cur.stat - median(hist)) / robustSigma(hist, LOG_FLOOR), 2);
  return out;
}

/** Level z of the value at `now` against the trailing 30 days (≥ 48 samples); σ floor max(1e-6, 25% of |median|), so
 * a flat funding level does not explode on a small step. */
export function levelZ(points: Point[], now: number): number | null {
  const v = valueAt(points, now);
  if (v == null) return null;
  const xs = points.filter((p) => p.t <= now && p.t >= now - 30 * D).map((p) => p.v);
  if (xs.length < 48) return null;
  return round((v - median(xs)) / robustSigma(xs, Math.max(FUNDING_FLOOR, 0.25 * Math.abs(median(xs)))), 2);
}

export function quadrant(priceZ: number | null, oiZ: number | null): Quadrant {
  if (priceZ == null || oiZ == null) return "unknown";
  const q = SECTORS.quadrantZ;
  if (oiZ >= q && priceZ >= q) return "long_build";
  if (oiZ >= q && priceZ <= -q) return "short_build";
  if (oiZ <= -q && priceZ >= q) return "short_cover";
  if (oiZ <= -q && priceZ <= -q) return "long_unwind";
  return "quiet";
}

const minus = (a: number | null, b: number | null) => (a == null || b == null ? null : round(a - b, 2));

export function htfFacts(s: BasketSeries, btc: BasketSeries, now: number): SectorHtf {
  const p7 = spanChange(s.price, now, 7 * D).pct;
  const p30 = spanChange(s.price, now, 30 * D).pct;
  const last = s.funding.at(-1);
  return {
    pricePct7d: p7,
    pricePct30d: p30,
    relBtc7d: minus(p7, spanChange(btc.price, now, 7 * D).pct),
    relBtc30d: minus(p30, spanChange(btc.price, now, 30 * D).pct),
    oiPct7d: spanChange(s.oi, now, 7 * D).pct,
    oiPct30d: spanChange(s.oi, now, 30 * D).pct,
    funding: last && Math.abs(last.t - now) <= tfMs(SECTORS.tolerance) ? last.v : null,
    fundingZ: levelZ(s.funding, now),
  };
}

export function stage(h: SectorHtf): Stage {
  const { relBtc7d: r7, relBtc30d: r30, oiPct7d: oi7, fundingZ } = h;
  if (r7 == null || oi7 == null) return "unknown";
  const oiUp = oi7 > SECTORS.oiMinPct;
  const beat30 = r30 != null && r30 > SECTORS.relMinPp;
  if (fundingZ != null && fundingZ >= SECTORS.crowdedFundingZ && oiUp) return "crowded";
  if (r7 > SECTORS.relMinPp && oiUp) return beat30 ? "expanding" : "emerging";
  if (beat30 && (r7 < -SECTORS.relMinPp || oi7 < -SECTORS.oiMinPct)) return "fading";
  return "quiet";
}

export function ltfWindows(s: BasketSeries, now: number): SectorLtf[] {
  return (Object.keys(LTF_HOURS) as LtfWindow[]).map((window) => {
    const ms = LTF_HOURS[window] * H;
    const p = spanChange(s.price, now, ms, LTF_LOOKBACK[window]);
    const o = spanChange(s.oi, now, ms, LTF_LOOKBACK[window]);
    return { window, pricePct: p.pct, priceZ: p.z, oiPct: o.pct, oiZ: o.z, quadrant: quadrant(p.z, o.z) };
  });
}

const DIRECTION: Record<Quadrant, 1 | -1 | 0> = { long_build: 1, short_cover: 1, short_build: -1, long_unwind: -1, quiet: 0, unknown: 0 };
const strength = (w: SectorLtf) => Math.max(Math.abs(w.priceZ ?? 0), Math.abs(w.oiZ ?? 0));

export function strongestMove(ltf: SectorLtf[]): SectorLtf | undefined {
  return ltf.filter((w) => DIRECTION[w.quadrant] !== 0).sort((a, b) => strength(b) - strength(a))[0];
}

export function alignment(ltf: SectorLtf[], pricePct7d: number | null): SectorFlow["alignment"] {
  const m = strongestMove(ltf);
  if (!m || pricePct7d == null || pricePct7d === 0) return "none";
  return DIRECTION[m.quadrant] === Math.sign(pricePct7d) ? "with" : "against";
}

export function flowScore(ltf: SectorLtf[]): number | null {
  const zs = ltf.flatMap((w) => [w.priceZ, w.oiZ]).filter((z): z is number => z != null);
  return zs.length ? Math.max(...zs.map(Math.abs)) : null;
}

/** Every sector's flow at `now` (the latest run) from the coins' rows, strongest LTF flow first (no z at all last, in
 * file order). */
export function sectorFlows(file: SectorsFile, rows: ReadonlyMap<string, SectorRow[]>, now: number): SectorFlow[] {
  const btc = basketSeries([rows.get(BENCHMARK) ?? []]);
  const flows = file.sectors.map((sec): SectorFlow => {
    const covered = sec.coins.filter((c) => (rows.get(c)?.length ?? 0) > 0);
    const series = basketSeries(covered.map((c) => rows.get(c)!));
    const htf = htfFacts(series, btc, now);
    const ltf = ltfWindows(series, now);
    const latest = covered.flatMap((c) => {
      const r = rows.get(c)!.at(-1)!;
      return Math.abs(r.ts - now) <= tfMs(SECTORS.tolerance) && r.oi != null ? [r.oi * r.price] : [];
    });
    const t = series.price;
    return {
      id: sec.id,
      label: sec.label,
      coins: sec.coins,
      covered,
      missing: sec.coins.filter((c) => !covered.includes(c)),
      oiUsd: latest.length ? Math.round(latest.reduce((s, x) => s + x, 0)) : null,
      htf,
      stage: stage(htf),
      ltf,
      alignment: alignment(ltf, htf.pricePct7d),
      flowScore: flowScore(ltf),
      historyH: t.length ? Math.round((t.at(-1)!.t - t[0]!.t) / H) : 0,
    };
  });
  return flows
    .map((r, i) => ({ r, i }))
    .sort((a, b) => (b.r.flowScore ?? -1) - (a.r.flowScore ?? -1) || a.i - b.i)
    .map((x) => x.r);
}

// ---------------------------------------------------------------- stage commits (hypertrade's narrativeWatch.ts)

export type StageState = {
  stage: Stage;
  /** When the committed stage was first seen (ISO). */
  since: string;
  /** When this sector last queued an item. */
  alertedAt: string | null;
  /** A different known stage seen `runs` consecutive runs, first at `since`. */
  pending: { stage: Stage; since: string; runs: number } | null;
  /** The stage the last commit left, and when. */
  left?: { stage: Stage; at: string };
};
export type StageStates = Record<string, StageState>;
export type StageChange = { id: string; from: Stage; to: Stage; since: string; alert: boolean };

/** The next stage state per sector and the changes committed this run (alerted or silent). Sectors no longer in the
 * flows are dropped. Pure. */
export function stageTransitions(prev: StageStates, flows: Array<Pick<SectorFlow, "id" | "stage">>, nowIso: string): { next: StageStates; changes: StageChange[] } {
  const next: StageStates = {};
  const changes: StageChange[] = [];
  const t = Date.parse(nowIso);
  for (const f of flows) {
    const cur = prev[f.id];
    if (f.stage === "unknown") {
      if (cur) next[f.id] = cur;
      continue;
    }
    if (!cur) {
      next[f.id] = { stage: f.stage, since: nowIso, alertedAt: null, pending: null };
      continue;
    }
    if (f.stage === cur.stage) {
      next[f.id] = { ...cur, pending: null };
      continue;
    }
    const pending = cur.pending?.stage === f.stage ? { ...cur.pending, runs: cur.pending.runs + 1 } : { stage: f.stage, since: nowIso, runs: 1 };
    if (pending.runs < SECTORS.confirmRuns || t - Date.parse(pending.since) < tfMs(SECTORS.confirmAfter)) {
      next[f.id] = { ...cur, pending };
      continue;
    }
    const cooled = cur.alertedAt == null || t - Date.parse(cur.alertedAt) >= tfMs(SECTORS.cooldown);
    const flipBack = cur.left?.stage === f.stage && t - Date.parse(cur.left.at) < tfMs(SECTORS.returnWithin);
    const alert = cooled && !flipBack;
    changes.push({ id: f.id, from: cur.stage, to: f.stage, since: pending.since, alert });
    next[f.id] = { stage: f.stage, since: pending.since, alertedAt: alert ? nowIso : cur.alertedAt, pending: null, left: { stage: cur.stage, at: nowIso } };
  }
  return { next, changes };
}

const signed = (x: number | null, unit: string) => (x == null ? "--" : `${x > 0 ? "+" : ""}${x.toFixed(1)}${unit}`);

/** "Privacy: emerging → crowded · 7d vs BTC +11.9 pp, 30d vs BTC +4.0 pp, OI 7d +18.2%, funding z 2.6 · ZEC, XMR" (a
 * missing number reads "--"). */
export function stageLine(f: SectorFlow, from: Stage): string {
  return `${f.label}: ${from} → ${f.stage} · 7d vs BTC ${signed(f.htf.relBtc7d, " pp")}, 30d vs BTC ${signed(f.htf.relBtc30d, " pp")}, OI 7d ${signed(f.htf.oiPct7d, "%")}, funding z ${f.htf.fundingZ == null ? "--" : f.htf.fundingZ.toFixed(1)} · ${f.covered.join(", ")}`.slice(0, 600);
}

export const sectorsTf = { lookbackMs: () => tfMs(SECTORS.lookback), staleMs: () => tfMs(SECTORS.stale) };
