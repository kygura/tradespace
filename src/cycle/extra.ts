// What the Regime page's board reads beside the cycle read's own inputs (src/cycle/sources.ts): more CoinMetrics
// metrics, Bitview's cost basis and profit series, FRED, Fear & Greed and Hyperliquid daily closes. All keyless, once a
// day, and none of it from bitcoin-data, whose quota is small. Each source fails on its own and is named in `errors`.
import { fngHistory, hlDaily } from "../eval/collect.ts";
import { getJson, settle, type Fetch } from "../http.ts";
import { fetchFredDirect, fredFeedUrl, parseFredCsv, type Point } from "../macro.ts";
import { bitviewBulk, CM_URL } from "../chain/sources.ts";
import { hlContexts } from "../sources/hyperliquid.ts";
import { DAY, type Row } from "./indicators.ts";
import { finite, toRows, type SeriesMap } from "./sources.ts";

export type Extra = { series: SeriesMap; /** Daily closes of the largest coins after Bitcoin. */ alts: Row[][]; errors: string[] };

/** BlkCnt dates the halvings; the rest feed the Compass and the key levels. */
export const CM_EXTRA = ["CapMVRVCur", "SplyExNtv", "FlowInExNtv", "AdrActCnt", "TxCnt", "FeeTotNtv", "HashRate", "BlkCnt"] as const;
export const BV_EXTRA = ["lth_realized_price", "supply_in_profit", "supply", "nupl"] as const;
export const FRED_EXTRA = ["DTWEXBGS", "DGS10", "DGS2", "DFEDTARU", "T10Y2Y", "SP500"] as const;
/** Four years of percentile window, the year drawn, a year's average before that, and room. */
const DAYS = 2400;
/** How many coins the rotation read counts, the largest by open interest. */
export const ALTS = 12;
const ALT_DAYS = 80;
const FRED_TIMEOUT_MS = 35_000;

export function parseCmExtra(json: unknown): SeriesMap {
  const data = (json as { data?: unknown } | null)?.data;
  if (!Array.isArray(data)) throw new Error("unexpected answer");
  const pairs: Record<string, [number, number][]> = {};
  for (const r of data as Array<Record<string, unknown>>) {
    const t = typeof r?.time === "string" ? Date.parse(r.time) : NaN;
    if (!Number.isFinite(t)) continue;
    for (const m of CM_EXTRA) {
      const v = finite(r[m]);
      if (v != null) (pairs[m] ??= []).push([t, v]);
    }
  }
  return Object.fromEntries(Object.entries(pairs).map(([k, v]) => [k, toRows(v)]));
}

/** Through the feed where one is set (src/macro.ts), without touching that module's last-good copies. */
async function fred(f: Fetch, id: string, now: number, env: Record<string, string | undefined>): Promise<Row[]> {
  const cosd = new Date(now - DAYS * DAY).toISOString().slice(0, 10);
  const feed = fredFeedUrl(env);
  let points: Point[];
  if (feed) {
    const res = await f(`${feed}${feed.includes("?") ? "&" : "?"}id=${id}&cosd=${cosd}`, { signal: AbortSignal.timeout(FRED_TIMEOUT_MS) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    points = parseFredCsv(await res.text(), id);
  } else points = await fetchFredDirect(f, id, cosd);
  if (!points.length) throw new Error("no rows");
  return toRows(points.map((p): [number, number] => [Date.parse(`${p.date}T00:00:00Z`), p.value]));
}

/** Never throws. */
export async function fetchExtra(f: Fetch, env: Record<string, string | undefined>, now: number): Promise<Extra> {
  const out: Extra = { series: {}, alts: [], errors: [] };
  const read = async (name: string, get: () => Promise<void>) => {
    const r = await settle(get());
    if (!r.ok) out.errors.push(`${name}: ${r.error}`);
  };
  await Promise.all([
    read("CoinMetrics", async () => {
      const url = `${CM_URL}?assets=btc&frequency=1d&page_size=10000&metrics=${CM_EXTRA.join(",")}`;
      Object.assign(out.series, parseCmExtra(await getJson<unknown>(url, {}, f)));
    }),
    read("Bitview", async () => void Object.assign(out.series, await bitviewBulk(BV_EXTRA, "day1", DAYS, f))),
    read("Fear and Greed", async () => void (out.series.fearGreed = await fngHistory(DAYS, f))),
    // One at a time: FRED refuses bursts.
    (async () => {
      for (const id of FRED_EXTRA) await read(`FRED ${id}`, async () => void (out.series[id] = await fred(f, id, now, env)));
    })(),
    read("Hyperliquid", async () => {
      const top = (await hlContexts(f)).filter((c) => c.coin !== "BTC").sort((a, b) => b.oi * b.mark - a.oi * a.mark).slice(0, ALTS);
      // One at a time: the same address also reads for the desk.
      for (const c of top) {
        const rows = await hlDaily(c.coin, now - ALT_DAYS * DAY, now, f);
        if (rows.length) out.alts.push(rows);
      }
    }),
  ]);
  return out;
}
