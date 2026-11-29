// The novelty detector (docs/radar-watch.md "Novelty"; hypertrade's src/server/platform/novelty.ts and FEATURES.md §4):
// has this market ever been here? Once per closed UTC daily bar, every asset of radar/assets.json plus the breadth
// sweep's top 20 by 24h volume is read against its own whole Hyperliquid history (every closed daily bar since listing,
// the bar itself excluded, at least 365 of them). A feature strictly beyond its all-history min or max is a novelty.
//
//   price/activity  ret(7)          7-bar close-to-close return
//                   rv5to60         5-bar realised vol / 60-bar realised vol (log returns, sample sd)
//                   vol_x           the bar's volume / mean volume of the prior 20 bars
//   funding         funding_apr(7)  mean hourly funding of the last 7 days, as % APR (all 7 days known)
//                   funding_z90     the day's mean funding in sample sigmas of the prior 90 days (≥ 60 known)
//
// OI features are left out: Hyperliquid serves no OI history. A feature needs 90 past values or it is not judged.
//
// Only new extremes go out: one queue item per market and bar, `low` with one feature beyond its history (never a wake,
// wake.ts) and `medium` with two or more (a joint extreme, which follows the queue's drain rules). At most 3 a day, the
// most extreme first; a market that went out in the last 3 days is held back. Facts only, never a verdict.
//
// Cost (NoveltyJob): one daily candleSnapshot per market per day (Hyperliquid serves every daily bar in one call) and
// fundingHistory paged forward from where the market's cache ends, so one page a market a day once warm. The cache (each
// market's daily mean funding since listing) and the job's state are one store key, written once a day when the day's
// pass ends; a cold cache is paged in over several ticks (NOVELTY.callsPerTick) so the tick never bursts past
// Hyperliquid's weight budget.
import type { Fetch } from "../http.ts";
import { hlCandles, hlFundingPage } from "../sources/hyperliquid.ts";
import { aprFromHourly, mean, round } from "../stats.ts";
import type { Bar, HlCtx } from "../types.ts";
import { BREADTH } from "./breadth.ts";
import type { RadarEvent, Severity } from "./types.ts";

const DAY = 86_400_000;

export const NOVELTY = {
  /** Closed daily bars a market needs, the bar included. */
  minBars: 365,
  /** Past measurable values a feature needs to be judged. */
  minFeatureHistory: 90,
  /** A market that went out is held back this many days. */
  cooldownDays: 3,
  /** Items a day at most. */
  dayCap: 3,
  /** The breadth sweep's top markets by 24h volume added to the watch list. */
  top: 20,
  /** Hyperliquid calls the job may make in one tick (candles and funding pages): 6 funding pages weigh about 270 of
   * Hyperliquid's 1,200 a minute, on top of the tick's own reads. */
  callsPerTick: 6,
  /** Ticks a market's failed read is tried again before it is skipped (candles) or judged on price alone (funding). */
  maxTries: 3,
  /** A market's funding cache is dropped once it has been out of the universe this many days. */
  keepDays: 30,
} as const;
export type NoveltyCfg = { minBars: number; minFeatureHistory: number; cooldownDays: number; dayCap: number; top: number; callsPerTick: number; maxTries: number; keepDays: number };

export const NOVELTY_KEY = "watch:novelty";

export type Family = "price" | "funding";
export const FEATURES: Array<{ id: string; family: Family }> = [
  { id: "ret(7)", family: "price" },
  { id: "rv5to60", family: "price" },
  { id: "vol_x", family: "price" },
  { id: "funding_apr(7)", family: "funding" },
  { id: "funding_z90", family: "funding" },
];

/** Aligned daily columns, one row per closed UTC day (t = day start, ms). `f`: the day's mean hourly funding rate,
 * null where unknown. */
export type NoveltyDaily = { t: number[]; c: number[]; v: number[]; f: Array<number | null> };

const ok = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);
const r4 = (x: number) => round(x, 4);
const sd = (xs: number[]) => {
  if (xs.length < 2) return NaN;
  const m = mean(xs);
  return Math.sqrt(xs.reduce((s, x) => s + (x - m) ** 2, 0) / (xs.length - 1));
};

