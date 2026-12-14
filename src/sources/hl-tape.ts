// A live snapshot of a few markets from Hyperliquid's public info API: price, 24h change, funding and open interest.
// Served keyless at GET /api/public/tape for the Live Trading Read page's Refresh button (public market data only).
import { postJson, type Fetch } from "../http.ts";
import { hlContexts, hlUrl } from "./hyperliquid.ts";
import type { HlCtx } from "../types.ts";

export const TAPE_DEFAULT = ["BTC", "ETH", "SOL", "HYPE", "ZEC", "SP500", "XYZ100", "NVDA", "ANT"];
/** Other names a market goes by on a HIP-3 dex. */
const ALIASES: Record<string, string[]> = { ANT: ["ANTHROPIC"], SP500: ["SPX", "US500"], XYZ100: ["NDX", "NAS100"] };

export interface TapeRow {
  sym: string;
  /** Hyperliquid's own name, e.g. "BTC" or "xyz:NVDA". */
  market: string;
  price: number;
  /** % against the price 24h ago. */
  chg24h: number | null;
  /** Percent per 8h (Hyperliquid quotes an hourly rate; this is it times 8, in percent). */
  funding8h: number | null;
  /** Open interest on Hyperliquid in $M (contracts times mark). */
  oiUsdM: number | null;
  /** 24h notional volume on Hyperliquid in $M. */
  volUsdM: number | null;
}
export interface Tape { src: "Hyperliquid"; url: string; at: string; rows: TapeRow[]; missing: string[]; dexes: string[] }

const fin = (n: number) => Number.isFinite(n);
const round = (n: number, d: number) => (fin(n) ? Math.round(n * 10 ** d) / 10 ** d : null);

export function tapeRow(sym: string, c: HlCtx): TapeRow {
  const chg = c.prevDayPx > 0 ? ((c.mark - c.prevDayPx) / c.prevDayPx) * 100 : NaN;
  return {
    sym,
    market: c.coin,
    price: c.mark,
    chg24h: round(chg, 3),
    funding8h: round(c.funding * 8 * 100, 5),
    oiUsdM: round((c.oi * c.mark) / 1e6, 2),
    volUsdM: round(c.dayNtlVlm / 1e6, 2),
  };
}

/** Find each symbol: the main perps by exact name first, then any dex's "<dex>:<name>" (aliases included). */
export function pickTape(syms: string[], ctxs: HlCtx[]): { rows: TapeRow[]; missing: string[] } {
  const byName = new Map(ctxs.map((c) => [c.coin.toUpperCase(), c]));
  const rows: TapeRow[] = [];
  const missing: string[] = [];
  for (const sym of syms) {
    const names = [sym, ...(ALIASES[sym] ?? [])].map((n) => n.toUpperCase());
    let hit = byName.get(sym.toUpperCase());
    if (!hit) {
      // The deepest market wins when several dexes list the same name.
      const cands = ctxs.filter((c) => c.coin.includes(":") && names.includes((c.coin.split(":")[1] ?? "").toUpperCase()));
      hit = cands.sort((a, b) => b.oi * b.mark - a.oi * a.mark)[0];
    }
    if (hit) rows.push(tapeRow(sym, hit));
    else missing.push(sym);
  }
  return { rows, missing };
}

/** The HIP-3 dex names Hyperliquid lists (the main dex comes back as null and is left out). */
export async function hlDexes(fetchFn?: Fetch): Promise<string[]> {
  const raw = await postJson<unknown>(hlUrl(), { type: "perpDexs" }, fetchFn);
  return (Array.isArray(raw) ? raw : []).map((d) => (d && typeof d === "object" ? (d as { name?: unknown }).name : null)).filter((n): n is string => typeof n === "string" && n.length > 0);
}

export async function getTape(syms: string[], fetchFn?: Fetch, now = Date.now()): Promise<Tape> {
  const want = syms.length ? syms : TAPE_DEFAULT;
  const main = await hlContexts(fetchFn);
  let ctxs = main;
  let dexes: string[] = [];
  const left = pickTape(want, main).missing;
  if (left.length) {
    dexes = await hlDexes(fetchFn).catch(() => ["xyz"]);
    // One dex failing leaves the others standing.
    const more = await Promise.all(dexes.map((d) => hlContexts(fetchFn, d).catch(() => [] as HlCtx[])));
    ctxs = main.concat(...more);
  }
  const { rows, missing } = pickTape(want, ctxs);
  return { src: "Hyperliquid", url: "https://app.hyperliquid.xyz/trade", at: new Date(now).toISOString(), rows, missing, dexes };
}

/** Upper-case tickers from ?coins=, at most 20, letters and digits only. */
export function tapeCoins(q: string | null): string[] {
  return (q ?? "").split(",").map((s) => s.trim().toUpperCase()).filter((s) => /^[A-Z0-9]{1,12}$/.test(s)).slice(0, 20);
}
