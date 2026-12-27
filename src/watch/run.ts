// One tick from fetched data to snapshot and events. Pure: raw data, zones and the previous state in; the snapshot,
// the events and the next state out. Fetching and publishing live in collect.ts and publish.ts.
import { FACTOR_COIN, measure, pushHourly, pushRing } from "./measure.ts";
import { forcedOf, pickClusters } from "./forced.ts";
import { stepSweep } from "./sweep.ts";
import type { CalEvent } from "../intel/events.ts";
import { coinCandidates, dedupe, lastClosed, lineCandidates, rangeBreakCandidates } from "./triggers.ts";
import { cooldownBlocks, type CooldownView } from "../journal/cooldown.ts";
import { defaultConfig, type RadarConfig } from "./config.ts";
import { narrativeCandidates, tagEvent, type Narrative } from "./narratives.ts";
import { pricedInLookup } from "./priced-in.ts";
import { fundingLean, ratioZ } from "./units.ts";
import type { CoinRaw, CoinSnapshot, Line, MeasuredLiq, RadarEvent, WatchState, Zone } from "./types.ts";

export type Tick = { generatedAt: string; coins: Record<string, CoinSnapshot>; events: RadarEvent[]; state: WatchState };

export type TickOptions = {
  /** Thresholds from radar/config.json; the defaults otherwise. */
  config?: RadarConfig;
  /** The desk's stop-out locks (src/journal/cooldown.ts), when its store is reachable. */
  cooldown?: CooldownView | null;
  /** narratives/*.json: every event is tagged with the open ones on its asset, and they feed narrative_crowded. */
  narratives?: Narrative[];
  /** The market each coin's moves are read net of (assets.ts marketsOf), null for a market itself. A coin left out is
   * read against BTC (BTC itself against nothing). */
  factors?: Record<string, string | null>;
  /** Coins whose bar z is read by US session (assets.ts sessionCoins: the equities); none when absent. */
  session?: string[];
  /** The price lines that stand now (src/watch/lines.ts). */
  lines?: Line[];
  /** The event calendar: expiries and unlocks on it feed the trapped-side map (src/watch/forced.ts). */
  events?: CalEvent[];
  /** The measured liquidation maps the stops loop last published in this process (src/stops/loop.ts), one per coin.
   * Each coin's snapshot carries it and reads it in place of the estimate when fresh and covered (forced.ts pickClusters). */
  measuredLiq?: MeasuredLiq[] | null;
};

/** The accounts ratio the watch reads and its venue: the one it picked, Binance's on older raws. */
const accountsOf = (ls: CoinRaw["longShort"]) => ({ ratio: ls.accounts ?? ls.binanceAccounts, venue: ls.accounts != null ? (ls.accountsVenue ?? "binance") : "binance" });

export function tick(raws: CoinRaw[], zones: Zone[], prev: WatchState, now: number, opts: TickOptions = {}): Tick {
  const cfg = opts.config ?? defaultConfig();
  const cooldown = opts.cooldown ?? null;
  const narratives = opts.narratives ?? [];
  const session = new Set(opts.session ?? []);
  const state: WatchState = structuredClone(prev);
  const coins: Record<string, CoinSnapshot> = {};
  const cands: ReturnType<typeof coinCandidates> = [];
  const liveZones = new Set<string>();
  // Each coin's move is also read net of its market's (measure.ts movesOf): BTC's for crypto unless told otherwise.
  const marketOf = (coin: string) => {
    const vs = opts.factors && coin in opts.factors ? (opts.factors[coin] ?? null) : coin === FACTOR_COIN ? null : FACTOR_COIN;
    return vs == null || vs === coin ? null : { coin: vs, raw: raws.find((r) => r.coin === vs) ?? null };
  };
  for (const raw of raws) {
    const ring = pushRing(state.hlOi[raw.coin], now, raw.hlOi);
    state.hlOi[raw.coin] = ring;
    (state.hlOi1h ??= {})[raw.coin] = pushHourly(state.hlOi1h[raw.coin], now, raw.hlOi);
    const { ratio, venue } = accountsOf(raw.longShort);
    const seen = state.accounts1h?.[raw.coin];
    const past = seen && seen.venue === venue ? seen.points : [];
    if (ratio != null) (state.accounts1h ??= {})[raw.coin] = { venue, points: pushHourly(past, now, ratio) };
    const measured = measure(raw, ring, zones, now, marketOf(raw.coin), session.has(raw.coin));
    const base = { ...measured, longShortZ: ratioZ(ratio, past), clusters: pickClusters(measured.clusters.estimated, opts.measuredLiq?.find((m) => m.coin === raw.coin), measured.mark, now, cfg.forced) };
    const done: Record<string, Array<"a" | "b" | "c" | "abc">> = {};
    const sweeps = zones
      .filter((z) => z.coin === raw.coin)
      .map((z) => {
        const key = `${raw.coin}|${z.id}`;
        liveZones.add(key);
        const s = stepSweep(state.sweeps[key], z, { now, bars15m: raw.bars15m, bars1h: raw.bars1h, ring, oi1h: raw.cexOi1h, fundingLean: fundingLean(base.funding.hl, base.atrPct.d1) }, cfg.sweep);
        state.sweeps[key] = s.machine;
        if (s.done.length) done[z.id] = s.done;
        return s.flags;
      });
    const withSweeps = { ...base, sweeps };
    const forced = forcedOf({ snap: withSweeps, bars1h: raw.bars1h, bars15m: raw.bars15m, ring, liq: raw.liq, fundingHist: raw.fundingHist, events: opts.events, now }, cfg.forced);
    const snap: CoinSnapshot = { ...withSweeps, forced };
    coins[raw.coin] = snap;
    cands.push(
      ...coinCandidates(snap, done, state, cfg.triggers),
      ...lineCandidates(opts.lines ?? [], raw.coin, lastClosed(raw.bars1h, now)),
      ...rangeBreakCandidates(raw.coin, raw.bars1h, now),
      ...narrativeCandidates(snap, narratives, now, cfg.narratives),
    );
  }
  // A zone whose setup is over takes its machine with it.
  for (const k of Object.keys(state.sweeps)) if (!liveZones.has(k) && raws.some((r) => k.startsWith(`${r.coin}|`))) delete state.sweeps[k];
  const priced = pricedInLookup(raws, state.hlOi, state.hlOi1h, now);
  const events = applyCooldown(dedupe(cands, state, now, cfg.triggers).map((e) => tagEvent(e, narratives, priced)), cooldown, now);
  return { generatedAt: new Date(now).toISOString(), coins, events, state };
}

/** Marks the events on a coin cooling down after a stop-out (`blockedBy`). Pure; the watch reads the locks only when
 * something fired (src/watch/desk.ts), so it applies them after the tick. */
export function applyCooldown(events: RadarEvent[], cooldown: CooldownView | null, now: number): RadarEvent[] {
  if (!cooldown) return events;
  return events.map((e) => {
    const blocks = cooldownBlocks(cooldown, e.coin, now);
    return blocks.length ? { ...e, blockedBy: blocks } : e;
  });
}
