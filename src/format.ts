// Human-readable output: the CLI table and the alert text pushed to a phone.
import type { Idea, Report } from "./types.ts";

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

/** The push text: fresh ideas only. Null when there is nothing new to say. */
export function alertText(r: Report): { title: string; body: string } | null {
  const fresh = r.ideas.filter((i) => !i.repeat);
  if (!fresh.length) return null;
  const title = `perp-radar: ${fresh.map((i) => `${i.coin} ${i.side}`).join(", ")}`;
  const body = fresh
    .map((i) => `${i.coin} ${i.side.toUpperCase()} (${i.setup.replace(/_/g, " ")}) R:R ${i.rr.toFixed(1)}\nentry ${px(i.entry)} · stop ${px(i.stop)} · target ${px(i.target)}\n${i.signals.map((s) => s.text).join("; ")}`)
    .join("\n\n");
  return { title, body };
}
