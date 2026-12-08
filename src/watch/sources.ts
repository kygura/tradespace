// Where each reading comes from, and what happens when a venue refuses the host (docs/radar-watch.md "Sources").
//
// Hyperliquid is the main source. A reading Hyperliquid can't give (or can't give yet, while the watch's own history
// fills) is taken from the first fallback that answers, in a fixed order per reading, and is stamped with that venue
// and the time it was fetched. Binance and Bybit refuse US addresses (451 and 403): on such a refusal the venue is
// parked for RADAR_BLOCKED_RETRY (a timeframe, "6h" by default) and skipped without a request until then, so a host
// they block pays one failed request per venue every few hours, not one per coin per tick. Their data can still arrive
// through the CEX feed (src/watch/cexfeed.ts), fetched on a host they answer and read from the shared store.
import { parseTimeframe } from "../timeframe.ts";

type Env = Record<string, string | undefined>;

/** Provenance of one reading: the venue it came from ("hyperliquid", "okx", "binance", "binance via feed", …) and
 * when that venue's data was fetched (ISO). */
export type Source = { venue: string; at: string };

/** A refusal that means "not from this address", as opposed to a timeout or a 5xx worth retrying next tick. */
export const isGeoBlock = (error: string): boolean => /\b(451|403)\b/.test(error);

export class VenueGate {
  readonly retryMs: number;
  #until = new Map<string, { until: number; why: string }>();
  constructor(env: Env = {}) {
    const tf = env.RADAR_BLOCKED_RETRY?.trim() || "6h";
    const min = parseTimeframe(tf);
    this.retryMs = (min && min > 0 ? min : 360) * 60_000;
  }
  /** True while the venue is parked; the parking ends on its own after retryMs. */
  blocked(venue: string, now: number): boolean {
    const b = this.#until.get(venue);
    if (!b) return false;
    if (now >= b.until) {
      this.#until.delete(venue);
      return false;
    }
    return true;
  }
  /** Parks the venue when the error is a geo refusal; true when it did. */
  observe(venue: string, error: string, now: number): boolean {
    if (!isGeoBlock(error)) return false;
    const status = error.match(/\b(451|403)\b/)?.[1] ?? "refused";
    this.#until.set(venue, { until: now + this.retryMs, why: status });
    return true;
  }
  /** "blocked (451) until 2026-12-08T22:40Z" for the venues line, or null when the venue is open. */
  note(venue: string, now: number): string | null {
    if (!this.blocked(venue, now)) return null;
    const b = this.#until.get(venue)!;
    return `blocked (${b.why}) until ${new Date(b.until).toISOString().slice(0, 16)}Z`;
  }
  parked(now: number): string[] {
    return [...this.#until.keys()].filter((v) => this.blocked(v, now));
  }
}

/** The venue a fetch label belongs to ("binance:oi" → "binance"). */
export const venueOf = (label: string) => label.split(":")[0]!;

export type Attempt<T> = { label: string; run: () => Promise<T | null> };
export type Picked<T> = { value: T; source: Source } | null;

/** Tries the attempts in order and returns the first non-empty answer with its source. A parked venue is skipped
 * without a request; a failure is written to `venues` under its label, and a geo refusal parks the venue. */
export async function firstOf<T>(attempts: Attempt<T>[], gate: VenueGate, venues: Record<string, string>, now: number, empty: (v: T) => boolean = () => false): Promise<Picked<T>> {
  for (const a of attempts) {
    const venue = venueOf(a.label);
    const parked = gate.note(venue, now);
    if (parked) {
      venues[venue] = parked;
      continue;
    }
    try {
      const v = await a.run();
      if (v == null || empty(v)) continue;
      venues[a.label] ??= "ok";
      return { value: v, source: { venue, at: new Date(now).toISOString() } };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (gate.observe(venue, msg, now)) venues[venue] = gate.note(venue, now)!;
      else venues[a.label] = `failed: ${msg}`;
    }
  }
  return null;
}