/** Feature `id` at bar i; null where its inputs do not cover the bar. */
export function featureAt(d: NoveltyDaily, id: string, i: number): number | null {
  const { c, v, f } = d;
  const rv = (n: number) => (i >= n ? sd(Array.from({ length: n }, (_, k) => Math.log(c[i - k]! / c[i - k - 1]!))) : null);
  let x: number | null = null;
  if (id === "ret(7)") x = i >= 7 ? c[i]! / c[i - 7]! - 1 : null;
  else if (id === "vol_x") x = i >= 20 ? v[i]! / mean(v.slice(i - 20, i)) : null;
  else if (id === "rv5to60") {
    const a = rv(5);
    const b = rv(60);
    x = a != null && b != null ? a / b : null;
  } else if (id === "funding_apr(7)") {
    const w = f.slice(i - 6, i + 1);
    x = i >= 6 && w.every(ok) ? aprFromHourly(mean(w as number[])) : null;
  } else if (id === "funding_z90") {
    const w = f.slice(Math.max(0, i - 90), i).filter(ok);
    const s = sd(w);
    x = w.length >= 60 && ok(f[i]) && s > 0 ? (f[i]! - mean(w)) / s : null;
  }
  return ok(x) ? x : null;
}

export type NoveltyFeature = { id: string; family: Family; value: number; histMin: number; histMax: number; /** Past values it was judged against. */ bars: number };

const seriesCache = new WeakMap<NoveltyDaily, Map<string, Array<number | null>>>();
function series(d: NoveltyDaily, id: string): Array<number | null> {
  const m = seriesCache.get(d) ?? seriesCache.set(d, new Map()).get(d)!;
  return m.get(id) ?? m.set(id, d.c.map((_, i) => featureAt(d, id, i))).get(id)!;
}

/** Bar `i` (default: the last) against every earlier bar: the features strictly beyond their historical min or max
 * (equal is not beyond), and what was not judged and why. */
export function detect(d: NoveltyDaily, i = d.c.length - 1, cfg: NoveltyCfg = NOVELTY): { features: NoveltyFeature[]; skipped: string[] } {
  if (i + 1 < cfg.minBars) return { features: [], skipped: [`${i + 1} closed daily bars, needs ${cfg.minBars}`] };
  const features: NoveltyFeature[] = [];
  const skipped: string[] = [];
  for (const { id, family } of FEATURES) {
    const s = series(d, id);
    const val = s[i];
    if (val == null) {
      skipped.push(`${id}: not measurable on the bar`);
      continue;
    }
    let lo = Infinity;
    let hi = -Infinity;
    let n = 0;
    for (let k = 0; k < i; k++) {
      const x = s[k];
      if (x == null) continue;
      n++;
      if (x < lo) lo = x;
      if (x > hi) hi = x;
    }
    if (n < cfg.minFeatureHistory) {
      skipped.push(`${id}: ${n} past values, needs ${cfg.minFeatureHistory}`);
      continue;
    }
    if (val > hi || val < lo) features.push({ id, family, value: r4(val), histMin: r4(lo), histMax: r4(hi), bars: n });
  }
  return { features, skipped };
}

/** A market the job reads: `coin` its Hyperliquid name, `label` what events call it (the asset's symbol for the watch
 * list, the Hyperliquid name otherwise), `rank` its place by 24h volume (ties in admission go to the lower). */
export type NoveltyCoin = { coin: string; label: string; rank: number; source: "watch" | "breadth" };
export type NoveltyHit = NoveltyCoin & { features: NoveltyFeature[] };

/** The markets for a day's pass: every watched asset, then the top `top` other markets by 24h volume (at least the
 * breadth sweep's $1M floor) among the contexts the tick read. Ranked by 24h volume over the union. */
