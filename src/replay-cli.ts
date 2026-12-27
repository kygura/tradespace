#!/usr/bin/env bun
// Replay the scanner on Hyperliquid 1h candles and print what its ideas did next (src/replay.ts).
//   bun run replay                      the default coin list, about 200 days of 1h candles
//   bun run replay --coins BTC,ETH,SOL  these coins only
//   bun run replay --days 120           less history (Hyperliquid serves at most 5000 candles, about 208 days of 1h)
//   bun run replay --fee 0.15           round-trip fee in percent of notional
//   bun run replay --horizon 72         hours until an idea that touched neither level is closed
//   bun run replay --json               the summary as JSON
//   bun run replay --write              also write src/replay-summary.json, the file the idea text quotes
import { writeFileSync } from "node:fs";
import { DEFAULT_CONFIG } from "./config.ts";
import { DEFAULT_REPLAY, renderReplay, runReplay } from "./replay.ts";
import { DAY_VOL } from "./volatility-day.ts";
import { hlCandles } from "./sources/hyperliquid.ts";

const args = process.argv.slice(2);
const flag = (n: string) => args.includes(`--${n}`);
const opt = (n: string) => {
  const i = args.indexOf(`--${n}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const num = (n: string, d: number) => {
  const v = Number(opt(n));
  return opt(n) != null && Number.isFinite(v) && v > 0 ? v : d;
};

/** The core coins plus liquid perps with a long listing: a fixed list, because the day's emerging picks cannot be
 * rebuilt from candles. */
const COINS = [...DEFAULT_CONFIG.core, "kPEPE", "NEAR", "PUMP", "XMR", "XRP", "DOGE", "SUI", "LINK", "AVAX"];
const SUMMARY = new URL("./replay-summary.json", import.meta.url);

const coins = opt("coins")?.split(",").map((s) => s.trim()).filter(Boolean) ?? COINS;
const days = Math.min(208, num("days", 200));
const now = Math.floor(Date.now() / 3_600_000) * 3_600_000;
const { summary, failed } = await runReplay(coins, async (coin) => {
  // Hyperliquid allows an address 1200 weight a minute and a coin's history is about 120, so a full list has to be spread out.
  if (coin !== coins[0]) await Bun.sleep(6_000);
  return hlCandles(coin, "1h", days * 24, fetch, now);
}, {
  // The daily and weekly charts read months of closed days before the window starts.
  fetchDays: (coin) => hlCandles(coin, "1d", (days + DAY_VOL.historyDays) * 24, fetch, now),
  params: { feePct: num("fee", DEFAULT_REPLAY.feePct), horizonH: num("horizon", DEFAULT_REPLAY.horizonH) },
});

console.log(flag("json") ? JSON.stringify(summary, null, 2) : renderReplay(summary));
for (const [coin, why] of Object.entries(failed)) console.error(`left out ${coin}: ${why}`);
if (flag("write")) {
  writeFileSync(SUMMARY, JSON.stringify(summary, null, 2) + "\n");
  console.error(`wrote ${SUMMARY.pathname}`);
}
