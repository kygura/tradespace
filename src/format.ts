// Human-readable output: the CLI table and the alert text pushed to a phone.
import type { MarketRegime } from "./regime.ts";
import { replayLine, type ReplaySummary } from "./replay.ts";
import summary from "./replay-summary.json" with { type: "json" };
import type { Idea, Report } from "./types.ts";

/** What the checked-in replay summary says about a setup (`bun run replay --write` regenerates the file). Counts and
 * rates, never a verdict. */
export const replayNote = (setup: Idea["setup"], s: ReplaySummary | null = summary as unknown as ReplaySummary): string => replayLine(setup, s);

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
    `${i.coin} ${i.side.toUpperCase()} · ${i.setup.replace(/_/g, " ")} · R:R ${i.rr.toFixed(1)} · score ${i.score.toFixed(2)}${i.repeat ? " · repeat" : ""}`,
    `  entry ${px(i.entry)}  stop ${px(i.stop)}  target ${px(i.target)}`,
    `  ${i.thesis}`,
    ...i.signals.map((s) => `  · ${s.text}`),
    `  invalid: ${i.invalidation}`,
    `  ${replayNote(i.setup)}`,
    ...(i.regime ? [`  regime: ${i.regime.note}`] : []),
    ...(i.narratives ? [`  ${i.narratives.note}`] : []),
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

/** The push text: fresh ideas only, less `covered` (ideas a sent routine wake carries, src/routine.ts routineCovered).
 * Null when there is nothing new to say. */
export function alertText(r: Report, covered: ReadonlySet<Idea> = new Set()): { title: string; body: string } | null {
  const fresh = r.ideas.filter((i) => !i.repeat && !covered.has(i));
  if (!fresh.length) return null;
  const title = `perp-radar: ${fresh.map((i) => `${i.coin} ${i.side}`).join(", ")}`;
  const body = fresh
    .map((i) => `${i.coin} ${i.side.toUpperCase()} (${i.setup.replace(/_/g, " ")}) R:R ${i.rr.toFixed(1)}\nentry ${px(i.entry)} · stop ${px(i.stop)} · target ${px(i.target)}\n${i.signals.map((s) => s.text).join("; ")}\n${replayNote(i.setup)}${i.regime ? `\n${i.regime.note}` : ""}${i.narratives ? `\n${i.narratives.note}` : ""}`)
    .join("\n\n") + (r.regime ? `\n\nRegime: ${r.regime.label.replace("_", " ")}${r.regime.zone && r.regime.label === "range" ? ` (${r.regime.zone})` : ""}, change risk ${r.regime.changeRisk.score}` : "");
  return { title, body };
}
