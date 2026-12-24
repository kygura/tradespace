// Gates that code decides from code signals, so no take rests on a rule written only in a prompt (his words, Dec 8:
// "We need to enforce deterministic action from deterministic code signals. No ambiguity in the prompt"). Pure, no
// package import but zod: the watch, the desk and the server all read it.
//
// The crowd gate: an idea says whether it goes with the crowd, against it, or that there is none, and why (CrowdClaim).
// Code reads the crowd itself, from the trapped-side map (src/watch/forced.ts), exchange data with a source on every
// reading, and an idea whose claim does not match that reading does not pass. Neither stance is favoured. With no fresh,
// backed map the crowd is unknown, and an unknown crowd does not pass: the setup holds, the verdict is recorded as a watch.
// A setup with no claim keeps the rule of 8 Dec: against a crowded side it waits until that side is breaking.
import { z } from "zod";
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

export const STANCES = ["with", "against", "none"] as const;
export type Stance = (typeof STANCES)[number];
/** What an idea says about the crowd, at its own timeframe and horizon. Code checks the stance; the why is recorded. */
export const CrowdClaimSchema = z.object({ stance: z.enum(STANCES), why: z.string().trim().min(10).max(300).regex(/^[^\r\n]*$/, "one line") }).strict();
export type CrowdClaim = z.output<typeof CrowdClaimSchema>;

/** Why a trade's stop belongs at a cluster: `at` is a price inside that cluster, checked against the clusters read when the
 * trade goes in (stopAtCluster in market-read.ts). Apart from the general reason, so ordinary reason text never counts. */
export const StopAtClusterSchema = z.object({ at: z.number().finite().positive(), why: z.string().trim().min(10).max(300).regex(/^[^\r\n]*$/, "one line") }).strict();
export type StopAtCluster = z.output<typeof StopAtClusterSchema>;

/** The stance of a trade, by code's reading. */
export const stanceOf = (c: Pick<CrowdRead, "crowdSide" | "against">): Stance => (c.crowdSide === "none" ? "none" : c.against ? "against" : "with");
/** The crowd as code read it, in words. */
export const crowdText = (side: Side | "none") => (side === "none" ? "no crowded side" : `crowded ${side}s`);
/** Why the claim does not match the reading, or null when it does. */
export function claimProblem(claim: CrowdClaim, side: Side, c: CrowdRead): string | null {
  const is = stanceOf(c);
  return claim.stance === is ? null : `the idea says ${claim.stance === "none" ? "there is no crowd" : `it goes ${claim.stance} the crowd`}, but code reads ${crowdText(c.crowdSide)} on ${c.coin} (crowding ${c.crowding})${is === "none" ? "" : `, so a ${side} is ${is} it`}`;
}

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
 *   the idea claims a stance: yes when it is the one code reads, whichever it is
 *   no claim: yes with no crowded side or with the crowd; against it only while it is breaking with backed evidence
 */
export function crowdGate(coin: string, side: Side, f: ForcedFlow | null | undefined, now: number, maxAgeMin = FORCED_MAX_AGE_DEFAULT_MIN, claim?: CrowdClaim | null): GateResult {
  const crowd = crowdRead(f, side);
  if (!f || !crowd) return { ok: false, reason: `no trapped-side map for ${coin}: the crowd is unknown`, crowd: null, fresh: false };
  const t = Date.parse(crowd.at);
  if (!Number.isFinite(t)) return { ok: false, reason: `the trapped-side map for ${coin} carries no reading time (written before provenance): the crowd is unknown`, crowd, fresh: false };
  const ageMin = Math.round((now - t) / 60_000);
  if (ageMin > maxAgeMin) return { ok: false, reason: `the trapped-side map for ${coin} is ${ageMin}m old (max ${maxAgeMin}m): the crowd is unknown`, crowd, fresh: false };
  if (claim && !allBacked(crowd.src)) return { ok: false, reason: `the crowd reading for ${coin} carries no source: the crowd is unknown`, crowd, fresh: false };
  if (claim) {
    const bad = claimProblem(claim, side, crowd);
    return { ok: !bad, reason: bad ?? `${crowd.crowdSide === "none" ? crowdText("none") : `${claim.stance} the ${crowdText(crowd.crowdSide)}`} on ${coin}, as the idea says: ${claim.why}`, crowd, fresh: true };
  }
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
