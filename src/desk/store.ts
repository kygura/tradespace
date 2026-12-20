// The desk's store when none is handed in: kvFromEnv's choice (Upstash, the SQLite file of KV_SQLITE, or the journal's
// JSON file of JOURNAL_DATA), but only when one of them is configured. With none the desk runs without a store (no
// signal queue, no wakes, no setups log, no ledger mirror) rather than writing data/journal.json into whatever folder
// it was started from. The server always hands its own kv in (src/server/main.ts), whatever its kind.
import { kvFromEnv, type Kv } from "../journal/store.ts";

type Env = Record<string, string | undefined>;

const set = (v: string | undefined) => Boolean(v?.trim());

/** True when the environment names a store: Upstash (URL and token), KV_SQLITE or JOURNAL_DATA. */
export function storeConfigured(env: Env): boolean {
  const redis = set(env.KV_REST_API_URL || env.UPSTASH_REDIS_REST_URL) && set(env.KV_REST_API_TOKEN || env.UPSTASH_REDIS_REST_TOKEN);
  return redis || set(env.KV_SQLITE) || set(env.JOURNAL_DATA);
}

/** kvFromEnv(env) when a store is configured, else null. */
export function deskStore(env: Env): Kv | null {
  return storeConfigured(env) ? kvFromEnv(env) : null;
}
