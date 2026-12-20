// The CEX feed (src/watch/cexfeed.ts) as one small Vercel Function pinned to Frankfurt (vercel.json "regions"), where
// Binance and Bybit answer. Ample's US address gets 451 and 403 from both, so the watch, the desk and the scan read this
// document over HTTP (RADAR_CEX_FEED_URL) in place of the store copy Fly used to write. Public market data only: no
// key, no store. The edge keeps each answer for 4m (the watch ticks every 5m), so repeat calls reach no venue.
//
//   GET /api/cexfeed → CexFeed { v: 1, at, coins: { BTC: { funding, oi15m, oi1h, longShort, taker }, ... }, venues }
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fetchCexFeed } from "../src/watch/cexfeed.ts";
import { defaultAssets, parseAssets, type Asset } from "../src/watch/assets.ts";

function cexCoins(): string[] {
  let assets: Asset[] = [];
  try {
    assets = parseAssets(readFileSync(join(process.cwd(), "radar/assets.json"), "utf8")).file.assets;
  } catch {
    /* the defaults below */
  }
  if (!assets.length) assets = defaultAssets();
  return assets.filter((a) => a.cex).map((a) => a.symbol);
}

async function handle(): Promise<Response> {
  try {
    const doc = await fetchCexFeed(cexCoins(), fetch, Date.now(), null);
    return Response.json(doc, { headers: { "cache-control": "public, s-maxage=240, stale-while-revalidate=60" } });
  } catch (e) {
    return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status: 502, headers: { "cache-control": "no-store" } });
  }
}

Bun.serve({ fetch: handle });
