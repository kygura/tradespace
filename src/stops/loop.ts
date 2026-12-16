// The stops loop (docs/stops.md): hypertrade's crawler and stop map loop, run inside `bun run server` with
// SERVER_LOOPS=...,stops. Record-only: nothing here wakes the desk.
//
//   1. One websocket to Hyperliquid's trades for the tracked coins (STOPS_COINS, default BTC,ETH): both addresses of
//      every fill go into the addresses table.
//   2. The crawler polls clearinghouseState (weight 2) for the highest-priority wallets (src/stops/crawl.ts
//      rankCandidates), at most STOPS_CRAWL_WEIGHT_PER_MIN (default 120, so 60 polls a minute).
//   3. Every STOPS_EVERY (default 15m) the order pass asks the STOPS_WALLETS (default 100) largest holders for their
//      open orders (frontendOpenOrders, weight 20), paced at STOPS_ORDERS_WEIGHT_PER_MIN (default 150). Reduce-only
//      stops go on the 25 bp grid, one snapshot per coin in SQLite, and the nearest clusters to `stops:latest`.
//   4. The same pass sums the fresh crawled positions' liquidation prices on that grid (src/stops/liqmap.ts): one
//      measured liquidation map per coin in SQLite, its clusters and coverage in `stops:latest` (`liq`), and handed to
//      the watch in this process (onLiq), which prefers it to the estimate when fresh and covered. No extra weight.
//
// Budget: 270 weight a minute by default on the server's IP, next to the on-chain listener's 600 and the watch's few
// dozen, under Hyperliquid's 1,200. A 429 pauses both passes for a minute.
import { postJson } from "../http.ts";
import { hlContexts, hlUrl } from "../sources/hyperliquid.ts";
import { tfEnv } from "../timeframe.ts";
import type { Kv } from "../journal/store.ts";
import type { HlCtx } from "../types.ts";
import type { LoopCtx } from "../server/supervisor.ts";
import { BUCKET_BPS, clustersOf } from "../watch/clusters.ts";
import type { Cluster, MeasuredLiq } from "../watch/types.ts";
import { bucketStops, coverage, parseClearinghouse, parseStopOrders, rankCandidates, walletsToPoll, type StopOrder } from "./crawl.ts";
import { aggregateLiq, liqCoverage } from "./liqmap.ts";
import { StopStore, type LiqSnapshot, type Snapshot } from "./store.ts";
import { history } from "../history/turso.ts";

/** A liquidation map's fields beyond the common ones, for the history row. */
const liqExtra = ({ coin: _c, ts: _t, mark: _m, oi: _o, bucketBps: _b, cells: _x, ...rest }: LiqSnapshot) => rest;

type Env = Record<string, string | undefined>;

export const WS_URL = "wss://api.hyperliquid.xyz/ws";
export const STOPS_KV_KEY = "stops:latest";
const POSITION_WEIGHT = 2;
const ORDERS_WEIGHT = 20;
const TICK_MS = 5_000;
const CONCURRENCY = 5;
/** Stops further than this from mark are left out of the map (the liquidation estimate uses the same ±15%). */
const RANGE_PCT = 0.15;
/** Below this many polls in a tick one failure is noise, not an outage. */
const MIN_TRIED = 5;

export interface StopsConfig {
  dbPath: string;
  coins: string[];
  crawlWeightPerMin: number;
  ordersWeightPerMin: number;
  wallets: number;
  everyMin: number;
  /** A wallet holding a position is polled again after this long at the latest. */
  maxAgeMin: number;
  retentionDays: number;
  maxBytes: number;
}

const num = (v: string | undefined, def: number, min: number, max: number) => {
  const n = Number(v?.trim());
  return v?.trim() && Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def;
};

export function stopsConfig(env: Env): StopsConfig {
  const coins = (env.STOPS_COINS?.trim() || "BTC,ETH")
    .split(",")
    .map((c) => c.trim().toUpperCase())
    .filter(Boolean);
  return {
    dbPath: env.STOPS_DB?.trim() || "state/stops/stops.db",
    coins: [...new Set(coins)].slice(0, 10),
    crawlWeightPerMin: num(env.STOPS_CRAWL_WEIGHT_PER_MIN, 120, 0, 600),
    ordersWeightPerMin: num(env.STOPS_ORDERS_WEIGHT_PER_MIN, 150, 20, 600),
    wallets: num(env.STOPS_WALLETS, 100, 1, 500),
    everyMin: tfEnv(env, ["STOPS_EVERY"], 15, 5, 240),
    maxAgeMin: num(env.STOPS_MAX_AGE_MIN, 30, 5, 240),
    retentionDays: num(env.STOPS_RETENTION_DAYS, 90, 1, 365),
    maxBytes: num(env.STOPS_MAX_MB, 200, 10, 900) * 1024 * 1024,
  };
}

