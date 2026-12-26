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

/** Contexts for the main perps, or for one HIP-3 dex ("xyz"): its markets come back named "xyz:NVDA". */
export async function hlContexts(fetchFn?: Fetch, dex = ""): Promise<HlCtx[]> {
  const [meta, ctxs] = await postJson<MetaAndCtxs>(hlUrl(), dex ? { type: "metaAndAssetCtxs", dex } : { type: "metaAndAssetCtxs" }, fetchFn);
  const out: HlCtx[] = [];
  meta.universe.forEach((u, i) => {
    const c = ctxs[i];
    if (!c || u.isDelisted) return;
    const mark = Number(c.markPx);
    if (!(mark > 0)) return;
    out.push({
      // HIP-3 universes already carry the prefix; add it if one ever doesn't, so names are always unique.
      coin: dex && !u.name.includes(":") ? `${dex}:${u.name}` : u.name,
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

/** The visible book, best price first on each side (Hyperliquid shows 20 levels). */
export async function hlBook(coin: string, fetchFn?: Fetch): Promise<{ bids: Array<{ px: number; sz: number }>; asks: Array<{ px: number; sz: number }> }> {
  const r = await postJson<{ levels?: Array<Array<{ px: string; sz: string }>> } | null>(hlUrl(), { type: "l2Book", coin }, fetchFn);
  const side = (i: number) => (r?.levels?.[i] ?? []).map((l) => ({ px: Number(l.px), sz: Number(l.sz) })).filter((l) => l.px > 0 && l.sz > 0);
  return { bids: side(0), asks: side(1) };
}

/** Hourly funding settlements over the last `hours`, oldest first: the rate and the premium it settled on. */
export async function hlFundingRows(coin: string, hours: number, fetchFn?: Fetch, now = Date.now()): Promise<Array<{ rate: number; premium: number }>> {
  const rows = await postJson<Array<{ fundingRate: string; premium?: string; time: number }>>(hlUrl(), { type: "fundingHistory", coin, startTime: now - hours * 3_600_000 }, fetchFn);
  return rows.sort((a, b) => a.time - b.time).map((r) => ({ rate: Number(r.fundingRate), premium: Number(r.premium) })).filter((r) => Number.isFinite(r.rate));
}

/** Hourly funding rates over the last `hours`, oldest first. */
export async function hlFundingHistory(coin: string, hours: number, fetchFn?: Fetch, now = Date.now()): Promise<number[]> {
  return (await hlFundingRows(coin, hours, fetchFn, now)).map((r) => r.rate);
}

/** One fundingHistory page from `start` (ms), oldest first: Hyperliquid answers at most 500 rows a call, so `full`
 * means more may follow from the last row on. */
export async function hlFundingPage(coin: string, start: number, fetchFn?: Fetch): Promise<{ rows: Array<{ t: number; r: number }>; full: boolean }> {
  const rows = await postJson<Array<{ fundingRate: string; time: number }>>(hlUrl(), { type: "fundingHistory", coin, startTime: start }, fetchFn);
  const list = Array.isArray(rows) ? rows : [];
  return { rows: list.map((x) => ({ t: x.time, r: Number(x.fundingRate) })).filter((x) => Number.isFinite(x.r)).sort((a, b) => a.t - b.t), full: list.length >= 500 };
}

/** The markets of a dex ("" the main perps) at their open-interest cap, named as hlContexts names them. */
export async function hlAtOiCap(fetchFn?: Fetch, dex = ""): Promise<string[]> {
  const names = await postJson<unknown>(hlUrl(), dex ? { type: "perpsAtOpenInterestCap", dex } : { type: "perpsAtOpenInterestCap" }, fetchFn);
  return (Array.isArray(names) ? names : []).filter((n): n is string => typeof n === "string").map((n) => (dex && !n.includes(":") ? `${dex}:${n}` : n));
}

/** Mid prices for every perp, right now. The executor re-reads these just before it sends an order. */
export async function hlMids(fetchFn?: Fetch): Promise<Record<string, number>> {
  const raw = await postJson<Record<string, string>>(hlUrl(), { type: "allMids" }, fetchFn);
  return Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, Number(v)]).filter(([, v]) => Number.isFinite(v as number) && (v as number) > 0));
}
