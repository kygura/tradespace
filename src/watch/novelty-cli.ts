// `bun run watch novelty [--days 365] [--coins BTC,ETH] [--gap-ms 1500]`: the novelty detector (src/watch/novelty.ts) replayed over the
// last days of Hyperliquid daily history for today's universe (radar/assets.json plus the top 20 others by 24h volume),
// with the live admission (3-day cooldown, 3 a day). Prints how many items a day it would have queued; applies nothing.
// Loaded by src/watch-cli.ts only for this command.
import { readFileSync } from "node:fs";
import { pool } from "../http.ts";
import { hlContexts } from "../sources/hyperliquid.ts";
import type { HlCtx } from "../types.ts";
import { defaultAssets, hlDex, parseAssets } from "./assets.ts";
import { closedBar, dailyOf, detect, FEATURES, fundingCovers, mergeFunding, NOVELTY, noveltyIo, noveltyUniverse, replayNovelty, type FundingCache, type NoveltyCoin, type NoveltyDaily } from "./novelty.ts";

/** fetch paced to one call per `gapMs` with a wait and retry on 429: a cold replay pages every market's whole funding
 * history, past Hyperliquid's 1,200 weight a minute. Each attempt gets its own timeout (the caller's would run out in
 * the waits). */
function paced(gapMs: number): typeof fetch {
  let next = 0;
  const f = async (input: RequestInfo | URL, init?: RequestInit) => {
    for (let i = 0; ; i++) {
      const wait = next - Date.now();
      if (wait > 0) await Bun.sleep(wait);
      next = Date.now() + gapMs;
      const r = await fetch(input, { ...init, signal: AbortSignal.timeout(20_000) });
      if (r.status !== 429 || i >= 8) return r;
      await Bun.sleep(10_000 * (i + 1));
    }
  };
  return f as typeof fetch;
}

export async function main(args: string[]): Promise<number> {
  const opt = (n: string) => {
    const i = args.indexOf(n);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const days = Math.max(1, Number(opt("--days")) || 365);
  const only = opt("--coins") ? new Set(opt("--coins")!.split(",").map((s) => s.trim())) : null;
  let text: string | null = null;
  try {
    text = readFileSync("radar/assets.json", "utf8");
  } catch {}
  const assets = text ? parseAssets(text).file.assets : defaultAssets();
  const now = Date.now();
  const markets: HlCtx[] = [];
  for (const dex of ["", ...new Set(assets.map((a) => hlDex(a.hl)).filter(Boolean))]) markets.push(...(await hlContexts(fetch, dex)));
  const universe = noveltyUniverse(assets, markets).filter((c) => !only || only.has(c.coin) || only.has(c.label));
  const io = noveltyIo(paced(Number(opt("--gap-ms")) || 1500));
  const bar = closedBar(now);
  let pages = 0;
  const failed: string[] = [];
  const dailies = (
    await pool(universe, 1, async (coin: NoveltyCoin): Promise<{ coin: NoveltyCoin; d: NoveltyDaily; pages: number } | null> => {
      try {
        const bars = await io.candles(coin.coin);
        let f: FundingCache | undefined;
        let n = 0;
        if (bars.filter((b) => Date.parse(`${bar}T00:00:00Z`) >= b.t).length >= NOVELTY.minBars) {
          while (!fundingCovers(f, bar) && n < 200) {
            const p = await io.fundingPage(coin.coin, f?.next ?? 0);
            n++;
            const before = f?.next ?? -1;
            f = mergeFunding(f, p.rows, now, p.full, bar);
            if (f.next <= before) break;
          }
        }
        pages += n;
        return { coin, d: dailyOf(bars, f, bar), pages: n };
      } catch (err) {
        failed.push(`${coin.label}: ${err instanceof Error ? err.message : err}`);
        return null;
      }
    })
  ).filter((x): x is { coin: NoveltyCoin; d: NoveltyDaily; pages: number } => x != null);

  const r = replayNovelty(dailies, days);
  const sum = (k: "hits" | "low" | "medium" | "held") => r.perDay.reduce((s, x) => s + x[k], 0);
  const queued = sum("low") + sum("medium");
  const judged = dailies.filter((x) => x.d.t.length >= NOVELTY.minBars);
  const judgedAtStart = dailies.filter((x) => x.d.t.length - days + 1 >= NOVELTY.minBars);
  const perDayMax = Math.max(...r.perDay.map((x) => x.low + x.medium));
  const busy = r.perDay.filter((x) => x.low + x.medium > 0).length;
  const byCoin = new Map<string, number>();
  const byFeature = new Map<string, number>();
  for (const e of r.events) {
    byCoin.set(e.coin, (byCoin.get(e.coin) ?? 0) + 1);
    for (const f of (e.facts.features as Array<{ id: string }>) ?? []) byFeature.set(f.id, (byFeature.get(f.id) ?? 0) + 1);
  }
  const top = (m: Map<string, number>, n = 10) => [...m].sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => `${k} ${v}`).join(", ");
  const lines = [
    `novelty replay: ${days} closed daily bars to ${bar}`,
    `universe: ${universe.length} markets (${universe.filter((c) => c.source === "watch").length} watched + ${universe.filter((c) => c.source === "breadth").length} top by 24h volume today), ${judged.length} with ≥ ${NOVELTY.minBars} daily bars on the last day, ${judgedAtStart.length} on the first`,
    `funding: ${pages} fundingHistory pages for a cold cache (${judged.length ? (pages / judged.length).toFixed(1) : 0} per judged market); warm: 1 a market a day`,
    `hits (markets with a feature beyond its whole history): ${sum("hits")} (${(sum("hits") / days).toFixed(2)} a day)`,
    `queued: ${queued} (${(queued / days).toFixed(2)} a day; low ${sum("low")}, medium ${sum("medium")} = ${(sum("medium") / days).toFixed(2)} a day); held back ${sum("held")} (cooldown or day cap)`,
    `days with an item: ${busy} of ${days}; most in one day: ${perDayMax}`,
    `by market: ${top(byCoin)}`,
    `by feature: ${FEATURES.map((f) => `${f.id} ${byFeature.get(f.id) ?? 0}`).join(", ")}`,
    `note: today's top 20 stands in for every day's (survivorship); OI features are not computed (HL has no OI history)`,
  ];
  console.log(lines.join("\n"));
  if (args.includes("--last")) for (const e of r.events.slice(-15)) console.log(`  ${e.t.slice(0, 10)} ${e.severity} ${e.text}`);
  for (const f of failed) console.error(`left out ${f}`);
  // Today's bar as the live job would judge it (no admission state).
  const today = dailies.flatMap(({ coin, d }) => detect(d).features.length ? [coin.label] : []);
  console.log(`hits on ${bar}: ${today.length ? today.join(", ") : "none"}`);
  return 0;
}
