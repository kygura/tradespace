// ULIDs for Propr's intentId and orderGroupId. An id is its time part (ms) plus a hash of the seed, so it only repeats
// when both repeat. Callers that want a repeat to be recognisable pass a bucketed time (idBucket) and a seed made of the
// trade's identity, never the clock or a run's timestamp, and refuse to send ids the account's orders already carry.
// How Propr itself treats a repeated intentId is not verified, so nothing here relies on it.
import { createHash } from "node:crypto";

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

export function ulid(timeMs: number, seed: string): string {
  let t = Math.max(0, Math.floor(timeMs));
  let time = "";
  for (let i = 0; i < 10; i++) {
    time = ALPHABET[t % 32] + time;
    t = Math.floor(t / 32);
  }
  const bytes = createHash("sha256").update(seed).digest();
  // 80 bits of randomness = 16 base-32 characters, 5 bits each, taken from the hash.
  let bits = 0n;
  for (let i = 0; i < 10; i++) bits = (bits << 8n) | BigInt(bytes[i]!);
  let rand = "";
  for (let i = 0; i < 16; i++) {
    rand = ALPHABET[Number(bits & 31n)] + rand;
    bits >>= 5n;
  }
  return time + rand;
}

/** The start of the time bucket `timeMs` falls in: every send of one trade inside a bucket gets the same ids. The
 * guarantee has that window: a repeat that crosses a bucket boundary gets new ids. */
export const idBucket = (timeMs: number, bucketMs: number) => Math.floor(timeMs / bucketMs) * bucketMs;
/** The executor's bucket: a re-run of a scan slot (a retried job, a manual run minutes later) reuses the ids. It is
 * also how far a ladder's age, read back from its id, can run ahead of its real age. */
export const LADDER_ID_BUCKET_MS = 15 * 60_000;
/** The agent API's bucket: the same ladder or close sent again within the clock minute. */
export const AGENT_ID_BUCKET_MS = 60_000;

export const isUlid = (s: string) => /^[0-9A-HJKMNP-TV-Z]{26}$/.test(s);

/** Ids for the executor's own ladder orders: the time part is the ladder's creation time (its bucket), then the tag
 * "PRX", then the rung, so a later run can find every order of a ladder, its age and its rung from the intentId alone. */
export const LADDER_TAG = "PRX";
export function ladderId(ladderTimeMs: number, seed: string, rung: number, role: "entry" | "stop" | "tp" | "group"): string {
  const base = ulid(ladderTimeMs, `${seed}:${rung}:${role}`);
  return base.slice(0, 10) + LADDER_TAG + ALPHABET[rung % 32] + base.slice(14);
}

/** Milliseconds encoded in a ULID's first ten characters. */
export function ulidTime(id: string): number {
  let t = 0;
  for (const c of id.slice(0, 10)) t = t * 32 + ALPHABET.indexOf(c);
  return t;
}

export const isLadderId = (id: unknown): id is string => typeof id === "string" && isUlid(id) && id.slice(10, 13) === LADDER_TAG;

/** The agent API's orders (src/core/propr.ts) carry "AGT" where the executor's carry "PRX", so neither sweeps the
 * other's; the time part and rung sit in the same places, so a ladder of either kind groups the same way. */
export const AGENT_TAG = "AGT";
export const isAgentId = (id: unknown): id is string => typeof id === "string" && isUlid(id) && id.slice(10, 13) === AGENT_TAG;
