// Threshold triggers: which measurements are worth a look, as events with a severity. Pure. Each event has a dedupe
// key; a key that fired inside its cooldown is dropped, so a reading that stays extreme fires once, not every tick.
import type { Bar } from "../types.ts";
import type { CoinSnapshot, Line, RadarEvent, Severity, Side, WatchState } from "./types.ts";

const M = 60_000;
const H = 60 * M;

/** Starting values only. Every one can be changed without a deploy in radar/config.json on the control branch
 * (src/watch/config.ts); moves are already measured against recent volatility (z), and the edge distance can be too. */
export type Triggers = {
  edgePct: number;
  edgeRearmPct: number;
  /** When set, the edge distance is this many 1h ATRs instead of edgePct (and the re-arm twice that). */
  edgeAtr: number | null;
  oiDropPct: number;
  oiDropHighPct: number;
  fundingApr: number;
  fundingHighApr: number;
  fundingSpreadApr: number;
  moveZ: number;
  moveHighZ: number;
  liqUsd: number;
  liqOneSided: number;
  cooldownMs: Record<RadarEvent["kind"], number>;
};

export const DEFAULT_TRIGGERS: Triggers = {
  /** Edge alert when price is this close to a zone (%), re-armed once it is this far again. */
  edgePct: 1,
  edgeRearmPct: 2,
  edgeAtr: null,
  /** OI drop in coins over 1h or 4h, %: medium at the first, high at the second. */
  oiDropPct: 4,
  oiDropHighPct: 10,
  /** Hyperliquid funding, annualized %: medium, high. */
  fundingApr: 40,
  fundingHighApr: 100,
  fundingSpreadApr: 25,
  /** |z| of the last closed 15m or 1h return: medium, high. */
  moveZ: 2,
  moveHighZ: 3,
  /** One-sided OKX liquidations in the last hour. */
  liqUsd: 1_000_000,
  liqOneSided: 0.8,
  cooldownMs: {
    edge: 30 * M, // edgeSpent is the real gate: once per approach, re-armed when price leaves
    sweep_a: 0,
    sweep_b: 0,
    sweep_c: 0,
    sweep_abc: 0, // keyed on the sweep's own start, so once per sweep
    oi_drop: 2 * H,
    funding_extreme: 4 * H,
    funding_spread: 8 * H,
    move_2sigma: H,
    liq_burst: 2 * H,
    line_close: 0, // keyed on the bar
    level_sweep: 0, // keyed on the bar
    narrative_crowded: 6 * H,
  },
};
/** The defaults, under the name the tests and docs use. */
export const TRIGGERS = DEFAULT_TRIGGERS;

/** The edge distance and re-arm distance for a coin, in %: ATR-relative when edgeAtr is set and ATR is known. */
export function edgeBand(s: CoinSnapshot, cfg: Triggers): { near: number; rearm: number } {
  if (cfg.edgeAtr != null && s.atrPct.h1 != null) return { near: cfg.edgeAtr * s.atrPct.h1, rearm: 2 * cfg.edgeAtr * s.atrPct.h1 };
  return { near: cfg.edgePct, rearm: cfg.edgeRearmPct };
}

type Candidate = Omit<RadarEvent, "id" | "t"> & { key: string };

const fmt = (x: number) => (x >= 1000 ? Math.round(x).toLocaleString("en-US") : String(+x.toPrecision(5)));
const pct = (x: number) => `${x > 0 ? "+" : ""}${x.toFixed(1)}%`;
const usd = (x: number) => (x >= 1e6 ? `$${(x / 1e6).toFixed(1)}M` : `$${Math.round(x / 1e3)}k`);