export function noveltyUniverse(assets: Array<{ symbol: string; hl: string }>, markets: HlCtx[], cfg: Pick<NoveltyCfg, "top"> = NOVELTY): NoveltyCoin[] {
  const vol = new Map(markets.map((m) => [m.coin, Number.isFinite(m.dayNtlVlm) ? m.dayNtlVlm : 0]));
  const mine = new Set(assets.map((a) => a.hl));
  const others = markets
    .filter((m) => !mine.has(m.coin) && m.mark > 0 && (vol.get(m.coin) ?? 0) >= BREADTH.minVolUsd)
    .sort((a, b) => (vol.get(b.coin) ?? 0) - (vol.get(a.coin) ?? 0) || (a.coin < b.coin ? -1 : 1))
    .slice(0, cfg.top);
  const all: Array<Omit<NoveltyCoin, "rank">> = [...assets.map((a) => ({ coin: a.hl, label: a.symbol, source: "watch" as const })), ...others.map((m) => ({ coin: m.coin, label: m.coin, source: "breadth" as const }))];
  const order = [...all].sort((a, b) => (vol.get(b.coin) ?? -1) - (vol.get(a.coin) ?? -1));
  return all.map((x) => ({ ...x, rank: order.indexOf(x) }));
}

export const barDate = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const dayMs = (bar: string) => Date.parse(`${bar}T00:00:00Z`);
/** The newest closed UTC daily bar at `now`. */
export const closedBar = (now: number) => barDate(Math.floor(now / DAY) * DAY - DAY);

/**
 * Which hits of one bar go out. Most extreme first: more features beyond their history, then the lower volume rank. A
 * market that went out within cooldownDays before the bar is held back; past dayCap the rest are held back. `pushed`
 * (market → bar it last went out) is updated in place and pruned of entries past the cooldown.
 */
export function admit(bar: string, hits: NoveltyHit[], pushed: Record<string, string>, cfg: NoveltyCfg = NOVELTY): { out: NoveltyHit[]; held: Array<{ coin: string; why: "cooldown" | "day_cap" }> } {
  const t = dayMs(bar);
  const out: NoveltyHit[] = [];
  const held: Array<{ coin: string; why: "cooldown" | "day_cap" }> = [];
  for (const h of [...hits].sort((a, b) => b.features.length - a.features.length || a.rank - b.rank)) {
    const last = pushed[h.coin];
    if (last != null && last !== bar && t - dayMs(last) < cfg.cooldownDays * DAY) held.push({ coin: h.coin, why: "cooldown" });
    else if (out.length >= cfg.dayCap) held.push({ coin: h.coin, why: "day_cap" });
    else {
      out.push(h);
      pushed[h.coin] = bar;
    }
  }
  for (const [k, b] of Object.entries(pushed)) if (t - dayMs(b) >= cfg.cooldownDays * DAY) delete pushed[k];
  return { out, held };
}

const signed = (x: number, dp: number) => `${x > 0 ? "+" : ""}${x.toFixed(dp)}`;
function fmt(id: string, x: number): string {
  if (id === "ret(7)") return `${signed(x * 100, 1)}%`;
  if (id === "funding_apr(7)") return `${signed(x, 1)}% APR`;
  if (id === "funding_z90") return `${signed(x, 1)}σ`;
  return `${x.toFixed(2)}x`;
}

/** One queue item per admitted hit. Its time is the bar's close, so the same hit queued twice is one item (queue.ts
 * signalId). Low with one feature, medium with two or more. */
export function noveltyEvent(h: NoveltyHit, bar: string): RadarEvent {
  const close = dayMs(bar) + DAY;
  const severity: Severity = h.features.length >= 2 ? "medium" : "low";
  const parts = h.features.map((f) => `${f.id} ${fmt(f.id, f.value)} (history ${fmt(f.id, f.histMin)} to ${fmt(f.id, f.histMax)})`);
  const bars = Math.max(...h.features.map((f) => f.bars));
  return {
    id: `${close.toString(36)}-n${h.rank}`,
    t: new Date(close).toISOString(),
    coin: h.label,
    kind: "novelty",
    severity,
    pastCut: h.features.length,
    text: `${h.label} daily bar ${bar} beyond its whole history (${bars} bars): ${parts.join("; ")}`,
    facts: { bar, hl: h.coin, source: h.source, features: h.features, families: [...new Set(h.features.map((f) => f.family))] },
  };
}

// ---------- funding cache ----------

