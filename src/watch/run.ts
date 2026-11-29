// One tick from fetched data to snapshot and events. Pure: raw data, zones and the previous state in; the snapshot,
// the events and the next state out. Fetching and publishing live in collect.ts and publish.ts.
import { measure, pushRing } from "./measure.ts";
import { stepSweep } from "./sweep.ts";
import { coinCandidates, dedupe, lastClosed, lineCandidates } from "./triggers.ts";
import { cooldownBlocks, type CooldownView } from "../journal/cooldown.ts";
import { defaultConfig, type RadarConfig } from "./config.ts";
import { narrativeCandidates, tagEvent, type Narrative } from "./narratives.ts";
import type { CoinRaw, CoinSnapshot, RadarEvent, WatchState, ZonesFile } from "./types.ts";

export type Tick = { generatedAt: string; coins: Record<string, CoinSnapshot>; events: RadarEvent[]; state: WatchState };

export type TickOptions = {
  /** Thresholds from radar/config.json; the defaults otherwise. */
  config?: RadarConfig;
  /** The desk's stop-out locks (src/journal/cooldown.ts), when its store is reachable. */
  cooldown?: CooldownView | null;
  /** narratives/*.json: every event is tagged with the open ones on its asset, and they feed narrative_crowded. */
  narratives?: Narrative[];
};

export function tick(raws: CoinRaw[], zones: ZonesFile, prev: WatchState, now: number, opts: TickOptions = {}): Tick {
  const cfg = opts.config ?? defaultConfig();
  const cooldown = opts.cooldown ?? null;
  const narratives = opts.narratives ?? [];
  const state: WatchState = structuredClone(prev);
  const coins: Record<string, CoinSnapshot> = {};
  const cands: ReturnType<typeof coinCandidates> = [];
  const liveZones = new Set<string>();
  for (const raw of raws) {
    const ring = pushRing(state.hlOi[raw.coin], now, raw.hlOi);
    state.hlOi[raw.coin] = ring;
    const base = measure(raw, ring, zones.zones, now);
    const done: Record<string, Array<"a" | "b" | "c" | "abc">> = {};
    const sweeps = zones.zones
      .filter((z) => z.coin === raw.coin)
      .map((z) => {
        const key = `${raw.coin}|${z.id}`;
        liveZones.add(key);
        const s = stepSweep(state.sweeps[key], z, { now, bars15m: raw.bars15m, bars1h: raw.bars1h, ring, fundingApr: base.funding.hl }, cfg.sweep);
        state.sweeps[key] = s.machine;
        if (s.done.length) done[z.id] = s.done;
        return s.flags;
      });
    const snap: CoinSnapshot = { ...base, sweeps };
    coins[raw.coin] = snap;
    cands.push(
      ...coinCandidates(snap, done, state, cfg.triggers),
      ...lineCandidates(zones.lines ?? [], raw.coin, lastClosed(raw.bars1h, now)),
      ...narrativeCandidates(snap, narratives, now, cfg.narratives),
    );
  }
  // A zone removed from the file takes its machine with it.
  for (const k of Object.keys(state.sweeps)) if (!liveZones.has(k) && raws.some((r) => k.startsWith(`${r.coin}|`))) delete state.sweeps[k];
  const events = applyCooldown(dedupe(cands, state, now, cfg.triggers).map((e) => tagEvent(e, narratives)), cooldown, now);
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