/** Candidate events for one coin. `sweepDone` holds this tick's sweep transitions per zone id. */
export function coinCandidates(s: CoinSnapshot, sweepDone: Record<string, Array<"a" | "b" | "c" | "abc">>, state: WatchState, cfg: Triggers = DEFAULT_TRIGGERS): Candidate[] {
  const out: Candidate[] = [];
  const c = s.coin;
  const band = edgeBand(s, cfg);

  for (const z of s.zones) {
    const k = `${c}|edge|${z.id}`;
    if (state.edgeSpent[k] && z.distPct >= band.rearm) delete state.edgeSpent[k];
    if (!state.edgeSpent[k] && z.distPct <= band.near) {
      state.edgeSpent[k] = true;
      out.push({
        key: k,
        coin: c,
        kind: "edge",
        severity: "medium",
        side: z.side,
        zoneId: z.id,
        text: `${c} ${fmt(s.mark)} ${z.inside ? "inside" : `${z.distPct.toFixed(2)}% from`} ${z.label} (${fmt(z.lo)}–${fmt(z.hi)}), ${z.side} zone`,
        facts: { mark: s.mark, zone: z },
      });
    }
  }

  for (const f of s.sweeps) {
    const z = s.zones.find((x) => x.id === f.zoneId);
    for (const step of sweepDone[f.zoneId] ?? []) {
      const kind = `sweep_${step}` as const;
      const severity: Severity = step === "abc" ? "high" : step === "c" && f.b ? "high" : step === "a" ? "medium" : "medium";
      const what = {
        a: `swept ${z?.label ?? f.zoneId} (extreme ${fmt(f.extreme ?? s.mark)}, ${f.overshootPct?.toFixed(2) ?? "?"}% past the far edge)`,
        b: `OI reset ${f.oiResetPct?.toFixed(1)}% from the pre-sweep peak with funding flat (${s.funding.hl.toFixed(1)}% APR)`,
        c: `closed back across ${z?.label ?? f.zoneId}'s near edge`,
        abc: `sweep pattern complete at ${z?.label ?? f.zoneId}: swept, OI reset ${f.oiResetPct?.toFixed(1)}%, closed back`,
      }[step];
      out.push({ key: `${c}|${kind}|${f.zoneId}|${f.armedAt}`, coin: c, kind, severity, side: f.side, zoneId: f.zoneId, text: `${c} ${f.side}: ${what}`, facts: { mark: s.mark, flags: f, zone: z ?? null } });
    }
  }

  for (const [w, v] of [["1h", s.oi.h1], ["4h", s.oi.h4]] as const) {
    if (v != null && v <= -cfg.oiDropPct) {
      const high = v <= -cfg.oiDropHighPct;
      out.push({ key: `${c}|oi_drop|${w}|${high ? "high" : "med"}`, coin: c, kind: "oi_drop", severity: high ? "high" : "medium", text: `${c} OI ${pct(v)} in ${w} (price ${pct(w === "1h" ? s.chg.h1 ?? 0 : s.chg.h4 ?? 0)})`, facts: { window: w, oiPct: v, chg: s.chg, funding: s.funding.hl } });
    }
  }

  const fa = Math.abs(s.funding.hl);
  if (fa >= cfg.fundingApr) {
    const side: Side = s.funding.hl > 0 ? "long" : "short";
    const high = fa >= cfg.fundingHighApr;
    out.push({ key: `${c}|funding_extreme|${side}|${high ? "high" : "med"}`, coin: c, kind: "funding_extreme", severity: high ? "high" : "medium", side, text: `${c} Hyperliquid funding ${s.funding.hl.toFixed(0)}% APR (${side}s paying)`, facts: { funding: s.funding } });
  }
  if (s.funding.spread != null && s.funding.spread >= cfg.fundingSpreadApr) {
    out.push({ key: `${c}|funding_spread`, coin: c, kind: "funding_spread", severity: "low", text: `${c} funding spread ${s.funding.spread.toFixed(0)}% APR across venues`, facts: { funding: s.funding } });
  }

  for (const [w, z, chg] of [["15m", s.z.m15, s.chg.m15], ["1h", s.z.h1, s.chg.h1]] as const) {
    if (z != null && Math.abs(z) >= cfg.moveZ) {
      const high = Math.abs(z) >= cfg.moveHighZ;
      out.push({ key: `${c}|move_2sigma|${w}|${z > 0 ? "up" : "down"}`, coin: c, kind: "move_2sigma", severity: high ? "high" : "medium", text: `${c} last ${w} bar ${z.toFixed(1)}σ (${chg == null ? "n/a" : pct(chg)} over ${w})`, facts: { window: w, z, chg: s.chg } });
    }
  }

  if (s.liq) {
    const tot = s.liq.long1h + s.liq.short1h;
    const longShare = tot > 0 ? s.liq.long1h / tot : 0;
    if (tot >= cfg.liqUsd && Math.max(longShare, 1 - longShare) >= cfg.liqOneSided) {
      const side: Side = longShare >= 0.5 ? "long" : "short";
      out.push({ key: `${c}|liq_burst|${side}`, coin: c, kind: "liq_burst", severity: "medium", side, text: `${c} ${usd(tot)} ${s.liq.venue} liquidations in 1h, ${Math.round(Math.max(longShare, 1 - longShare) * 100)}% ${side}s`, facts: { liq: s.liq } });
    }
  }

  if (s.levelSweep) {
    const l = s.levelSweep;
    out.push({ key: `${c}|level_sweep|${l.tf}|${l.t}`, coin: c, kind: "level_sweep", severity: "medium", side: l.side === "low" ? "long" : "short", text: `${c} ${l.tf} bar swept the ${l.level.key} at ${fmt(l.level.px)} by ${l.depthAtr.toFixed(2)} ATR and closed back inside`, facts: { sweep: l } });
  }
  return out;
}

