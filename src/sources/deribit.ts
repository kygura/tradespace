// Deribit public endpoints that answer from US addresses. DVOL is Deribit's 30-day implied volatility index.
import { getJson, type Fetch } from "../http.ts";

const BASE = "https://www.deribit.com/api/v2/public";
const H = 3_600_000;

/** DVOL now and its change over the last 24h, from hourly closes ([t, o, h, l, c] rows). Null when Deribit has none. */
export async function deribitDvol(coin: string, now: number, fetchFn?: Fetch): Promise<{ now: number; chg24h: number | null } | null> {
  const j = await getJson<{ result?: { data?: Array<[number, number, number, number, number]> } }>(
    `${BASE}/get_volatility_index_data?currency=${coin}&resolution=3600&start_timestamp=${now - 26 * H}&end_timestamp=${now}`,
    {},
    fetchFn,
  );
  return dvolRead(j.result?.data ?? []);
}

/** Pure: the last close, and its change against the close nearest 24h before it. */
export function dvolRead(rows: Array<[number, number, number, number, number]>): { now: number; chg24h: number | null } | null {
  const d = rows.filter((r) => Number.isFinite(r[4])).sort((a, b) => a[0] - b[0]);
  const last = d.at(-1);
  if (!last) return null;
  const then = [...d].reverse().find((r) => r[0] <= last[0] - 24 * H) ?? (d.length > 1 && last[0] - d[0]![0] >= 20 * H ? d[0] : undefined);
  return { now: last[4], chg24h: then ? Math.round((last[4] - then[4]) * 100) / 100 : null };
}

/** DVOL's daily closes over the last `days`, oldest first; the last row is today's, still open, so its value is now's. */
export async function deribitDvolDays(coin: string, now: number, days: number, fetchFn?: Fetch): Promise<Array<{ t: number; v: number }>> {
  const j = await getJson<{ result?: { data?: Array<[number, number, number, number, number]> } }>(
    `${BASE}/get_volatility_index_data?currency=${coin}&resolution=1D&start_timestamp=${now - days * 24 * H}&end_timestamp=${now}`,
    {},
    fetchFn,
  );
  return (j.result?.data ?? []).filter((r) => r[4] > 0).map((r) => ({ t: r[0], v: r[4] })).sort((a, b) => a.t - b.t);
}
