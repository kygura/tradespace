#!/usr/bin/env bun
// `bun run sessions`: the volatility windows now (session clock, event calendar). `bun run sessions measure [--days 208]
// [--coins BTC,ETH,SOL] [--replay-days 150]`: measures range, volume and outliers by window on Hyperliquid 1h bars and
// the watch replay's move_2sigma rate by window (docs/sessions.md). Reads Hyperliquid only; writes nothing.
import { pool } from "../http.ts";
import { hlCandles } from "../sources/hyperliquid.ts";
import { defaultConfig } from "../watch/config.ts";
import { fundingRows } from "../watch/replay-cli.ts";
import { replayWatch, type CoinSeries } from "../watch/replay.ts";
import { loadEvents } from "./events.ts";
import { renderSessions, replayRates, sessionsReport, tagBars } from "./sessions-measure.ts";
import { windowsBlock, windowsNow } from "./windows.ts";

const H = 3_600_000;
const D = 24 * H;
const args = process.argv.slice(2);
const opt = (n: string) => {
  const i = args.indexOf(n);
  return i >= 0 ? args[i + 1] : undefined;
};
const env = process.env as Record<string, string | undefined>;
const { events, note } = await loadEvents(env);

if (args[0] !== "measure") {
  console.log(windowsBlock(windowsNow(Date.now(), { events })));
  console.log(`\n(${note})`);
  process.exit(0);
}

const coins = (opt("--coins") ?? "BTC,ETH,SOL").split(",").map((s) => s.trim().toUpperCase());
// Hyperliquid serves at most 5000 candles: about 208 days of 1h.
const days = Math.min(208, Math.max(30, Number(opt("--days")) || 208));
const replayDays = Math.min(170, Math.max(0, Number(opt("--replay-days") ?? 150)));
const now = Math.floor(Date.now() / H) * H;
const bars = await pool(coins, 3, async (c) => ({ coin: c, bars: await hlCandles(c, "1h", days * 24, fetch, now) }));
const tags = bars.flatMap((b) => tagBars(b.coin, b.bars.filter((x) => x.t + H <= now), events));
const report = sessionsReport(tags);

const replay: Array<{ kind: string; rows: ReturnType<typeof replayRates> }> = [];
if (replayDays > 0) {
  const series: CoinSeries[] = await pool(coins, 3, async (coin) => {
    const [bars1h, bars15m, funding] = await Promise.all([hlCandles(coin, "1h", (replayDays + 31) * 24, fetch, now), hlCandles(coin, "15m", Math.min(replayDays * 24, 1250), fetch, now), fundingRows(coin, now - (replayDays + 8) * D)]);
    return { coin, bars1h, bars15m, funding };
  });
  const from = now - replayDays * D;
  const run = replayWatch(series, { config: defaultConfig(), from, to: now });
  const moves = run.events.filter((e) => e.kind === "move_2sigma" && e.severity !== "low");
  replay.push({ kind: `move_2sigma (${replayDays} days, ${moves.length} signals)`, rows: replayRates(moves, from, now, events) });
}
console.log(renderSessions(report, replay));
console.error(`(${note})`);
