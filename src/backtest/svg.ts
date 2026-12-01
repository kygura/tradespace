// A small dependency-free SVG line chart for backtest reports: daily x axis, shared y axis, shaded date bands.

export interface LineSeries {
  name: string;
  color: string;
  values: (number | null)[]; // one per date; null leaves a gap
  dash?: string;
  width?: number;
}

export interface ChartSpec {
  title: string;
  dates: string[];
  series: LineSeries[];
  yFormat?: (v: number) => string;
  yMin?: number;
  yMax?: number;
  bands?: { from: string; to: string; color: string; label: string }[];
  hlines?: { y: number; color: string; label: string }[];
  width?: number;
  height?: number;
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function niceStep(range: number, target: number): number {
  const raw = range / target;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const n = raw / mag;
  return (n < 1.5 ? 1 : n < 3 ? 2 : n < 7 ? 5 : 10) * mag;
}

export function lineChart(spec: ChartSpec): string {
  const W = spec.width ?? 960;
  const H = spec.height ?? 420;
  const m = { l: 78, r: 16, t: 40, b: 64 };
  const pw = W - m.l - m.r;
  const ph = H - m.t - m.b;
  const all = spec.series.flatMap((s) => s.values.filter((v): v is number => v !== null && Number.isFinite(v)));
  for (const h of spec.hlines ?? []) all.push(h.y);
  let lo = spec.yMin ?? Math.min(...all);
  let hi = spec.yMax ?? Math.max(...all);
  if (hi === lo) hi = lo + 1;
  const step = niceStep(hi - lo, 6);
  lo = spec.yMin ?? Math.floor(lo / step) * step;
  hi = spec.yMax ?? Math.ceil(hi / step) * step;
  const n = spec.dates.length;
  const x = (i: number) => m.l + (n <= 1 ? 0 : (i / (n - 1)) * pw);
  const y = (v: number) => m.t + ph - ((Math.min(hi, Math.max(lo, v)) - lo) / (hi - lo)) * ph;
  const fmt = spec.yFormat ?? ((v: number) => v.toLocaleString("en-US"));
  const idx = (d: string) => {
    const i = spec.dates.findIndex((x) => x >= d);
    return i < 0 ? n - 1 : i;
  };

  const out: string[] = [];
  out.push(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="12">`);
  out.push(`<rect width="${W}" height="${H}" fill="#ffffff"/>`);
  out.push(`<text x="${m.l}" y="22" font-size="15" font-weight="600" fill="#1f2328">${esc(spec.title)}</text>`);
  for (const b of spec.bands ?? []) {
    const x0 = x(idx(b.from));
    const x1 = x(idx(b.to));
    out.push(`<rect x="${x0}" y="${m.t}" width="${Math.max(1, x1 - x0)}" height="${ph}" fill="${b.color}" opacity="0.10"/>`);
    out.push(`<text x="${x0 + 4}" y="${m.t + 14}" fill="${b.color}" font-size="11">${esc(b.label)}</text>`);
  }
  for (let v = lo; v <= hi + step / 2; v += step) {
    out.push(`<line x1="${m.l}" x2="${m.l + pw}" y1="${y(v)}" y2="${y(v)}" stroke="#d0d7de" stroke-width="0.6"/>`);
    out.push(`<text x="${m.l - 6}" y="${y(v) + 4}" text-anchor="end" fill="#57606a">${esc(fmt(v))}</text>`);
  }
  let lastMonth = "";
  spec.dates.forEach((d, i) => {
    const mo = d.slice(0, 7);
    if (mo !== lastMonth) {
      lastMonth = mo;
      out.push(`<line x1="${x(i)}" x2="${x(i)}" y1="${m.t + ph}" y2="${m.t + ph + 4}" stroke="#57606a"/>`);
      out.push(`<text x="${x(i) + 2}" y="${m.t + ph + 16}" fill="#57606a">${new Date(d + "T00:00:00Z").toLocaleString("en-US", { month: "short", timeZone: "UTC" })}</text>`);
    }
  });
  for (const h of spec.hlines ?? []) {
    out.push(`<line x1="${m.l}" x2="${m.l + pw}" y1="${y(h.y)}" y2="${y(h.y)}" stroke="${h.color}" stroke-dasharray="5 4"/>`);
    out.push(`<text x="${m.l + pw - 4}" y="${y(h.y) - 4}" text-anchor="end" fill="${h.color}" font-size="11">${esc(h.label)}</text>`);
  }
  for (const s of spec.series) {
    let d = "";
    let pen = false;
    s.values.forEach((v, i) => {
      if (v === null || !Number.isFinite(v)) {
        pen = false;
        return;
      }
      d += `${pen ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)}`;
      pen = true;
    });
    out.push(`<path d="${d}" fill="none" stroke="${s.color}" stroke-width="${s.width ?? 1.6}"${s.dash ? ` stroke-dasharray="${s.dash}"` : ""}/>`);
  }
  // Legend under the plot.
  let lx = m.l;
  const ly = H - 18;
  for (const s of spec.series) {
    out.push(`<line x1="${lx}" x2="${lx + 18}" y1="${ly - 4}" y2="${ly - 4}" stroke="${s.color}" stroke-width="2.4"${s.dash ? ` stroke-dasharray="${s.dash}"` : ""}/>`);
    out.push(`<text x="${lx + 22}" y="${ly}" fill="#1f2328">${esc(s.name)}</text>`);
    lx += 30 + s.name.length * 6.6;
  }
  out.push(`</svg>`);
  return out.join("\n");
}