/** A market's daily mean funding since listing: `f[k]` is day `from + k` as the mean hourly rate × 1e9, rounded (null:
 * no settlement that day); `next` is where the next fundingHistory page starts (the start of a day not yet complete);
 * `seen` the last bar the market was in a pass. */
export type FundingCache = { from: number; f: Array<number | null>; next: number; seen: string };
const SCALE = 1e9;

/** One fundingHistory page merged in. Only whole days are kept: a full page's last day may be cut, so the next page
 * starts at that day again; a short page reached the present, and today (not closed) is left for tomorrow. */
export function mergeFunding(cache: FundingCache | undefined, rows: Array<{ t: number; r: number }>, now: number, full: boolean, seen: string): FundingCache {
  const today = Math.floor(now / DAY) * DAY;
  const days = new Map<number, { s: number; n: number }>();
  for (const x of rows) {
    if (!ok(x.r) || x.t >= today) continue;
    const d = Math.floor(x.t / DAY) * DAY;
    const g = days.get(d) ?? days.set(d, { s: 0, n: 0 }).get(d)!;
    g.s += x.r;
    g.n++;
  }
  const keys = [...days.keys()].sort((a, b) => a - b);
  let next = today;
  if (full && keys.length > 1) {
    next = keys.at(-1)!;
    days.delete(next);
  } else if (full && rows.length) next = Math.max(...rows.map((x) => x.t)) + 1;
  const c: FundingCache = cache ? { ...cache, f: [...cache.f] } : { from: keys[0] ?? today, f: [], next: 0, seen };
  if (!cache && keys.length) c.from = keys[0]!;
  for (const [d, g] of days) {
    if (d < c.from) {
      c.f = [...Array.from({ length: (c.from - d) / DAY }, () => null), ...c.f];
      c.from = d;
    }
    const k = (d - c.from) / DAY;
    while (c.f.length < k) c.f.push(null);
    c.f[k] = Math.round((g.s / g.n) * SCALE);
  }
  c.next = Math.max(cache?.next ?? 0, next);
  c.seen = seen;
  return c;
}

/** The cache holds every settlement up to the end of `bar`. */
export const fundingCovers = (c: FundingCache | undefined, bar: string) => !!c && c.next >= dayMs(bar) + DAY;

/** Closed daily bars up to and including `bar`, with the cached funding aligned to them. */
export function dailyOf(bars: Bar[], cache: FundingCache | undefined, bar: string): NoveltyDaily {
  const end = dayMs(bar);
  const b = bars.filter((x) => x.t <= end && x.c > 0).sort((x, y) => x.t - y.t);
  const fAt = (t: number) => {
    if (!cache) return null;
    const k = (Math.floor(t / DAY) * DAY - cache.from) / DAY;
    const x = k >= 0 ? cache.f[k] : null;
    return x == null ? null : x / SCALE;
  };
  return { t: b.map((x) => x.t), c: b.map((x) => x.c), v: b.map((x) => x.v), f: b.map((x) => fAt(x.t)) };
}

// ---------- the daily job ----------

export type NoveltyPass = { bar: string; coins: NoveltyCoin[]; done: string[]; hits: NoveltyHit[]; notes: string[]; /** Failed reads per market this pass. */ fails: Record<string, number> };
/** Stored under NOVELTY_KEY: the last bar whose pass ended, the markets that went out lately (cooldown), every market's
 * funding cache, and the pass in progress (kept in the process and its local state file, written to the store only
 * once the pass ends, by which time it is null). */
export type NoveltyState = { v: 1; bar: string | null; pushed: Record<string, string>; funding: Record<string, FundingCache>; pass: NoveltyPass | null };
export const emptyNovelty = (): NoveltyState => ({ v: 1, bar: null, pushed: {}, funding: {}, pass: null });

export const isNoveltyState = (x: unknown): x is NoveltyState => !!x && typeof x === "object" && (x as NoveltyState).v === 1 && typeof (x as NoveltyState).funding === "object";

/** The later of two states (the local file and the store): the one with the newer finished bar; the local one on a tie
 * (it may hold a pass in progress). */
export function newerNovelty(local: NoveltyState | null, stored: NoveltyState | null): NoveltyState {
  if (!local) return stored ?? emptyNovelty();
  if (!stored) return local;
  return (stored.bar ?? "") > (local.bar ?? "") ? stored : local;
}