/** Closed bars of `tf` from 1h bars (or the 15m ones for 1h), for the line checks. */
const TF_MS = { "1h": H, "4h": 4 * H, "1d": 24 * H } as const;

/** A line fires once per closed bar of its timeframe that closes beyond it. */
export function lineCandidates(lines: Line[], coin: string, closed: Record<Line["tf"], Bar | null>): Candidate[] {
  return lines
    .filter((l) => l.coin === coin)
    .flatMap((l) => {
      const b = closed[l.tf];
      if (!b) return [];
      const hit = l.when === "close_above" ? b.c > l.px : b.c < l.px;
      return hit ? [{ key: `${coin}|line_close|${l.id}|${b.t}`, coin, kind: "line_close" as const, severity: "high" as const, text: `${coin} ${l.tf} closed ${fmt(b.c)}, ${l.when === "close_above" ? "above" : "below"} ${l.label} (${fmt(l.px)})`, facts: { line: l, bar: b } }] : [];
    });
}

/** The last bar of each timeframe that closed within the last `fresh` ms (so a line fires near its close, not later). */
export function lastClosed(bars1h: Bar[], now: number, fresh = 30 * M): Record<Line["tf"], Bar | null> {
  const out = { "1h": null, "4h": null, "1d": null } as Record<Line["tf"], Bar | null>;
  for (const tf of ["1h", "4h", "1d"] as const) {
    const span = TF_MS[tf];
    const end = Math.floor(now / span) * span;
    if (now - end > fresh) continue;
    const parts = bars1h.filter((b) => b.t >= end - span && b.t < end);
    if (parts.length < span / H) continue;
    out[tf] = { t: end - span, o: parts[0]!.o, h: Math.max(...parts.map((b) => b.h)), l: Math.min(...parts.map((b) => b.l)), c: parts.at(-1)!.c, v: parts.reduce((a, b) => a + b.v, 0) };
  }
  return out;
}

/** Drop candidates inside their cooldown, stamp the rest, record them in state. Highest severity first. */
export function dedupe(cands: Candidate[], state: WatchState, now: number, cfg: Triggers = DEFAULT_TRIGGERS): RadarEvent[] {
  const rank: Record<Severity, number> = { high: 0, medium: 1, low: 2 };
  const out: RadarEvent[] = [];
  for (const { key, ...e } of cands) {
    const last = state.fired[key];
    const cd = cfg.cooldownMs[e.kind];
    if (last != null && (cd === 0 || now - last < cd)) continue;
    state.fired[key] = now;
    out.push({ id: `${now.toString(36)}-${out.length}`, t: new Date(now).toISOString(), ...e });
  }
  // Keys older than two days can go; nothing cools down for longer.
  for (const [k, t] of Object.entries(state.fired)) if (now - t > 48 * H) delete state.fired[k];
  return out.sort((a, b) => rank[a.severity] - rank[b.severity]);
}
