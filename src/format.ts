// Human-readable output: the CLI table and the alert text pushed to a phone.
import { chartOf } from "./charts/settings.ts";
import type { MarketRegime } from "./regime.ts";
import { replayLine, type ReplaySummary } from "./replay.ts";
import summary from "./replay-summary.json" with { type: "json" };
import type { Timeframe } from "./timeframe.ts";
import type { Idea, Report } from "./types.ts";

/** What the checked-in replay summary says about a setup (`bun run replay --write` regenerates the file). Counts and
 * rates, never a verdict. */
export const replayNote = (setup: Idea["setup"], s: ReplaySummary | null = summary as unknown as ReplaySummary, tf: Timeframe = "1h"): string => replayLine(setup, s, tf);

/** The regime block: one headline, one line per lead coin, the stance and the prop line. */
export function regimeLines(m: MarketRegime): string[] {
  const out = [`REGIME · ${m.label.replace("_", " ")}${m.zone && m.label === "range" ? ` (${m.zone})` : ""} · change risk ${m.changeRisk.score} ${m.changeRisk.band}${m.changeRisk.lean !== "none" ? `, lean ${m.changeRisk.lean}` : ""}`];
  for (const a of Object.values(m.assets)) out.push(`  ${a.summary}`);
  if (m.cycle) out.push(`  Cycle: Vector ${m.cycle.vectorState?.replace(/_/g, " ") ?? "n/a"}${m.cycle.wocPhase ? `, WoC ${m.cycle.wocPhase}` : ""}${m.cycle.htfPhase ? `, HTF ${m.cycle.htfPhase}` : ""}`);
  out.push(`  stance: ${m.stance.text}`, `  prop: ${m.prop}`);
  for (const d of m.changeRisk.drivers) out.push(`  · ${d}`);
  return out;
}

const px = (x: number) => (x >= 1000 ? x.toFixed(0) : x >= 100 ? x.toFixed(1) : x >= 1 ? x.toFixed(3) : x.toPrecision(4));
const pct = (x: number | null) => (x == null ? "  —  " : `${x >= 0 ? "+" : ""}${x.toFixed(1)}%`);
const z = (x: number | null) => (x == null ? " — " : `${x >= 0 ? "+" : ""}${x.toFixed(1)}`);

export function ideaLines(i: Idea): string[] {
  return [
    `${i.coin} ${i.side.toUpperCase()} · ${chartOf(i)} · ${i.setup.replace(/_/g, " ")} · R:R ${i.rr.toFixed(1)} · score ${i.score.toFixed(2)}${i.repeat ? " · repeat" : ""}`,
    `  entry ${px(i.entry)}  stop ${px(i.stop)}  ${i.exit === "owner" ? "first level" : "target"} ${px(i.target)}${i.exit === "owner" ? " (the exit is yours)" : ""}`,
    `  ${i.thesis}`,
    ...i.signals.map((s) => `  · ${s.text}`),
    `  invalid: ${i.invalidation}`,
    `  ${replayNote(i.setup, undefined, chartOf(i))}`,
    ...(i.regime ? [`  regime: ${i.regime.note}`] : []),
    ...(i.narratives ? [`  ${i.narratives.note}`] : []),
    ...(i.evidence ? [`  ${i.evidence}`] : i.volatility ? [`  volatility: ${i.volatility.note}`] : []),
  ];
}

export function renderReport(r: Report): string {
  const out: string[] = [];
  out.push(`perp-radar · ${r.generatedAt}`);
  out.push(`venues: ${Object.entries(r.venues).map(([k, v]) => `${k}=${v === "ok" ? "ok" : `✗ (${v})`}`).join("  ")}`);
  out.push("");
  out.push("coin      mark        4h      24h    ret24z  range z  fund APR  fund z  OI 4h   OI 24h  regime");
  for (const c of r.universe) {
    const f = r.features[c];
    if (!f) continue;
    out.push(
      [
        c.padEnd(8),
        px(f.mark).padStart(10),
        pct(f.ret4hPct).padStart(8),
        pct(f.ret24hPct).padStart(8),
        z(f.ret24hZ).padStart(8),
        z(f.rangeZ).padStart(8),
        `${f.fundingApr.toFixed(0)}%`.padStart(9),
        z(f.fundingZ).padStart(7),
        pct(f.oiChg4h == null ? null : f.oiChg4h * 100).padStart(7),
        pct(f.oiChg24h == null ? null : f.oiChg24h * 100).padStart(8),
        ` ${f.regime ?? "—"}`,
      ].join(" "),
    );
  }
  out.push("");
  if (r.regime) out.push(...regimeLines(r.regime), "");
  const vol = Object.values(r.volatility ?? {});
  if (vol.length) out.push("VOLATILITY (timing only, no side)", ...vol.map((v) => `  ${v.coin} ${v.note}`), "");
  if (r.ideas.length) {
    out.push(`IDEAS (${r.ideas.length})`);
    for (const i of r.ideas) out.push(...ideaLines(i), "");
  } else {
    out.push("No idea clears R:R and the thresholds right now.", "");
  }
  if (r.watch.length) {
    out.push("WATCH");
    for (const w of r.watch) out.push(`  ${w.coin} ${w.side} ${w.setup.replace(/_/g, " ")} · entry ${px(w.entry)} stop ${px(w.stop)} target ${px(w.target)} · ${w.why}`);
  }
  const hot = Object.entries(r.signals).filter(([, s]) => s.length);
  if (hot.length) {
    out.push("", "SIGNALS");
    for (const [c, s] of hot) for (const x of s) out.push(`  ${c}: ${x.text}`);
  }
  return out.join("\n");
}

/** One idea in a line (the signal queue's `idea` and `idea_below_bar` items, src/routine.ts scanItems): side, setup,
 * score, R:R, levels, its signals, the replay note, the regime and narrative notes. */
export function ideaAlert(i: Idea): string {
  return [
    `${i.coin} ${i.side.toUpperCase()} ${chartOf(i)} (${i.setup.replace(/_/g, " ")}) score ${i.score.toFixed(1)} R:R ${i.rr.toFixed(1)}`,
    `entry ${px(i.entry)} stop ${px(i.stop)} ${i.exit === "owner" ? "first level" : "target"} ${px(i.target)}`,
    i.signals.map((s) => s.text).join("; "),
    replayNote(i.setup, undefined, chartOf(i)),
    i.regime?.note,
    i.narratives?.note,
    i.evidence ?? i.volatility?.note,
  ]
    .filter(Boolean)
    .join(" · ");
}
