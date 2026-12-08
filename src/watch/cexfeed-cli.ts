// The CEX feed's loop (src/watch/cexfeed.ts): Binance and Bybit for the assets with CEX perps, every
// RADAR_INTERVAL_SEC, into the shared store under CEX_FEED_KEY. It runs where both answer (Fly, Frankfurt) and
// serves GET /healthz like the watch, so Fly's check and the health URL work unchanged. It reads nothing else,
// measures nothing and wakes nothing.
//
// The same pass also runs inside a standing-by watch (RADAR_STANDBY_FEED=1, opt-in, set in fly.toml): while the
// server on Ample holds the watch lease, Fly writes the feed on its tick schedule; when the lease goes, Fly ticks the
// full watch itself (src/watch-cli.ts).
//
//   RADAR_ROLE=cexfeed bun run watch      loop forever, the feed only
//   bun run watch cexfeed --once          one pass, write it, print a summary, exit
//   bun run watch cexfeed --dry           one pass, print it, write nothing
import { readFileSync } from "node:fs";
import { kvFromEnv } from "../journal/store.ts";
import { defaultAssets, parseAssets, type Asset } from "./assets.ts";
import type { Kv } from "../journal/store.ts";
import type { Fetch } from "../http.ts";
import { CEX_FEED_1H_KEY, CEX_FEED_KEY, fetchCexFeed, isCexFeed, isCexFeedHourly, mergeFeed, splitFeed, type CexFeed } from "./cexfeed.ts";
export { standbyFeedOn } from "./cexfeed.ts";
import { ghConfig, readFile } from "./publish.ts";

const log = (m: string) => console.log(`[${new Date().toISOString()}] cexfeed ${m}`);

async function assetsOf(env: Record<string, string | undefined>): Promise<Asset[]> {
  try {
    const gh = ghConfig(env);
    const text = gh ? await readFile(gh, gh.branch, "radar/assets.json") : readFileSync(`${env.RADAR_CONTROL_DIR ?? "radar"}/assets.json`, "utf8");
    const { file } = text ? parseAssets(text) : { file: { assets: [] as Asset[] } };
    if (file.assets.length) return file.assets;
  } catch {
    /* the defaults below */
  }
  return defaultAssets();
}

export const summary = (doc: CexFeed) => {
  const coins = Object.entries(doc.coins);
  const has = (k: keyof CexFeed["coins"][string]) => coins.filter(([, c]) => c[k]).length;
  const down = Object.entries(doc.venues).filter(([, v]) => v !== "ok").map(([k, v]) => `${k} ${v}`);
  return `${coins.length} coin(s): funding ${has("funding")}, oi15m ${has("oi15m")}, oi1h ${has("oi1h")}, l/s ${has("longShort")}, taker ${has("taker")}${down.length ? `; down: ${down.join("; ")}` : ""}`;
};

/** True when this pass read at least one value (stamped with the pass's own time; an hourly OI carried over from the
 * last document does not count). A pass where every venue failed is not written, so it never replaces a good document;
 * each value's own time decides its freshness on the read side. */
export const hasValues = (doc: CexFeed) =>
  Object.values(doc.coins).some((c) =>
    [c.oi15m, c.oi1h, c.longShort, c.taker, c.funding?.binance, c.funding?.bybit].some((x) => x?.at === doc.at),
  );

export type FeedWriter = { pass: (now?: number) => Promise<CexFeed | null>; lastAt: () => number | null };

/** One feed pass at a time against the store: keeps the previous document (for the hourly OI) and writes only a pass
 * that read something. Returns the document written, or null when nothing was written. */
