// The stop map's pure parts (docs/stops.md), ported from hypertrade's src/server/platform/crawler.ts, priority.ts,
// stopmap.ts and stopmapLoop.ts. Parsing, ranking and bucketing only: no network, no disk.
//
// Liquidation prices show leverage; stops show intent, and they sit just past the obvious levels. Only Hyperliquid
// publishes resting trigger orders, and only per wallet, so the map is a sample: the wallets this server has seen trade
// and polled. Read it with its coverage figure.
import { z } from "zod";
import { bucketBounds, bucketIndex, type Cell } from "../watch/clusters.ts";

const Num = z.union([z.string(), z.number()]).transform(Number).pipe(z.number().finite());

// ---------- positions (clearinghouseState, weight 2) ----------

export interface PolledPosition {
  coin: string;
  /** Signed size in coins: positive long, negative short. */
  szi: number;
  entryPx: number;
  positionValue: number;
  liquidationPx: number | null;
  leverage: number | null;
}

const RawCh = z.object({ assetPositions: z.array(z.unknown()) });
const RawPos = z.object({
  position: z.object({
    coin: z.string().min(1),
    szi: Num,
    entryPx: Num,
    positionValue: Num,
    liquidationPx: Num.nullish(),
    leverage: z.object({ value: Num }).nullish(),
  }),
});

/** Defensive clearinghouseState parse: bad rows are skipped and counted, never thrown. Null when the envelope is wrong. */
export function parseClearinghouse(raw: unknown): { positions: PolledPosition[]; bad: number } | null {
  const env = RawCh.safeParse(raw);
  if (!env.success) return null;
  const positions: PolledPosition[] = [];
  const seen = new Set<string>();
  let bad = 0;
  for (const row of env.data.assetPositions) {
    const r = RawPos.safeParse(row);
    const p = r.success ? r.data.position : null;
    if (!p || p.szi === 0 || !(p.entryPx > 0) || !(p.positionValue >= 0) || seen.has(p.coin)) {
      bad++;
      continue;
    }
    seen.add(p.coin);
    positions.push({
      coin: p.coin,
      szi: p.szi,
      entryPx: p.entryPx,
      positionValue: p.positionValue,
      liquidationPx: p.liquidationPx != null && p.liquidationPx > 0 ? p.liquidationPx : null,
      leverage: p.leverage && p.leverage.value > 0 ? p.leverage.value : null,
    });
  }
  return { positions, bad };
}

// ---------- crawl priority ----------

export interface Candidate {
  address: string;
  /** Last trade seen on the websocket, ms. */
  lastSeen: number;
  /** Last clearinghouseState poll, ms; null when never polled. */
  polledAt: number | null;
  /** Notional in the tracked coins at the last poll. */
  notionalUsd: number;
  positionCount: number;
  /** Nearest liquidation as a fraction of mark at the last poll; null when none. */
  minLiqDist: number | null;
}

const IDLE_INTERVAL_MIN = 60;
/** proximity = 1 / clamp(minLiqDist, MIN_DIST, 1): a 1% distance scores 100, a 30% one 3.3. No liquidation price scores 1. */
const MIN_DIST = 0.01;

export function priority(c: Candidate, now: number): number {
  const age = c.polledAt ? Math.max(1, (now - c.polledAt) / 1000) : 1;
  const dist = c.minLiqDist == null || !Number.isFinite(c.minLiqDist) ? 1 : Math.min(1, Math.max(MIN_DIST, c.minLiqDist));
  return Math.max(0, Number.isFinite(c.notionalUsd) ? c.notionalUsd : 0) * (1 / dist) * age;
}

/**
 * hypertrade's crawl order:
 *   0. never polled (largest last-known notional first, then most recently seen)
 *   1. overdue: holds positions and was polled ≥ maxAgeMin ago; these outrank every fresher wallet, by priority
 *   2. the rest of the active wallets by priority = notional × proximity × staleness
 *   3. idle wallets (no position, no trade since the last poll) once their idle interval passed, stalest first
 * Idle wallets not yet due are left out. An idle wallet that traded after its last poll counts as active.
 */
