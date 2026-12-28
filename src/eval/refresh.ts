// Keeps the eval dataset fresh (docs/eval.md §2). The scan's schedule calls maybeRefreshEval after each scan; it runs
// once per UTC day and asks each source only for the days it does not have yet. A
// source that fails is a note: the rest still refresh. `bun run eval backfill` does the first full pull.
import { settle, type Fetch } from "../http.ts";
import type { Kv } from "../journal/store.ts";
import type { Row } from "../cycle/indicators.ts";
import { cmHistory, DAY, dayOf, dvolHistory, fngHistory, hlDaily, hlDailyFunding, sthHistory, type Col } from "./collect.ts";
import { EVAL_ASSETS } from "./core/panel.ts";
import { loadPanels } from "./service.ts";
import { emptySeries, EvalStore, upsert, type EvalSeries } from "./store.ts";

type Env = Record<string, string | undefined>;

/** Where a full backfill starts (Fear & Greed begins in 2018; DVOL in 2021; Hyperliquid funding in 2023). */
export const EVAL_START = Date.UTC(2018, 0, 1);
/** How far back a column with nothing stored starts on a scheduled run (a full pull is the CLI's job). */
export const FIRST_RUN_DAYS = 420;
/** Re-read this many days before the last one stored, so late revisions land. */
const OVERLAP_DAYS = 3;
const STH_EVERY_DAYS = 7;

export interface RefreshOptions {
  env?: Env;
  kv: Kv;
  fetch?: Fetch;
  now?: number;
  /** Pull everything from EVAL_START (the CLI's backfill). */
  full?: boolean;
  assets?: readonly string[];
}

export interface RefreshResult {
  status: "done" | "skipped";
  notes: string[];
  days?: Record<string, number>;
}

export async function refreshEval(o: RefreshOptions): Promise<RefreshResult> {
  const f = o.fetch ?? fetch;
  const now = o.now ?? Date.now();
  const store = new EvalStore(o.kv);
  const assets = (o.assets ?? EVAL_ASSETS).map((a) => a.toUpperCase());
  const notes: string[] = [];
  const startOf = (s: EvalSeries, col: Col) => {
    const t = s.through[col];
    if (t && !o.full) return t - OVERLAP_DAYS * DAY;
    return o.full ? EVAL_START : now - FIRST_RUN_DAYS * DAY;
  };
  const series = new Map<string, EvalSeries>();
  for (const a of assets) series.set(a, (await store.series(a)) ?? emptySeries(a, dayOf(now - FIRST_RUN_DAYS * DAY)));

  const put = (a: string, col: Col, r: { ok: true; value: Row[] } | { ok: false; error: string }) => {
    if (!r.ok) notes.push(`${a} ${col}: ${r.error}`);
    else upsert(series.get(a)!, col, r.value);
  };

  // Fear & Greed is market-wide: one call, written to every asset.
  const fngFrom = Math.min(...assets.map((a) => startOf(series.get(a)!, "fng")));
  const fng = await settle(fngHistory(o.full ? 0 : Math.ceil((now - fngFrom) / DAY) + 1, f));
  for (const a of assets) put(a, "fng", fng);

  for (const a of assets) {
    const s = series.get(a)!;
    if (a === "BTC" || a === "ETH") {
      const cm = await settle(cmHistory(a, Math.min(startOf(s, "price"), startOf(s, "mvrv")), f));
      if (cm.ok) {
        upsert(s, "price", cm.value.price);
        upsert(s, "mvrv", cm.value.mvrv);
      } else notes.push(`${a} price: ${cm.error}`);
      put(a, "iv", await settle(dvolHistory(a, Math.max(startOf(s, "iv"), Date.UTC(2021, 2, 24)), now, f)));
    } else put(a, "price", await settle(hlDaily(a, startOf(s, "price"), now, f)));
    const fundingFrom = Math.max(startOf(s, "funding"), Date.UTC(2023, 4, 1));
    put(a, "funding", await settle(hlDailyFunding(a, fundingFrom, now, f, o.full ? 80 : 8)));
    if (a === "BTC" && (!s.through.sth || now - s.through.sth > STH_EVERY_DAYS * DAY)) put(a, "sth", await settle(sthHistory(f, o.env?.BGEOMETRICS_TOKEN?.trim() || undefined)));
    await store.setSeries(s);
  }

  const { panels, notes: loadNotes } = await loadPanels(store, assets);
  notes.push(...loadNotes);
  // The view is worked out when it is read; the copy older versions kept went stale within a day.
  await o.kv.del("eval:view");
  await store.setRefreshed({ day: new Date(now).toISOString().slice(0, 10), at: new Date(now).toISOString(), notes });
  return { status: "done", notes, days: Object.fromEntries(panels.map((p) => [p.asset, p.t.length])) };
}

/** The scheduled entry: at most once per UTC day. */
export async function maybeRefreshEval(o: RefreshOptions): Promise<RefreshResult> {
  const now = o.now ?? Date.now();
  const last = await new EvalStore(o.kv).refreshed().catch(() => null);
  if (last?.day === new Date(now).toISOString().slice(0, 10)) return { status: "skipped", notes: [`refreshed today at ${last.at}`] };
  return refreshEval(o);
}
