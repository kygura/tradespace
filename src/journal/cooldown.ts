// The cooldown after a stop-out, kept in KV ("journal:cooldown") so it survives a reload and a cold instance. A trade
// that closes at a loss locks its coin for `coinCooldownHours` from the close; the second stop-out in one UTC day locks
// every new entry until the later of the two firms' next daily resets (00:30 UTC). Each stop-out is recorded once, by
// trade id, so a repeat Propr sync or a second page load never counts it twice. There is no override.
import { RESET_OFFSET, type AcctId } from "./firms.ts";
import type { Row } from "./engine.ts";
import type { Limits } from "./limits.ts";
import type { Kv } from "./store.ts";

export const COOLDOWN_KEY = "journal:cooldown";

const HOUR = 3_600_000;
const DAY = 86_400_000;
/** How far back a close can still matter: the longest coin lock (48 h) covers the day lock too. */
const LOOKBACK = 48 * HOUR;
const SEEN_MAX = 500;

export type StopOut = { tradeId: string; pair: string; account: AcctId; closed: string; until: string };
export type CooldownDoc = { stops: StopOut[]; day: { until: string; tradeIds: string[] } | null; seen: string[] };
/** What the page and the checks see: active locks only. */
export type CooldownView = { coins: Array<{ pair: string; until: string; tradeId: string }>; day: { until: string; tradeIds: string[] } | null };

export const emptyCooldown = (): CooldownDoc => ({ stops: [], day: null, seen: [] });

const t = (s: string | null | undefined) => {
  const v = s ? Date.parse(s) : NaN;
  return Number.isFinite(v) ? v : null;
};
const iso = (ms: number) => new Date(ms).toISOString();
const utcDay = (ms: number) => iso(ms).slice(0, 10);

export function cleanCooldown(raw: unknown): CooldownDoc {
  const r = (raw && typeof raw === "object" ? raw : {}) as Partial<CooldownDoc>;
  const stops = Array.isArray(r.stops) ? r.stops.filter((s) => s && typeof s.tradeId === "string" && t(s.closed) != null && t(s.until) != null) : [];
  const day = r.day && t(r.day.until) != null && Array.isArray(r.day.tradeIds) ? { until: r.day.until, tradeIds: r.day.tradeIds.map(String) } : null;
  const seen = Array.isArray(r.seen) ? r.seen.map(String) : [];
  return { stops, day, seen };
}

/** The later of the two firms' next daily resets after `at`. */
export function nextReset(at: number): number {
  return Math.max(...(Object.values(RESET_OFFSET) as number[]).map((f) => Date.parse(iso(at - f).slice(0, 10) + "T00:00:00Z") + f + DAY));
}

/** Drop locks that are over; keep today's stop-outs so a second one today still counts. */
export function prune(doc: CooldownDoc, now: number): CooldownDoc {
  return {
    stops: doc.stops.filter((s) => t(s.until)! > now || now - t(s.closed)! < LOOKBACK),
    day: doc.day && t(doc.day.until)! > now ? doc.day : null,
    seen: doc.seen.slice(-SEEN_MAX),
  };
}

/** Add every losing close in `rows` not yet recorded. Pure: returns the new doc and whether anything changed. */
export function applyStops(doc: CooldownDoc, rows: Row[], G: Limits, now: number): { doc: CooldownDoc; changed: boolean } {
  const seen = new Set(doc.seen);
  const fresh = rows
    .filter((r) => r.status === "closed" && r.pnl_pct != null && r.pnl_pct < 0 && !seen.has(r.id))
    .map((r) => ({ r, at: t(r.closed) }))
    .filter((x): x is { r: Row; at: number } => x.at != null && x.at <= now + 60_000 && now - x.at < LOOKBACK)
    .sort((a, b) => a.at - b.at);
  if (!fresh.length) return { doc, changed: false };
  const out: CooldownDoc = { stops: doc.stops.slice(), day: doc.day ? { ...doc.day, tradeIds: doc.day.tradeIds.slice() } : null, seen: doc.seen.slice() };
  for (const { r, at } of fresh) {
    out.seen.push(r.id);
    out.stops.push({ tradeId: r.id, pair: r.pair, account: r.account, closed: iso(at), until: iso(at + G.coinCooldownHours * HOUR) });
    const sameDay = out.stops.filter((s) => utcDay(t(s.closed)!) === utcDay(at));
    if (sameDay.length >= 2) {
      const until = nextReset(at);
      const prev = out.day ? t(out.day.until)! : 0;
      out.day = { until: iso(Math.max(prev, until)), tradeIds: [...new Set([...(prev > now ? out.day!.tradeIds : []), ...sameDay.map((s) => s.tradeId)])] };
    }
  }
  return { doc: out, changed: true };
}

/** Active locks only: one entry per coin, the latest. */
export function cooldownView(doc: CooldownDoc, now: number): CooldownView {
  const coins = new Map<string, { pair: string; until: string; tradeId: string }>();
  for (const s of doc.stops) {
    if (t(s.until)! <= now) continue;
    const cur = coins.get(s.pair);
    if (!cur || t(s.until)! > t(cur.until)!) coins.set(s.pair, { pair: s.pair, until: s.until, tradeId: s.tradeId });
  }
  return { coins: [...coins.values()].sort((a, b) => a.until.localeCompare(b.until)), day: doc.day && t(doc.day.until)! > now ? doc.day : null };
}

/** "3 h 20 min" / "12 min". */
export function timeLeft(ms: number): string {
  const min = Math.max(1, Math.ceil(ms / 60_000));
  const h = Math.floor(min / 60);
  const m = min % 60;
  return h ? (m ? `${h} h ${m} min` : `${h} h`) : `${m} min`;
}

/** The cooldown reasons for an entry on `pair`, if any. */
export function cooldownBlocks(v: CooldownView, pair: string, now: number): string[] {
  const out: string[] = [];
  const c = v.coins.find((x) => x.pair === pair);
  if (c) out.push(`${pair} is cooling down after a stop-out: ${timeLeft(Date.parse(c.until) - now)} left.`);
  if (v.day) {
    const u = Date.parse(v.day.until);
    out.push(`Two stop-outs today. No new entries until ${iso(u).slice(11, 16)} UTC (${timeLeft(u - now)} left).`);
  }
  return out;
}

// Writes to the cooldown run one after another per store, so two closes at once can't drop each other's stop-out.
const chains = new WeakMap<Kv, Promise<unknown>>();

export async function readCooldown(kv: Kv, now: number): Promise<CooldownDoc> {
  return prune(cleanCooldown(await kv.get(COOLDOWN_KEY)), now);
}

/** Record the losing closes in `rows` that aren't recorded yet, and return the doc. Writes only when something is new. */
export function recordStopOuts(kv: Kv, rows: Row[], G: Limits, now: number): Promise<CooldownDoc> {
  const run = (chains.get(kv) ?? Promise.resolve()).then(async () => {
    const before = cleanCooldown(await kv.get(COOLDOWN_KEY));
    const r = applyStops(prune(before, now), rows, G, now);
    const pruned = r.doc.stops.length !== before.stops.length || (before.day && !r.doc.day);
    if (r.changed || pruned) await kv.set(COOLDOWN_KEY, r.doc);
    return r.doc;
  });
  chains.set(kv, run.catch(() => {}));
  return run;
}
