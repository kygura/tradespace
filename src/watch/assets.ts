// What the watch tracks: radar/assets.json on the default branch, one entry per instrument, crypto or equity. Each
// names where it trades (venues), its Hyperliquid market for the backbone data (mark, funding, OI, candles) and
// whether the CEX perp data (Binance, Bybit, OKX funding, OI, long/short, taker flow, liquidations) applies.
//
// Equities come from Hyperliquid's HIP-3 markets, whose names carry the deployer's prefix ("xyz:NVDA"); the watch
// asks each prefix's dex for its contexts. Without the file the watch tracks CORE, all crypto, as before.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CORE } from "../config.ts";
import type { Fetch } from "../http.ts";
import { ghReadConfig, readFile } from "./publish.ts";

export type AssetClass = "crypto" | "equity";

export type Asset = {
  /** The id used everywhere else: events, signal file names, zones, narratives (BTC, NVDA). */
  symbol: string;
  class: AssetClass;
  /** Where he can trade it (breakout, propr, hyperliquid, ...). Carried to the reader as written. */
  venues: string[];
  /** The Hyperliquid market for mark, funding, OI and candles: "BTC", or "xyz:NVDA" for a HIP-3 market. */
  hl: string;
  /** Binance, Bybit and OKX list a perp for it, so their funding, OI, long/short, flow and liquidations apply. */
  cex: boolean;
  note?: string;
};

export type AssetsFile = { updatedAt?: string; assets: Asset[] };

/** The HIP-3 dex of a Hyperliquid market name ("xyz" for "xyz:NVDA"), or "" for the main perps. */
export const hlDex = (hl: string): string => (hl.includes(":") ? hl.slice(0, hl.indexOf(":")) : "");

/** Without radar/assets.json: CORE as crypto, with every source. */
export const defaultAssets = (): Asset[] => CORE.map((s) => ({ symbol: s, class: "crypto" as const, venues: [], hl: s, cex: true }));

/** The equity index perps an equity's moves are read net of, first listed first (src/watch/run.ts factors). */
export const EQUITY_MARKETS = ["XYZ100", "SP500"];

/** The market each asset's moves are read net of: BTC for crypto, the first equity index listed for equities; null for
 * BTC and that index themselves. An equity with no index listed is read against BTC. */
export function marketsOf(assets: Asset[]): Record<string, string | null> {
  const have = new Set(assets.map((a) => a.symbol));
  const index = EQUITY_MARKETS.find((s) => have.has(s)) ?? "BTC";
  return Object.fromEntries(assets.map((a) => {
    const m = a.class === "equity" ? index : "BTC";
    return [a.symbol, m === a.symbol ? null : m];
  }));
}

/** The assets whose 15m and 1h bar z is read by US session (measure.ts sessionBarZ): the equities, whose HIP-3 perps
 * trade around the clock but barely move outside US hours. */
export const sessionCoins = (assets: Asset[]): string[] => assets.filter((a) => a.class === "equity").map((a) => a.symbol);

const obj = (x: unknown): Record<string, unknown> => (x && typeof x === "object" && !Array.isArray(x) ? (x as Record<string, unknown>) : {});
const SYMBOL = /^[A-Z0-9]{1,20}$/;
const HL = /^([a-z0-9]{1,12}:)?[A-Za-z0-9]{1,20}$/;

/** Parse radar/assets.json. Throws only on text that is not JSON; a bad entry is dropped and named. */
export function parseAssets(text: string): { file: AssetsFile; dropped: string[] } {
  const raw = obj(JSON.parse(text));
  const dropped: string[] = [];
  const seen = new Set<string>();
  const assets: Asset[] = [];
  for (const a of Array.isArray(raw.assets) ? raw.assets : []) {
    const o = obj(a);
    const symbol = typeof o.symbol === "string" ? o.symbol.trim().toUpperCase() : "";
    const cls = o.class === "equity" ? "equity" : o.class === "crypto" || o.class == null ? "crypto" : null;
    const hl = typeof o.hl === "string" ? o.hl.trim() : symbol;
    if (!SYMBOL.test(symbol) || !cls || !HL.test(hl) || seen.has(symbol)) {
      dropped.push(`asset ${String(o.symbol)}`);
      continue;
    }
    seen.add(symbol);
    assets.push({
      symbol,
      class: cls,
      venues: (Array.isArray(o.venues) ? o.venues : []).filter((v): v is string => typeof v === "string").map((v) => v.trim().toLowerCase()).filter(Boolean),
      hl,
      // CEX sources default on for crypto on the main perps, off for equities and HIP-3 markets.
      cex: typeof o.cex === "boolean" ? o.cex : cls === "crypto" && !hlDex(hl),
      ...(typeof o.note === "string" && o.note.trim() ? { note: o.note.trim().slice(0, 200) } : {}),
    });
  }
  return { file: { ...(typeof raw.updatedAt === "string" ? { updatedAt: raw.updatedAt.slice(0, 40) } : {}), assets }, dropped };
}

/** radar/assets.json as the server reads it: the default branch through GitHub when RADAR_GITHUB_TOKEN is set (or
 * without a token with RADAR_PUBLIC_READ=1), else, or when GitHub fails, the copy deployed with the function
 * (vercel.json includeFiles), else CORE crypto. Never throws. */
export async function loadAssets(env: Record<string, string | undefined> = {}, f: Fetch = fetch): Promise<Asset[]> {
  const gh = ghReadConfig(env);
  let text: string | null = null;
  if (gh) text = await readFile(gh, gh.branch, "radar/assets.json", f).catch(() => null);
  if (text == null) {
    try {
      text = readFileSync(join(env.RADAR_CONTROL_DIR?.trim() || join(process.cwd(), "radar"), "assets.json"), "utf8");
    } catch {
      return defaultAssets();
    }
  }
  try {
    const { assets } = parseAssets(text).file;
    return assets.length ? assets : defaultAssets();
  } catch {
    return defaultAssets();
  }
}

/** Symbol to Hyperliquid market ("META" to "xyz:META"): the queue, theses and verdicts name the symbol, prices live
 * under the market. */
export const hlMarkets = (assets: Asset[]): Record<string, string> => Object.fromEntries(assets.map((a) => [a.symbol, a.hl]));