export function createFeedWriter(o: { env: Record<string, string | undefined>; kv: Kv; fetch?: Fetch; log?: (m: string) => void }): FeedWriter {
  const say = o.log ?? log;
  let prev: CexFeed | null = null;
  let loaded = false;
  let lastAt: number | null = null;
  /** The hourly series' time as last written, so they go to the store once an hour, not every pass. */
  let hourlyAt: string | null = null;
  return {
    lastAt: () => lastAt,
    async pass(now = Date.now()) {
      if (!loaded) {
        loaded = true;
        const v = await o.kv.get(CEX_FEED_KEY).catch(() => null);
        if (isCexFeed(v)) {
          const h = v.oi1hAt ? await o.kv.get(CEX_FEED_1H_KEY).catch(() => null) : null;
          prev = mergeFeed(v, isCexFeedHourly(h) ? h : null);
          if (isCexFeedHourly(h) && h.at === v.oi1hAt) hourlyAt = h.at;
        }
      }
      const coins = (await assetsOf(o.env)).filter((a) => a.cex).map((a) => a.symbol);
      const doc = await fetchCexFeed(coins, o.fetch ?? fetch, now, prev);
      if (!hasValues(doc)) {
        say(`cexfeed nothing read, kept the last document: ${summary(doc)}`);
        return null;
      }
      const { main, hourly } = splitFeed(doc);
      if (hourly && hourly.at !== hourlyAt) {
        await o.kv.set(CEX_FEED_1H_KEY, hourly);
        hourlyAt = hourly.at;
      }
      await o.kv.set(CEX_FEED_KEY, main);
      prev = doc;
      lastAt = now;
      say(`cexfeed ${summary(doc)}`);
      return doc;
    },
  };
}

export async function main(argv: string[], env: Record<string, string | undefined> = process.env as Record<string, string | undefined>): Promise<number> {
  const dry = argv.includes("--dry");
  const once = dry || argv.includes("--once");
  const kv = env.KV_REST_API_URL?.trim() || env.UPSTASH_REDIS_REST_URL?.trim() || env.JOURNAL_DATA?.trim() ? kvFromEnv(env) : null;
  if (!kv && !dry) {
    log("no store (KV_REST_API_URL or JOURNAL_DATA): nothing to write to");
    return 1;
  }
  const intervalMs = Math.max(60, Number(env.RADAR_INTERVAL_SEC) || 300) * 1000;
  const writer = kv ? createFeedWriter({ env, kv, log: (m) => log(m.replace(/^cexfeed /, "")) }) : null;
  const pass = async () => {
    if (dry) {
      const coins = (await assetsOf(env)).filter((a) => a.cex).map((a) => a.symbol);
      console.log(JSON.stringify(await fetchCexFeed(coins, fetch, Date.now(), null), null, 2));
      return;
    }
    await writer!.pass();
  };
  if (once) {
    await pass();
    return 0;
  }
  const server = Bun.serve({
    hostname: env.HOST?.trim() || "0.0.0.0",
    port: Number(env.PORT) || 8080,
    fetch(req) {
      if (new URL(req.url).pathname !== "/healthz") return new Response("not found", { status: 404 });
      const last = writer?.lastAt() ?? null;
      const age = last == null ? null : Date.now() - last;
      const ok = age != null && age <= 3 * intervalMs;
      return Response.json({ ok, role: "cexfeed", ageSec: age == null ? null : Math.round(age / 1000) }, { status: ok ? 200 : 503 });
    },
  });
  let stopping = false;
  for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, () => (stopping = true));
  log(`writing ${CEX_FEED_KEY} every ${intervalMs / 1000}s; health on :${server.port}`);
  while (!stopping) {
    try {
      await pass();
    } catch (err) {
      log(`pass failed: ${err instanceof Error ? err.message : err}`);
    }
    const next = Math.floor(Date.now() / intervalMs) * intervalMs + intervalMs + 10_000;
    while (!stopping && Date.now() < next) {
      // Fly's Docker HEALTHCHECK reads the watch's heartbeat file; the feed writes the same one.
      try {
        const { mkdirSync, writeFileSync } = await import("node:fs");
        mkdirSync("state", { recursive: true });
        writeFileSync("state/watch-heartbeat.json", JSON.stringify({ beat: new Date().toISOString(), next: new Date(next).toISOString(), role: "cexfeed" }));
      } catch {
        /* a read-only disk only loses the heartbeat */
      }
      await Bun.sleep(Math.min(30_000, next - Date.now()));
    }
  }
  server.stop();
  return 0;
}