/** The bar a pass is owed for at `now`, or null when the newest closed bar is done. A watch that was down for days
 * judges only the newest bar: the old ones are history by then. */
export function noveltyDue(s: NoveltyState, now: number): string | null {
  const bar = closedBar(now);
  return s.bar != null && s.bar >= bar ? null : bar;
}

export type NoveltyIo = {
  /** Every daily candle Hyperliquid has for the market. */
  candles: (coin: string) => Promise<Bar[]>;
  /** One fundingHistory page from `start` (ms); `full` when it came back at the page size (more may follow). */
  fundingPage: (coin: string, start: number) => Promise<{ rows: Array<{ t: number; r: number }>; full: boolean }>;
};

/** The job's Hyperliquid reads: every daily candle (HL keeps the last 5000 of an interval, more than any market's age),
 * and fundingHistory pages. */
export const noveltyIo = (f: Fetch, now: () => number = Date.now): NoveltyIo => ({
  candles: (coin) => hlCandles(coin, "1d", 5000 * 24, f, now()),
  fundingPage: (coin, start) => hlFundingPage(coin, start, f),
});

export type NoveltyStep = {
  state: NoveltyState;
  /** The day's items, once the pass ends (empty before). */
  events: RadarEvent[];
  /** The pass ended this tick: write the state to the store. */
  finished: boolean;
  /** Hyperliquid calls made. */
  calls: number;
  note: string;
};

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * One tick of the job: nothing when the newest closed bar is done; else it starts or resumes that bar's pass and spends
 * at most `callsPerTick` Hyperliquid calls on it, one market after another (its daily candles, then funding pages until
 * the cache covers the bar). A market under minBars bars needs no funding and is done after its candles. When every
 * market is done the hits are admitted and the items returned. `bars` holds candles between ticks of one pass (memory
 * only: a restart fetches them again). `universe` is called once, when the pass starts.
 */