/** One coin's line in `stops:latest`: what the watch, the routine and the web app read without the SQLite file. */
export interface StopsLatestCoin {
  coin: string;
  at: string;
  mark: number;
  /** Polled wallets holding the coin. */
  wallets: number;
  /** Their notional over both sides of OI: the share of the coin's Hyperliquid positions the map can see. */
  coverage: number | null;
  /** Every fresh crawled position over both sides of OI. */
  crawlCoverage: number | null;
  longStopsUsd: number;
  shortStopsUsd: number;
  /** Long stops (sell stops below mark): the nearest cluster and the biggest, as src/watch/clusters.ts picks them. */
  long: Cluster | null;
  biggestLong: Cluster | null;
  short: Cluster | null;
  biggestShort: Cluster | null;
}

/** One coin's measured liquidation map in `stops:latest` (`liq`): what the watch reads in place of the estimate. */
export interface LiqLatestCoin extends MeasuredLiq {
  source: "measured";
  mark: number;
  wallets: number;
  pollAgeP50Sec: number | null;
  pollAgeP90Sec: number | null;
  /** Liquidation notional summed each side within ±15% of mark. */
  longLiqUsd: number;
  shortLiqUsd: number;
}

export interface StopsLatest {
  v: 1;
  at: string;
  coins: StopsLatestCoin[];
  /** Measured liquidation maps (absent on documents written before them). */
  liq?: LiqLatestCoin[];
  note: string;
}

export function liqLatestOf(snaps: LiqSnapshot[]): LiqLatestCoin[] {
  return snaps.map((s) => {
    const c = clustersOf(s.cells, s.mark);
    return {
      coin: s.coin,
      source: "measured",
      at: new Date(s.ts).toISOString(),
      mark: s.mark,
      coverage: round(coverage(s.trackedUsd, s.oi, s.mark), 4),
      positions: s.positions,
      wallets: s.wallets,
      trackedUsd: Math.round(s.trackedUsd),
      pollAgeP50Sec: s.pollAgeP50Sec,
      pollAgeP90Sec: s.pollAgeP90Sec,
      longLiqUsd: Math.round(s.cells.reduce((a, x) => a + x.longUsd, 0)),
      shortLiqUsd: Math.round(s.cells.reduce((a, x) => a + x.shortUsd, 0)),
      long: c.long,
      biggestLong: c.biggestLong,
      short: c.short,
      biggestShort: c.biggestShort,
    };
  });
}

/** The measured liquidation map per coin from fresh crawled positions: coins with no fresh position get none. */
export function liqSnapshotsOf(positions: ReturnType<StopStore["positions"]>, ctxs: HlCtx[], ts: number): LiqSnapshot[] {
  return ctxs.flatMap((c): LiqSnapshot[] => {
    const mine = positions.filter((p) => p.coin === c.coin);
    if (!mine.length || !(c.mark > 0)) return [];
    const cov = liqCoverage(mine, c.oi, c.mark, ts);
    const cells = aggregateLiq(mine, { mark: c.mark, bucketBps: BUCKET_BPS, rangePct: RANGE_PCT });
    return [{ coin: c.coin, ts, mark: c.mark, oi: c.oi, bucketBps: BUCKET_BPS, cells, positions: cov.positions, wallets: cov.wallets, trackedUsd: cov.trackedUsd, pollAgeP50Sec: cov.pollAgeP50Sec, pollAgeP90Sec: cov.pollAgeP90Sec }];
  });
}

export function latestOf(snaps: Snapshot[]): StopsLatestCoin[] {
  return snaps.map((s) => {
    const c = clustersOf(s.cells, s.mark);
    return {
      coin: s.coin,
      at: new Date(s.ts).toISOString(),
      mark: s.mark,
      wallets: s.wallets,
      coverage: round(coverage(s.stopWalletsUsd, s.oi, s.mark), 4),
      crawlCoverage: round(coverage(s.trackedUsd, s.oi, s.mark), 4),
      longStopsUsd: Math.round(s.cells.reduce((a, x) => a + x.longUsd, 0)),
      shortStopsUsd: Math.round(s.cells.reduce((a, x) => a + x.shortUsd, 0)),
      long: c.long,
      biggestLong: c.biggestLong,
      short: c.short,
      biggestShort: c.biggestShort,
    };
  });
}

