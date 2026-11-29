// The breadth sweep: once an hour, every live perp on the dexes the watch already reads (the main perps and each HIP-3
// dex an asset of radar/assets.json trades on), from the metaAndAssetCtxs answers the tick already holds. hypertrade's
// radar scan (src/server/radar/scan.ts) cut down to what can wake a look at a market the watch does not track: a 24h
// mover past a robust z of its dex's cross-section, 24h volume a multiple of its own recent days, a market at its OI
// cap, a new listing, a new entrant into the top N by volume. Pure: markets, caps and the previous state in; events and
// the next state out.
//
// Every event is `low`: queued for the routine to read on its next wake, never a wake by itself (wake.ts). One event per
// market per sweep carrying every flag it newly raised; each flag at most once per market per UTC day (`fired`). The
// assets the watch tracks are left out (their own triggers cover them) but still count in the cross-section and ranks.
//
// State (`BreadthState`) is the daily volume table the volume and rank reads need, the markets and dexes already seen
// (for new listings) and when it last ran. The watch keeps it in memory and writes it on the signal queue's document
// with the tick's signals (queue.ts `breadth`), so it costs no store command of its own; a fresh process seeds from it.
import { median, robustSigma, round } from "../stats.ts";
import type { HlCtx } from "../types.ts";
import type { RadarEvent } from "./types.ts";

export const BREADTH = {
  /** Floor for movers, volume spikes and ranks: below it a print is noise (hypertrade's minVolUsd). */
  minVolUsd: 1_000_000,
  /** An OI-cap market needs at least this much OI (USD): dead markets sit at their cap. */
  minOiUsd: 1_000_000,
  /** A 24h change this many robust sigmas from its dex's median. */
  moverZ: 3,
  /** The sigma floor of that cross-section (% points), so a flat day does not make a 1% move an outlier. */
  moverSigmaFloorPct: 1,
  /** A dex needs this many liquid markets for a cross-section. */
  moverMinMarkets: 8,
  /** 24h volume at this multiple of the median of its own past days, with at least `volMinDays` of them. */
  volSpikeX: 3,
  volMinDays: 2,
  /** Days of volume kept per market. */
  volDays: 7,
  rankTop: 30,
} as const;

export type BreadthFlag = "mover" | "volume" | "oi_cap" | "listing" | "rank";

export type BreadthState = {
  /** When the sweep last ran (ms): it runs once per UTC hour. */
  at: number;
  /** UTC dates of the volume slots, oldest first; the last is the latest sweep's day. */
  days: string[];
  /** Each market's 24h notional volume as last read on each of those days (null: not read that day), 3 significant
   * figures. */
  vol: Record<string, Array<number | null>>;
  /** Every market and dex seen. A dex seen for the first time is learnt silently (no listing flood). */
  known: string[];
  dexes: string[];
};

export type BreadthRow = {
  coin: string;
  dex: string;
  mark: number;
  chg24hPct: number | null;
  vol24h: number;
  oiUsd: number;
  fundingApr: number;
  premiumBps: number | null;
  atCap: boolean;
};

const dexOf = (coin: string) => (coin.includes(":") ? coin.slice(0, coin.indexOf(":")) : "");
const sig = (x: number) => (x > 0 && Number.isFinite(x) ? Number(x.toPrecision(3)) : 0);
const fin = (x: number) => (Number.isFinite(x) ? x : 0);
const usd = (x: number) => (x >= 1e9 ? `$${(x / 1e9).toFixed(2)}B` : x >= 1e6 ? `$${(x / 1e6).toFixed(1)}M` : `$${Math.round(x / 1e3)}k`);
const pct = (x: number) => `${x > 0 ? "+" : ""}${x.toFixed(1)}%`;
const dexName = (d: string) => d || "main";

/** Due when it has not run in this UTC hour. */
export const breadthDue = (state: BreadthState | null | undefined, now: number) => !state || Math.floor(state.at / 3_600_000) !== Math.floor(now / 3_600_000);

