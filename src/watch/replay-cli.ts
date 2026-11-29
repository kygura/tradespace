// `bun run watch replay [--days 60] [--coins BTC,ETH]`: the watch-trigger replay (src/watch/replay.ts) on Hyperliquid
// candles and funding history for the assets in radar/assets.json, with the thresholds in radar/config.json (defaults
// when absent). Prints the report; applies nothing. Loaded by src/watch-cli.ts only for this command, so the watch
// service never pays for it.
import { readFileSync } from "node:fs";
import { postJson, pool } from "../http.ts";
import { hlCandles, hlUrl } from "../sources/hyperliquid.ts";
import { marketsOf, parseAssets, defaultAssets, sessionCoins } from "./assets.ts";
import { defaultConfig, parseConfig } from "./config.ts";
import { renderReplay, replayWatch, summarize, type CoinSeries } from "./replay.ts";

const H = 3_600_000;
const D = 24 * H;

/** Hourly HL funding rows from `start`, paged (the API returns 500 a call). */
export async function fundingRows(hl: string, start: number, f: typeof fetch = fetch): Promise<Array<{ t: number; r: number }>> {
  const out: Array<{ t: number; r: number }> = [];
  for (let from = start, page = 0; page < 20; page++) {
    const rows = await postJson<Array<{ time: number; fundingRate: string }>>(hlUrl(), { type: "fundingHistory", coin: hl, startTime: from }, f);
    const got = rows.map((r) => ({ t: r.time, r: Number(r.fundingRate) })).filter((r) => Number.isFinite(r.r)).sort((a, b) => a.t - b.t);
    if (!got.length) break;
    out.push(...got);
    from = got.at(-1)!.t + 1;
    if (rows.length < 500) break;
  }
  return out;
}

export async function main(args: string[]): Promise<number> {
  const opt = (n: string) => {
    const i = args.indexOf(n);
    return i >= 0 ? args[i + 1] : undefined;
  };
  // 1h history is 30 days of z baseline before the span; HL serves at most 5000 candles (about 208 days of 1h).
  const days = Math.min(170, Math.max(1, Number(opt("--days")) || 60));
  const only = opt("--coins") ? new Set(opt("--coins")!.split(",").map((s) => s.trim().toUpperCase())) : null;
  const read = (p: string) => {
    try {
      return readFileSync(p, "utf8");
    } catch {
      return null;
    }
  };
  const assetsText = read("radar/assets.json");
  const assets = (assetsText ? parseAssets(assetsText).file.assets : defaultAssets()).filter((a) => !only || only.has(a.symbol));
  const configText = read("radar/config.json");
  const config = configText ? parseConfig(configText).config : defaultConfig();
  const factors = marketsOf(assets);
  const now = Math.floor(Date.now() / H) * H;
  const failed: string[] = [];
  const series = (
    await pool(assets, 3, async (a): Promise<CoinSeries | null> => {
      try {
        const [bars1h, bars15m, funding] = await Promise.all([
          hlCandles(a.hl, "1h", (days + 31) * 24, fetch, now),
          hlCandles(a.hl, "15m", Math.min(days * 24, 1250), fetch, now),
          fundingRows(a.hl, now - (days + 8) * D),
        ]);
        return { coin: a.symbol, bars1h, bars15m, funding };
      } catch (err) {
        failed.push(`${a.symbol}: ${err instanceof Error ? err.message : err}`);
        return null;
      }
    })
  ).filter((s): s is CoinSeries => s != null && s.bars1h.length > 0);
  if (!series.length) {
    console.error("watch replay: no Hyperliquid data" + (failed.length ? ` (${failed.join("; ")})` : ""));
    return 1;
  }
  const run = replayWatch(series, { config, factors, session: sessionCoins(assets), from: now - days * D, to: now });
  const note = `thresholds: ${configText ? "radar/config.json" : "defaults (no radar/config.json)"}; 15m bars cover ${(Math.min(days * 24, 1250) / 24).toFixed(0)} days at most, hourly ticks before that`;
  console.log(renderReplay(summarize(run, series), note));
  for (const f of failed) console.error(`left out ${f}`);
  return 0;
}