export function rankCandidates<T extends Candidate>(candidates: T[], now: number, o: { maxAgeMin: number; idleIntervalMin?: number }): T[] {
  const idleMs = (o.idleIntervalMin ?? IDLE_INTERVAL_MIN) * 60_000;
  const maxMs = o.maxAgeMin * 60_000;
  const tier = (c: T): number | null => {
    if (c.polledAt == null) return 0;
    const age = now - c.polledAt;
    const active = c.positionCount > 0 || c.lastSeen > c.polledAt;
    if (!active) return age >= idleMs ? 3 : null;
    return age >= maxMs ? 1 : 2;
  };
  const keyed = candidates.flatMap((c) => {
    const t = tier(c);
    return t == null ? [] : [{ c, t, p: priority(c, now) }];
  });
  return keyed
    .sort(
      (a, b) =>
        a.t - b.t ||
        (a.t === 0 ? b.c.notionalUsd - a.c.notionalUsd || b.c.lastSeen - a.c.lastSeen : a.t === 3 ? (a.c.polledAt ?? 0) - (b.c.polledAt ?? 0) : b.p - a.p) ||
        (a.c.address < b.c.address ? -1 : 1),
    )
    .map((k) => k.c);
}

// ---------- stops (frontendOpenOrders, weight 20) ----------

const RawOrder = z.object({
  coin: z.string().min(1),
  /** A = ask (sell), B = bid (buy). */
  side: z.enum(["A", "B"]),
  sz: Num,
  triggerPx: Num,
  isTrigger: z.boolean(),
  orderType: z.string(),
  reduceOnly: z.boolean().optional(),
  isPositionTpsl: z.boolean().optional(),
});

export interface StopOrder {
  coin: string;
  /** The position the stop closes: a sell stop closes a long, a buy stop a short. */
  closes: "long" | "short";
  triggerPx: number;
  /** Order size in coins; 0 on a position TP/SL, which closes the whole position. */
  sz: number;
}

/**
 * The reduce-only stops ("Stop Market", "Stop Limit", position stop-losses) in a frontendOpenOrders answer. Take profits,
 * plain limits and non-reduce-only triggers (a stop entry opens a position, it clears none) are dropped. Bad rows are
 * skipped and counted; null when the envelope is not an array.
 */
export function parseStopOrders(raw: unknown): { stops: StopOrder[]; bad: number } | null {
  if (!Array.isArray(raw)) return null;
  const stops: StopOrder[] = [];
  let bad = 0;
  for (const row of raw) {
    const r = RawOrder.safeParse(row);
    if (!r.success) {
      bad++;
      continue;
    }
    const o = r.data;
    if (!o.isTrigger || !o.orderType.startsWith("Stop") || !(o.reduceOnly || o.isPositionTpsl) || !(o.triggerPx > 0) || o.sz < 0) continue;
    stops.push({ coin: o.coin, closes: o.side === "A" ? "long" : "short", triggerPx: o.triggerPx, sz: o.sz });
  }
  return { stops, bad };
}

/**
 * One coin's stops on the 25 bp grid of src/watch/clusters.ts: notional = size × trigger price (a whole-position stop
 * takes the wallet's position size from `positionSz`). Long stops below mark, short stops above, within
 * mark × (1 ± rangePct); a stop on the wrong side of mark is about to fire or stale and is dropped. Cells sorted by idx.
 */
export function bucketStops(stops: Array<StopOrder & { positionSz?: number | null }>, o: { mark: number; bucketBps: number; rangePct: number }): Cell[] {
  const { mark, bucketBps, rangePct } = o;
  const cells = new Map<number, Cell>();
  for (const s of stops) {
    const px = s.triggerPx;
    if (px < mark * (1 - rangePct) || px > mark * (1 + rangePct)) continue;
    if (s.closes === "long" ? px >= mark : px <= mark) continue;
    const size = s.sz > 0 ? s.sz : Math.abs(s.positionSz ?? 0);
    if (!(size > 0)) continue;
    const idx = bucketIndex(px, bucketBps);
    const c = cells.get(idx) ?? { idx, ...bucketBounds(idx, bucketBps), longUsd: 0, shortUsd: 0 };
    if (s.closes === "long") c.longUsd += size * px;
    else c.shortUsd += size * px;
    cells.set(idx, c);
  }
  return [...cells.values()].sort((a, b) => a.idx - b.idx);
}

/** The wallets to ask for orders: those holding a position in `coins`, by their notional in them, largest first. */
export function walletsToPoll(positions: Array<{ address: string; coin: string; positionValue: number }>, coins: ReadonlySet<string>, max: number): string[] {
  const sum = new Map<string, number>();
  for (const p of positions) if (coins.has(p.coin)) sum.set(p.address, (sum.get(p.address) ?? 0) + p.positionValue);
  return [...sum]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, max)
    .map(([a]) => a);
}

/**
 * Coverage: tracked notional over both sides of open interest (OI counts one side, so longs + shorts = 2 × OI × mark).
 * 0.1 means the wallets behind the map hold a tenth of the coin's Hyperliquid positions. Null without OI.
 */
export function coverage(trackedUsd: number, oiCoins: number, mark: number): number | null {
  const both = 2 * oiCoins * mark;
  return both > 0 ? Math.min(1, trackedUsd / both) : null;
}