const round = (x: number | null, dp: number) => (x == null ? null : Math.round(x * 10 ** dp) / 10 ** dp);
const why = (e: unknown) => (e instanceof Error ? e.message : String(e));
const is429 = (e: unknown) => /\b429\b/.test(why(e));

export interface StopsDeps {
  store: StopStore;
  cfg: StopsConfig;
  kv?: Kv | null;
  info?: (body: Record<string, unknown>) => Promise<unknown>;
  contexts?: () => Promise<HlCtx[]>;
  ws?: (url: string) => WebSocket;
  now?: () => number;
  log?: (m: string) => void;
  /** Each pass's measured liquidation maps, for the watch in the same process (src/server/main.ts). */
  onLiq?: (liq: LiqLatestCoin[]) => void;
}

export function createStops(d: StopsDeps) {
  const { store, cfg } = d;
  const info = d.info ?? ((body) => postJson<unknown>(hlUrl(), body));
  const contexts = d.contexts ?? (() => hlContexts());
  const now = d.now ?? Date.now;
  const log = d.log ?? (() => {});
  const coins = new Set(cfg.coins);
  const pending = new Set<string>();
  let marks = new Map<string, number>();
  let cooldownUntil = 0;
  let tokens = 0;
  let lastRefill = now();
  const counts = { trades: 0, seen: 0, polls: 0, pollFails: 0, orderPolls: 0, orderFails: 0, reconnects: 0, cycles: 0 };
  let lastFrameAt = 0;

  /** Trades frames: both sides of every fill on a tracked coin. */
  function ingest(trades: unknown): void {
    if (!Array.isArray(trades)) return;
    for (const t of trades as Array<{ coin?: string; users?: unknown }>) {
      if (!t || !coins.has(String(t.coin)) || !Array.isArray(t.users)) continue;
      counts.trades++;
      for (const u of t.users) if (typeof u === "string" && /^0x[0-9a-fA-F]{40}$/.test(u)) pending.add(u.toLowerCase());
    }
  }

  function flushSeen(t: number): number {
    if (!pending.size) return 0;
    const n = store.seen(pending, t);
    pending.clear();
    counts.seen += n;
    return n;
  }

  /** One crawler tick: refill the bucket, poll the best-ranked wallets. Throws when most polls failed. */
  async function crawlTick(): Promise<number> {
    const t = now();
    const perMin = cfg.crawlWeightPerMin / POSITION_WEIGHT;
    // Refill at perMin, capped at two ticks' worth: no catch-up burst after a stall.
    tokens = Math.min(tokens + (perMin * Math.min(t - lastRefill, TICK_MS)) / 60_000, (2 * perMin * TICK_MS) / 60_000);
    lastRefill = t;
    if (t < cooldownUntil) return 0;
    const n = Math.floor(tokens);
    if (n < 1) return 0;
    const batch = rankCandidates(store.candidates(t), t, { maxAgeMin: cfg.maxAgeMin }).slice(0, n);
    let tried = 0;
    let fails = 0;
    for (let i = 0; i < batch.length && now() >= cooldownUntil; i += CONCURRENCY) {
      const chunk = batch.slice(i, i + CONCURRENCY);
      tokens -= chunk.length;
      const res = await Promise.all(
        chunk.map(async (a) => {
          try {
            const parsed = parseClearinghouse(await info({ type: "clearinghouseState", user: a.address }));
            if (!parsed) return false;
            store.savePoll(a.address, now(), parsed.positions, coins, marks);
            return true;
          } catch (e) {
            if (is429(e)) cooldownUntil = now() + 60_000;
            return false;
          }
        }),
      );
      tried += res.length;
      const f = res.filter((ok) => !ok).length;
      fails += f;
      counts.polls += res.length - f;
      counts.pollFails += f;
    }
    if (tried >= MIN_TRIED && fails / tried > 0.8) throw new Error(`crawler: ${fails}/${tried} position polls failed`);
    return tried - fails;
  }

  /** The order pass: open orders of the largest holders, bucketed per coin, saved, published. */
  async function cycle(sleep: (ms: number) => Promise<boolean> = (ms) => new Promise((r) => setTimeout(() => r(true), ms))): Promise<Snapshot[]> {
    const ctxs = (await contexts()).filter((c) => coins.has(c.coin));
    marks = new Map(ctxs.map((c) => [c.coin, c.mark]));
    const since = now() - 2 * cfg.maxAgeMin * 60_000;
    const positions = store.positions(since);
    // The measured liquidation map first: it needs only what the crawler already holds, so an order pass that fails
    // later still leaves it in SQLite and with the watch.
    const liqSnaps = liqSnapshotsOf(positions, ctxs, now());
    if (liqSnaps.length) {
      store.saveLiqSnapshots(liqSnaps);
      // The year of history (src/history/turso.ts); never throws, a no-op without Turso.
      void history().stopMaps(liqSnaps.map((x) => ({ coin: x.coin, map: "liq" as const, ts: x.ts, mark: x.mark, oi: x.oi, bucketBps: x.bucketBps, cells: x.cells, extra: liqExtra(x) })));
    }
    const liq = liqLatestOf(liqSnaps);
    if (liq.length) d.onLiq?.(liq);
    const wallets = walletsToPoll(positions, coins, cfg.wallets);
    const sz = new Map(positions.map((p) => [`${p.address}|${p.coin}`, p.szi]));
    const val = new Map(positions.map((p) => [`${p.address}|${p.coin}`, p.positionValue]));
    const stops: Array<StopOrder & { positionSz: number | null }> = [];
    const polled = new Map<string, { n: number; usd: number }>();
    const gapMs = (ORDERS_WEIGHT / cfg.ordersWeightPerMin) * 60_000;
    let failed = 0;
    for (const [i, w] of wallets.entries()) {
      if (i > 0 && !(await sleep(gapMs))) break;
      while (now() < cooldownUntil) if (!(await sleep(cooldownUntil - now()))) break;
      let parsed: ReturnType<typeof parseStopOrders> = null;
      try {
        parsed = parseStopOrders(await info({ type: "frontendOpenOrders", user: w }));
      } catch (e) {
        if (is429(e)) cooldownUntil = now() + 60_000;
      }
      if (!parsed) {
        failed++;
        counts.orderFails++;
        continue;
      }
      counts.orderPolls++;
      for (const c of coins) {
        const v = val.get(`${w}|${c}`);
        if (v == null) continue;
        const p = polled.get(c) ?? { n: 0, usd: 0 };
        polled.set(c, { n: p.n + 1, usd: p.usd + v });
      }
      for (const s of parsed.stops) if (coins.has(s.coin)) stops.push({ ...s, positionSz: sz.get(`${w}|${s.coin}`) ?? null });
    }
    if (wallets.length >= 5 && failed / wallets.length > 0.8) throw new Error(`stops: ${failed}/${wallets.length} order polls failed`);
    const ts = now();
    const tracked = new Map<string, number>();
    for (const p of positions) tracked.set(p.coin, (tracked.get(p.coin) ?? 0) + p.positionValue);
    const snaps = ctxs.flatMap((c): Snapshot[] => {
      const p = polled.get(c.coin);
      if (!p?.n) return [];
      const cells = bucketStops(
        stops.filter((s) => s.coin === c.coin),
        { mark: c.mark, bucketBps: BUCKET_BPS, rangePct: RANGE_PCT },
      );
      return [{ coin: c.coin, ts, mark: c.mark, oi: c.oi, bucketBps: BUCKET_BPS, cells, wallets: p.n, stopWalletsUsd: p.usd, trackedUsd: tracked.get(c.coin) ?? 0 }];
    });
    if (snaps.length) {
      store.saveSnapshots(snaps);
      void history().stopMaps(snaps.map((x) => ({ coin: x.coin, map: "stops" as const, ts: x.ts, mark: x.mark, oi: x.oi, bucketBps: x.bucketBps, cells: x.cells, extra: { wallets: x.wallets, stopWalletsUsd: x.stopWalletsUsd, trackedUsd: x.trackedUsd } })));
    }
    counts.cycles++;
    if (d.kv && (snaps.length || liq.length)) {
      const latest: StopsLatest = {
        v: 1,
        at: new Date(ts).toISOString(),
        coins: latestOf(snaps),
        liq,
        note: "coins: resting reduce-only stops of the largest crawled Hyperliquid wallets. liq: the crawled positions' liquidation prices (measured, not modelled). Both a sample: read with coverage. Stops record-only.",
      };
      await d.kv.set(STOPS_KV_KEY, latest).catch((e) => log(`stops: ${STOPS_KV_KEY} not written (${why(e)})`));
    }
    return snaps;
  }

  /** The websocket. Returns a closer. Reconnects with backoff (Hyperliquid allows 30 new connections a minute per IP). */
  function connect(signal: AbortSignal): void {
    let attempt = 0;
    const open = () => {
      if (signal.aborted) return;
      const ws = (d.ws ?? ((u) => new WebSocket(u)))(WS_URL);
      let ping: ReturnType<typeof setInterval> | null = null;
      const onAbort = () => ws.close();
      signal.addEventListener("abort", onAbort, { once: true });
      ws.onopen = () => {
        attempt = 0;
        for (const coin of coins) ws.send(JSON.stringify({ method: "subscribe", subscription: { type: "trades", coin } }));
        ping = setInterval(() => ws.readyState === 1 && ws.send(JSON.stringify({ method: "ping" })), 30_000);
      };
      ws.onmessage = (e) => {
        lastFrameAt = now();
        try {
          const m = JSON.parse(String(e.data)) as { channel?: string; data?: unknown };
          if (m.channel === "trades") ingest(m.data);
        } catch {
          /* a malformed frame is skipped */
        }
      };
      ws.onclose = () => {
        if (ping) clearInterval(ping);
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted) return;
        counts.reconnects++;
        const wait = Math.min(60_000, 1000 * 2 ** Math.min(6, attempt++));
        setTimeout(open, wait);
      };
      ws.onerror = () => ws.close();
    };
    open();
  }

  /** The supervised loop: websocket, crawler ticks every 5s, the order pass every cfg.everyMin, pruning hourly. */
  async function run(ctx: LoopCtx): Promise<void> {
    log(`stops: ${cfg.coins.join(", ")} | crawl ${cfg.crawlWeightPerMin}/min, orders ${cfg.ordersWeightPerMin}/min, ${cfg.wallets} wallets every ${cfg.everyMin}m | ${store.path}`);
    connect(ctx.signal);
    let nextCycle = now() + 2 * 60_000; // let the crawler find some holders first
    let nextPrune = now();
    let cycling: Promise<void> | null = null;
    let lastNote = "";
    for (;;) {
      const t = now();
      flushSeen(t);
      try {
        await crawlTick();
      } catch (e) {
        ctx.fail(e);
      }
      if (!cycling && t >= nextCycle) {
        nextCycle = t + cfg.everyMin * 60_000;
        cycling = cycle(ctx.sleep)
          .then((s) => {
            lastNote = s.map((x) => `${x.coin} ${x.wallets}w ${Math.round(x.cells.reduce((a, c) => a + c.longUsd + c.shortUsd, 0) / 1e6)}M`).join(", ") || "no holders yet";
            ctx.ok(`map: ${lastNote}`);
          })
          .catch((e) => ctx.fail(e))
          .finally(() => {
            cycling = null;
          });
      }
      if (t >= nextPrune) {
        nextPrune = t + 60 * 60_000;
        try {
          const p = store.prune(t, { retentionDays: cfg.retentionDays, maxBytes: cfg.maxBytes });
          const c = store.counts();
          log(`stops: ${c.addresses} wallets (${c.polled} polled), ${c.positions} positions, ${c.snapshots} snapshots, ${(p.bytes / 1e6).toFixed(1)} MB; pruned ${p.snapshots} snapshots, ${p.addresses} idle wallets; last hour ${counts.trades} trades, ${counts.polls} position polls (${counts.pollFails} failed), ${counts.orderPolls} order polls (${counts.orderFails} failed), ${counts.reconnects} reconnects`);
          Object.assign(counts, { trades: 0, polls: 0, pollFails: 0, orderPolls: 0, orderFails: 0, reconnects: 0 });
        } catch (e) {
          ctx.fail(e);
        }
      }
      const wsAge = lastFrameAt ? Math.round((now() - lastFrameAt) / 1000) : null;
      ctx.beat(`${lastNote ? `map: ${lastNote}; ` : ""}ws ${wsAge == null ? "waiting" : `${wsAge}s`}`);
      if (!(await ctx.sleep(TICK_MS))) break;
    }
    if (cycling) await (cycling as Promise<void>).catch(() => {});
  }

  return { run, ingest, flushSeen, crawlTick, cycle, counts };
}

/** For the HTTP read: the newest `limit` measured liquidation maps of a coin with their cells. */
export function liqHistoryOf(store: StopStore, coin: string, limit: number): Array<LiqLatestCoin & { cells: LiqSnapshot["cells"] }> {
  const snaps = store.liqSnapshots(coin.toUpperCase(), limit);
  return liqLatestOf(snaps).map((l, i) => ({ ...l, cells: snaps[i]!.cells }));
}

/** For the HTTP read: the newest `limit` snapshots of a coin with their clusters. */
export function historyOf(store: StopStore, coin: string, limit: number): Array<StopsLatestCoin & { cells: Snapshot["cells"] }> {
  const snaps = store.snapshots(coin.toUpperCase(), limit);
  const lines = latestOf(snaps);
  return lines.map((l, i) => ({ ...l, cells: snaps[i]!.cells }));
}