export function toRows(markets: HlCtx[], atCap: ReadonlySet<string>): BreadthRow[] {
  return markets
    .filter((m) => m.mark > 0)
    .map((m) => ({
      coin: m.coin,
      dex: dexOf(m.coin),
      mark: m.mark,
      chg24hPct: m.prevDayPx > 0 ? round((m.mark / m.prevDayPx - 1) * 100, 2) : null,
      vol24h: fin(m.dayNtlVlm),
      oiUsd: Math.round(fin(m.oi) * m.mark),
      fundingApr: round(fin(m.funding) * 24 * 365 * 100, 1),
      premiumBps: m.oracle > 0 ? round((m.mark / m.oracle - 1) * 1e4, 1) : null,
      atCap: atCap.has(m.coin),
    }));
}

/** The volume table moved on to `today` (a new slot; at most volDays + 1 kept). */
function rollDays(s: BreadthState, today: string): BreadthState {
  if (s.days.at(-1) === today) return s;
  const keep = BREADTH.volDays + 1;
  const days = [...s.days, today].slice(-keep);
  const cut = s.days.length + 1 - days.length;
  const vol: BreadthState["vol"] = {};
  for (const [k, v] of Object.entries(s.vol)) {
    const next = [...v, null].slice(cut);
    if (next.some((x) => x != null)) vol[k] = next;
  }
  return { ...s, days, vol };
}

const topBy = (entries: Array<[string, number]>, n: number) => new Set(entries.filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, n).map(([k]) => k));

export type BreadthInput = {
  markets: HlCtx[];
  /** The dexes that answered this tick ("" the main perps): a dex that failed neither ranks nor learns. */
  dexes: string[];
  /** Markets at their OI cap (hlAtOiCap), null when that read failed. */
  atCap: ReadonlySet<string> | null;
  /** Hyperliquid names of the assets the watch tracks: left out of the flags. */
  exclude: ReadonlySet<string>;
  state: BreadthState | null | undefined;
  /** The watch's dedupe marks (WatchState.fired), updated in place, as dedupe() does. */
  fired: Record<string, number>;
  now: number;
};

