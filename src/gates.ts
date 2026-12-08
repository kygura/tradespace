// Gates that code decides from code signals, so no take rests on a rule written only in a prompt (his words, Dec 8:
// "We need to enforce deterministic action from deterministic code signals. No ambiguity in the prompt"). Pure, no
// package imports: the watch, the desk and the server all read it.
//
// The crowded-side gate: a trade against a crowded side goes on only while that side is breaking. "Crowded" and
// "breaking" are the trapped-side map's (src/watch/forced.ts), read from exchange data with a source on every reading;
// the model's own consensus line never decides it. With no fresh, backed map the crowd is unknown, and an unknown crowd
// does not pass: the setup holds, the verdict is recorded as a watch.
import { allBacked, type Proof, type Src } from "./provenance.ts";
import type { ForcedFlow } from "./watch/forced.ts";
import type { Side } from "./watch/types.ts";

/** By default a map older than this is no map. The watch rewrites it at least hourly (forced-store.ts). */
export const FORCED_MAX_AGE_DEFAULT_MIN = 120;

/** What code read about the crowd for one coin and one side. */
export type CrowdRead = {
  coin: string;
  /** The crowded side on the map, or none. */
  crowdSide: Side | "none";
  /** 0-1, how one-sided positioning is. */
  crowding: number;
  /** The trade is on the side opposite a crowded side. */
  against: boolean;
  /** The crowded side is breaking now. */
  breaking: boolean;
  /** The tick the map was read on. */
  at: string;
  src: Src[];
  proof: Proof[];
};

/** `fresh`: a map was there, with a reading time inside the max age, so code's crowd read can stand in for the model's. */
export type GateResult = { ok: boolean; reason: string; crowd: CrowdRead | null; fresh: boolean };

/** The map's reading for a trade side, or null when there is none. Pure. */
export function crowdRead(f: ForcedFlow | null | undefined, side: Side): CrowdRead | null {
  if (!f) return null;
  const crowdSide = f.trappedSide;
  return { coin: f.coin, crowdSide, crowding: f.crowding, against: crowdSide !== "none" && crowdSide !== side, breaking: f.breaking, at: f.at ?? "", src: f.crowdingSrc ?? [], proof: f.proof ?? [] };
}

/**
 * May a trade on `side` go on, by the crowd? Pure.
 *   no map, a map older than maxAgeMin, or a crowded side with no backed reading behind it: no (crowd unknown)
 *   no crowded side, or the trade is with the crowd: yes
 *   against the crowd: yes only while it is breaking with backed evidence
 */
export function crowdGate(coin: string, side: Side, f: ForcedFlow | null | undefined, now: number, maxAgeMin = FORCED_MAX_AGE_DEFAULT_MIN): GateResult {
  const crowd = crowdRead(f, side);
  if (!f || !crowd) return { ok: false, reason: `no trapped-side map for ${coin}: the crowd is unknown`, crowd: null, fresh: false };
  const t = Date.parse(crowd.at);
  if (!Number.isFinite(t)) return { ok: false, reason: `the trapped-side map for ${coin} carries no reading time (written before provenance): the crowd is unknown`, crowd, fresh: false };
  const ageMin = Math.round((now - t) / 60_000);
  if (ageMin > maxAgeMin) return { ok: false, reason: `the trapped-side map for ${coin} is ${ageMin}m old (max ${maxAgeMin}m): the crowd is unknown`, crowd, fresh: false };
  if (crowd.crowdSide === "none") return { ok: true, reason: `no crowded side on ${coin} (crowding ${crowd.crowding})`, crowd, fresh: true };
  if (!allBacked(crowd.src)) return { ok: false, reason: `crowded ${crowd.crowdSide}s on ${coin} without a backed reading behind it: the crowd is unknown`, crowd, fresh: false };
  if (!crowd.against) return { ok: true, reason: `with the crowded ${crowd.crowdSide}s on ${coin}`, crowd, fresh: true };
  const backed = crowd.proof.filter((p) => allBacked(p.src));
  if (crowd.breaking && backed.length) return { ok: true, reason: `against crowded ${crowd.crowdSide}s on ${coin}, breaking: ${backed[0]!.line}`, crowd, fresh: true };
  return { ok: false, reason: `against crowded ${crowd.crowdSide}s on ${coin} (crowding ${crowd.crowding}), trapped side not breaking yet`, crowd, fresh: true };
}

/** The model's consensus side against code's: true when they agree, false when not, null without a code read. */
export function consensusBacked(model: { side: Side | "none" } | null | undefined, crowd: CrowdRead | null): boolean | null {
  if (!model || !crowd) return null;
  return model.side === crowd.crowdSide && (crowd.crowdSide === "none" || allBacked(crowd.src));
}