export async function noveltyStep(prev: NoveltyState, universe: () => NoveltyCoin[], io: NoveltyIo, now: number, bars: Map<string, Bar[]>, cfg: NoveltyCfg = NOVELTY): Promise<NoveltyStep> {
  const bar = noveltyDue(prev, now);
  if (!bar) return { state: prev, events: [], finished: false, calls: 0, note: `done for ${prev.bar}` };
  const s: NoveltyState = { ...prev, pushed: { ...prev.pushed }, funding: { ...prev.funding } };
  if (!s.pass || s.pass.bar !== bar) {
    s.pass = { bar, coins: universe(), done: [], hits: [], notes: [], fails: {} };
    bars.clear();
  } else s.pass = { ...s.pass, done: [...s.pass.done], hits: [...s.pass.hits], notes: [...s.pass.notes], fails: { ...(s.pass.fails ?? {}) } };
  const p = s.pass;
  let calls = 0;
  // A failed read stops the tick (Hyperliquid is most likely refusing for weight) and is tried again next tick; after
  // maxTries a market is skipped (candles) or judged on price alone (funding), and the pass goes on.
  const failed = (c: NoveltyCoin) => (p.fails[c.coin] = (p.fails[c.coin] ?? 0) + 1) >= cfg.maxTries;
  for (const c of p.coins) {
    if (p.done.includes(c.coin)) continue;
    if (calls >= cfg.callsPerTick) break;
    if (!bars.has(c.coin)) {
      calls++;
      try {
        bars.set(c.coin, await io.candles(c.coin));
      } catch (e) {
        if (!failed(c)) break;
        p.notes.push(`${c.label}: candles failed (${errText(e)})`);
        p.done.push(c.coin);
        continue;
      }
    }
    const closed = bars.get(c.coin)!.filter((b) => b.t <= dayMs(bar));
    if (closed.at(-1)?.t !== dayMs(bar) || closed.length < cfg.minBars) {
      p.notes.push(closed.at(-1)?.t !== dayMs(bar) ? `${c.label}: no ${bar} bar` : `${c.label}: ${closed.length} daily bars`);
      p.done.push(c.coin);
      bars.delete(c.coin);
      continue;
    }
    let fundingNote = "";
    let stop = false;
    while (!fundingCovers(s.funding[c.coin], bar) && calls < cfg.callsPerTick) {
      calls++;
      let page: Awaited<ReturnType<NoveltyIo["fundingPage"]>>;
      try {
        page = await io.fundingPage(c.coin, s.funding[c.coin]?.next ?? 0);
      } catch (e) {
        if (failed(c)) fundingNote = `${c.label}: funding failed (${errText(e)}), judged on price`;
        else stop = true;
        break;
      }
      const before = s.funding[c.coin]?.next ?? -1;
      s.funding[c.coin] = mergeFunding(s.funding[c.coin], page.rows, now, page.full, bar);
      if (s.funding[c.coin]!.next <= before) {
        fundingNote = `${c.label}: funding history stalled, judged on what is cached`;
        break;
      }
    }
    if (stop || (!fundingNote && !fundingCovers(s.funding[c.coin], bar))) break; // resume next tick
    if (fundingNote) p.notes.push(fundingNote);
    if (s.funding[c.coin]) s.funding[c.coin] = { ...s.funding[c.coin]!, seen: bar };
    const { features } = detect(dailyOf(closed, s.funding[c.coin], bar), undefined, cfg);
    if (features.length) p.hits.push({ ...c, features });
    p.done.push(c.coin);
    bars.delete(c.coin);
  }
  const left = p.coins.length - p.done.length;
  if (left) return { state: s, events: [], finished: false, calls, note: `${bar}: ${p.done.length}/${p.coins.length} markets read, ${calls} call(s)` };

  const { out, held } = admit(bar, p.hits, s.pushed, cfg);
  for (const [k, f] of Object.entries(s.funding)) if (dayMs(bar) - dayMs(f.seen) > cfg.keepDays * DAY) delete s.funding[k];
  const events = out.map((h) => noveltyEvent(h, bar));
  const heldNote = held.length ? `, held ${held.map((h) => `${h.coin} (${h.why})`).join(", ")}` : "";
  const skipped = p.notes.length ? `; skipped ${p.notes.length} (${p.notes.slice(0, 4).join("; ")}${p.notes.length > 4 ? "; ..." : ""})` : "";
  s.bar = bar;
  s.pass = null;
  bars.clear();
  return { state: s, events, finished: true, calls, note: `${bar}: ${p.coins.length} markets, ${p.hits.length} hit(s), ${events.length} queued${heldNote}${skipped}` };
}

// ---------- replay ----------

export type NoveltyReplay = {
  days: number;
  /** Per bar: hits found, items queued (low and medium), and the held back. */
  perDay: Array<{ bar: string; hits: number; low: number; medium: number; held: number }>;
  events: RadarEvent[];
};

/** The detector and the admission over the last `days` closed bars of every market, oldest first, as the live job would
 * have run them: the measured rate. `dailies` maps a market to its whole daily history (funding aligned). */
export function replayNovelty(dailies: Array<{ coin: NoveltyCoin; d: NoveltyDaily }>, days: number, cfg: NoveltyCfg = NOVELTY): NoveltyReplay {
  const last = Math.max(...dailies.map((x) => x.d.t.at(-1) ?? 0));
  const pushed: Record<string, string> = {};
  const perDay: NoveltyReplay["perDay"] = [];
  const events: RadarEvent[] = [];
  for (let k = days - 1; k >= 0; k--) {
    const t = last - k * DAY;
    const bar = barDate(t);
    const hits: NoveltyHit[] = [];
    for (const { coin, d } of dailies) {
      const i = d.t.indexOf(t);
      if (i < 0) continue;
      const { features } = detect(d, i, cfg);
      if (features.length) hits.push({ ...coin, features });
    }
    const { out, held } = admit(bar, hits, pushed, cfg);
    const ev = out.map((h) => noveltyEvent(h, bar));
    events.push(...ev);
    perDay.push({ bar, hits: hits.length, low: ev.filter((e) => e.severity === "low").length, medium: ev.filter((e) => e.severity === "medium").length, held: held.length });
  }
  return { days, perDay, events };
}