export function breadthSweep(input: BreadthInput): { events: RadarEvent[]; state: BreadthState; rows: BreadthRow[] } {
  const { now, fired } = input;
  const today = new Date(now).toISOString().slice(0, 10);
  const scanned = new Set(input.dexes);
  const rows = toRows(input.markets.filter((m) => scanned.has(dexOf(m.coin))), input.atCap ?? new Set());
  const prev = input.state ?? null;
  const cold = !prev || !prev.known.length;
  const s = rollDays(prev ?? { at: 0, days: [], vol: {}, known: [], dexes: [] }, today);
  const ti = s.days.length - 1;
  const knownDex = new Set(s.dexes);
  const known = new Set(s.known);
  const liquid = rows.filter((r) => r.vol24h >= BREADTH.minVolUsd);

  // 24h movers: robust z within each dex's liquid cross-section.
  const z = new Map<string, number>();
  for (const dex of scanned) {
    const xs = liquid.filter((r) => r.dex === dex && r.chg24hPct != null);
    if (xs.length < BREADTH.moverMinMarkets) continue;
    const chg = xs.map((r) => r.chg24hPct!);
    const med = median(chg);
    const sd = robustSigma(chg, BREADTH.moverSigmaFloorPct);
    for (const r of xs) z.set(r.coin, round((r.chg24hPct! - med) / sd, 2));
  }

  // Ranks: today's 24h volume against the last read of the day before, over the dexes reached now.
  const yi = ti - 1;
  const before = yi >= 0 && s.days[yi] ? topBy(Object.entries(s.vol).flatMap(([k, v]) => (scanned.has(dexOf(k)) && v[yi] != null ? [[k, v[yi]!] as [string, number]] : [])), BREADTH.rankTop) : null;
  const nowTop = topBy(liquid.map((r) => [r.coin, r.vol24h]), BREADTH.rankTop);
  const rankable = before != null && before.size >= BREADTH.rankTop;

  type Cand = { row: BreadthRow; flags: BreadthFlag[]; z: number | null; volX: number | null; pastDays: number };
  const cands: Cand[] = [];
  for (const r of rows) {
    if (input.exclude.has(r.coin)) continue;
    const flags: BreadthFlag[] = [];
    const rz = z.get(r.coin) ?? null;
    if (rz != null && Math.abs(rz) >= BREADTH.moverZ) flags.push("mover");
    const past = (s.vol[r.coin] ?? []).slice(0, ti).filter((v): v is number => v != null && v > 0);
    const volX = past.length >= BREADTH.volMinDays && r.vol24h >= BREADTH.minVolUsd ? round(r.vol24h / median(past), 2) : null;
    if (volX != null && volX >= BREADTH.volSpikeX) flags.push("volume");
    if (r.atCap && r.oiUsd >= BREADTH.minOiUsd) flags.push("oi_cap");
    if (!cold && knownDex.has(r.dex) && !known.has(r.coin)) flags.push("listing");
    if (rankable && nowTop.has(r.coin) && !before!.has(r.coin)) flags.push("rank");
    if (flags.length) cands.push({ row: r, flags, z: rz, volX, pastDays: past.length });
  }

  const events: RadarEvent[] = [];
  for (const c of cands) {
    const fresh = c.flags.filter((f) => fired[`${c.row.coin}|breadth|${f}|${today}`] == null);
    if (!fresh.length) continue;
    for (const f of fresh) fired[`${c.row.coin}|breadth|${f}|${today}`] = now;
    const r = c.row;
    const what: Record<BreadthFlag, string> = {
      mover: `24h ${pct(r.chg24hPct ?? 0)} (${c.z?.toFixed(1)}σ vs ${dexName(r.dex)})`,
      volume: `24h volume ${usd(r.vol24h)}, ${c.volX}x its ${c.pastDays}d median`,
      oi_cap: "at its OI cap",
      listing: "new listing",
      rank: `entered the top ${BREADTH.rankTop} by 24h volume`,
    };
    const tail = [`mark ${+r.mark.toPrecision(5)}`, `vol ${usd(r.vol24h)}`, `OI ${usd(r.oiUsd)}`, `funding ${r.fundingApr.toFixed(0)}% APR`, ...(r.premiumBps == null ? [] : [`prem ${r.premiumBps.toFixed(0)}bps`])];
    const cut = Math.max(c.z == null ? 0 : Math.abs(c.z) / BREADTH.moverZ, c.volX == null ? 0 : c.volX / BREADTH.volSpikeX, 1);
    events.push({
      id: `${now.toString(36)}-b${events.length}`,
      t: new Date(now).toISOString(),
      coin: r.coin,
      kind: "breadth",
      severity: "low",
      pastCut: round(cut, 2),
      text: `${r.coin} [${dexName(r.dex)}] ${fresh.map((f) => what[f]).join("; ")} · ${tail.join(", ")}`,
      facts: { flags: fresh, also: c.flags.filter((f) => !fresh.includes(f)), market: r, z: c.z, volX: c.volX },
    });
  }
  events.sort((a, b) => (b.pastCut ?? 0) - (a.pastCut ?? 0));

  // Learn: today's volume per market, every market and dex reached.
  const vol = { ...s.vol };
  for (const r of rows) {
    const v = vol[r.coin] ? [...vol[r.coin]!] : s.days.map(() => null as number | null);
    v[ti] = sig(r.vol24h) || null;
    vol[r.coin] = v;
  }
  for (const r of rows) known.add(r.coin);
  for (const d of scanned) knownDex.add(d);
  return { events, rows, state: { at: now, days: s.days, vol, known: [...known].sort(), dexes: [...knownDex].sort() } };
}
