// Snapshot files (`bun run eval snapshot`): every panel on one shared calendar, so a research run sees the same days.
import { buildPanel, EVAL_ASSETS, medianRatio, realizedVol, type EvalPanel } from "./core/panel.ts";

export type Snapshot = Record<string, Array<number | null> | string[]>;

export function panelsFromSnapshot(snap: Snapshot, assets: readonly string[] = EVAL_ASSETS): EvalPanel[] {
  const t = (snap.t as string[]).map((d) => Date.parse(`${d}T00:00:00Z`));
  const col = (k: string) => (snap[k] as Array<number | null> | undefined)?.map((v) => (v === null || v === undefined ? NaN : Number(v)));
  let vp: number | undefined;
  const out: EvalPanel[] = [];
  const order = [...assets].sort((a, b) => (a === "BTC" ? -1 : b === "BTC" ? 1 : 0));
  for (const asset of order) {
    const a = asset.toLowerCase();
    const panel = buildPanel({
      asset,
      t,
      price: col(a) ?? [],
      iv: col(`${a}_dvol`),
      funding: col(`${a}_fund`),
      fng: col("fng"),
      mvrv: col(`${a}_mvrv`),
      sthRp: col(`${a}_sth_rp`),
      variancePremium: vp,
    });
    if (asset === "BTC") vp = medianRatio(panel.iv, realizedVol(panel.price)) ?? undefined;
    const first = panel.price.findIndex((x) => Number.isFinite(x));
    out.push(first > 0 ? sliceFrom(panel, first) : panel);
  }
  return assets.map((a) => out.find((p) => p.asset === a.toUpperCase())!);
}

function sliceFrom(p: EvalPanel, i: number): EvalPanel {
  return { ...p, t: p.t.slice(i), price: p.price.slice(i), iv: p.iv.slice(i), funding: p.funding.slice(i), fng: p.fng.slice(i), mvrv: p.mvrv.slice(i), sthRp: p.sthRp.slice(i) };
}

/** A snapshot of panels (the inverse of panelsFromSnapshot, on one shared calendar). */
export function snapshotOf(panels: readonly EvalPanel[]): Snapshot {
  const days = [...new Set(panels.flatMap((p) => p.t))].sort((a, b) => a - b);
  const idx = new Map(days.map((d, i) => [d, i]));
  const snap: Snapshot = { t: days.map((d) => new Date(d).toISOString().slice(0, 10)) };
  const put = (k: string, p: EvalPanel, xs: number[]) => {
    const col: Array<number | null> = new Array(days.length).fill(null);
    p.t.forEach((d, i) => {
      const v = xs[i]!;
      if (Number.isFinite(v)) col[idx.get(d)!] = v;
    });
    snap[k] = col;
  };
  for (const p of panels) {
    const a = p.asset.toLowerCase();
    put(a, p, p.price);
    // A mixed column is written whole (stand-in days included) so it reloads with the same values.
    if (p.ivSource !== "realized") put(`${a}_dvol`, p, p.iv);
    put(`${a}_fund`, p, p.funding);
    put(`${a}_mvrv`, p, p.mvrv);
    if (p.sthSource !== "proxy") put(`${a}_sth_rp`, p, p.sthRp);
    put("fng", p, p.fng);
  }
  return snap;
}
