// Where the eval dataset lives, on the journal's Kv (Upstash Redis on the desk, a JSON file locally):
//   eval:series:<ASSET>   one EvalSeries per asset: daily columns on one calendar from t0 (about 25 KB a year)
//   eval:view             the last EvalView the refresh computed (what GET /api/eval serves by default)
//   eval:refreshed        { day, at, notes } of the last refresh, so the scan's cron refreshes once per UTC day
import type { Kv } from "../journal/store.ts";
import type { Row } from "../cycle/indicators.ts";
import { DAY, type Col } from "./collect.ts";
import { buildPanel, type EvalPanel } from "./core/panel.ts";

export const EVAL_KEYS = {
  series: (asset: string) => `eval:series:${asset.toUpperCase()}`,
  view: "eval:view",
  refreshed: "eval:refreshed",
} as const;

export const COLS: readonly Col[] = ["price", "iv", "funding", "fng", "mvrv", "sth"];

export interface EvalSeries {
  asset: string;
  /** UTC day start of index 0. */
  t0: number;
  cols: Record<Col, Array<number | null>>;
  /** Last day each column was fetched for (ms), so the next refresh only asks for what is new. */
  through: Partial<Record<Col, number>>;
}

export interface Refreshed {
  day: string;
  at: string;
  notes: string[];
}

export function emptySeries(asset: string, t0: number): EvalSeries {
  return { asset: asset.toUpperCase(), t0, cols: Object.fromEntries(COLS.map((c) => [c, []])) as unknown as EvalSeries["cols"], through: {} };
}

/** Days in the series (the longest column). */
export const lengthOf = (s: EvalSeries) => Math.max(0, ...COLS.map((c) => s.cols[c].length));

/** Writes rows into a column (last write wins), growing the calendar forward or backward as needed. */
export function upsert(s: EvalSeries, col: Col, rows: readonly Row[], round = 6): EvalSeries {
  if (!rows.length) return s;
  const first = Math.min(...rows.map((r) => r.t));
  if (first < s.t0) {
    const shift = Math.round((s.t0 - first) / DAY);
    for (const c of COLS) s.cols[c] = [...new Array<number | null>(shift).fill(null), ...s.cols[c]];
    s.t0 = first;
  }
  const arr = s.cols[col];
  const k = 10 ** round;
  for (const r of rows) {
    const i = Math.round((r.t - s.t0) / DAY);
    while (arr.length <= i) arr.push(null);
    arr[i] = Number.isFinite(r.v) ? Math.round(r.v * k) / k : null;
  }
  const last = Math.max(...rows.map((r) => r.t));
  s.through[col] = Math.max(s.through[col] ?? 0, last);
  return s;
}

/** The series as an eval panel; columns are padded to one length, null → NaN, leading days without a price dropped. */
export function panelOf(s: EvalSeries, variancePremium?: number): EvalPanel | null {
  const n = s.cols.price.length;
  if (n < 30) return null;
  const col = (c: Col) => Array.from({ length: n }, (_, i) => s.cols[c][i] ?? NaN);
  const price = col("price");
  const first = price.findIndex((x) => Number.isFinite(x));
  if (first < 0) return null;
  const cut = (x: number[]) => x.slice(first);
  const t = Array.from({ length: n - first }, (_, i) => s.t0 + (first + i) * DAY);
  return buildPanel({
    asset: s.asset,
    t,
    price: cut(price),
    iv: cut(col("iv")),
    funding: cut(col("funding")),
    fng: cut(col("fng")),
    mvrv: cut(col("mvrv")),
    sthRp: cut(col("sth")),
    variancePremium,
  });
}

export class EvalStore {
  constructor(readonly kv: Kv) {}
  async series(asset: string): Promise<EvalSeries | null> {
    const v = (await this.kv.get(EVAL_KEYS.series(asset))) as EvalSeries | null;
    return v && typeof v === "object" && typeof v.t0 === "number" && v.cols ? v : null;
  }
  setSeries(s: EvalSeries): Promise<void> {
    return this.kv.set(EVAL_KEYS.series(s.asset), s);
  }
  async view<T>(): Promise<T | null> {
    return ((await this.kv.get(EVAL_KEYS.view)) as T | null) ?? null;
  }
  setView(v: unknown): Promise<void> {
    return this.kv.set(EVAL_KEYS.view, v);
  }
  async refreshed(): Promise<Refreshed | null> {
    return ((await this.kv.get(EVAL_KEYS.refreshed)) as Refreshed | null) ?? null;
  }
  setRefreshed(r: Refreshed): Promise<void> {
    return this.kv.set(EVAL_KEYS.refreshed, r);
  }
}
