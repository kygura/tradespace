// Hyperliquid public info API (no auth). Same calls hypertrade's hl-client.ts makes.
import { postJson, type Fetch } from "../http.ts";
import type { Bar, HlCtx } from "../types.ts";

export function hlUrl(env: Record<string, string | undefined> = (globalThis as any).process?.env ?? {}): string {
  const base = env.HL_API_URL?.trim();
  return base ? `${base.replace(/\/+$/, "")}/info` : "https://api.hyperliquid.xyz/info";
}

type MetaAndCtxs = [
  { universe: Array<{ name: string; maxLeverage: number; szDecimals?: number; isDelisted?: boolean }> },
  Array<{ markPx: string; oraclePx: string; funding: string; openInterest: string; dayNtlVlm: string; prevDayPx: string }>,
];

export async function hlContexts(fetchFn?: Fetch): Promise<HlCtx[]> {
  const [meta, ctxs] = await postJson<MetaAndCtxs>(hlUrl(), { type: "metaAndAssetCtxs" }, fetchFn);
  const out: HlCtx[] = [];
  meta.universe.forEach((u, i) => {
    const c = ctxs[i];
    if (!c || u.isDelisted) return;
    const mark = Number(c.markPx);
    if (!(mark > 0)) return;
    out.push({
      coin: u.name,
      mark,
      oracle: Number(c.oraclePx),
      funding: Number(c.funding),
      oi: Number(c.openInterest),
      dayNtlVlm: Number(c.dayNtlVlm),
      prevDayPx: Number(c.prevDayPx),
      maxLeverage: u.maxLeverage,
      szDecimals: u.szDecimals,
    });
  });
  return out;
}

export async function hlCandles(coin: string, interval: string, hours: number, fetchFn?: Fetch, now = Date.now()): Promise<Bar[]> {
  const rows = await postJson<Array<{ t: number; o: string; h: string; l: string; c: string; v: string }>>(
    hlUrl(),
    { type: "candleSnapshot", req: { coin, interval, startTime: now - hours * 3_600_000, endTime: now } },
    fetchFn,
  );
  return rows.map((r) => ({ t: r.t, o: +r.o, h: +r.h, l: +r.l, c: +r.c, v: +r.v })).sort((a, b) => a.t - b.t);
}

/** Hourly funding rates over the last `hours`, oldest first. */
export async function hlFundingHistory(coin: string, hours: number, fetchFn?: Fetch, now = Date.now()): Promise<number[]> {
  const rows = await postJson<Array<{ fundingRate: string; time: number }>>(hlUrl(), { type: "fundingHistory", coin, startTime: now - hours * 3_600_000 }, fetchFn);
  return rows.sort((a, b) => a.time - b.time).map((r) => Number(r.fundingRate)).filter(Number.isFinite);
}

/** Mid prices for every perp, right now. The executor re-reads these just before it sends an order. */
export async function hlMids(fetchFn?: Fetch): Promise<Record<string, number>> {
  const raw = await postJson<Record<string, string>>(hlUrl(), { type: "allMids" }, fetchFn);
  return Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, Number(v)]).filter(([, v]) => Number.isFinite(v as number) && (v as number) > 0));
}
