// A provider is one file in this folder: how its key looks, a read-only call that proves the key and lists what it
// reaches, and the steps to make one. Add a provider by writing that file and listing it in keys.ts PROVIDERS.
import type { Fetch } from "../http.ts";
import type { Kv } from "../journal/store.ts";
import type { SecretName } from "../server/secrets.ts";

export type Env = Record<string, string | undefined>;

export interface FoundAccount {
  /** The desk's id, the one modes and agent keys use. */
  id: string;
  label: string;
  /** Closed balance in USD; null when the provider did not give it. */
  balance: number | null;
}

export interface Found {
  accounts: FoundAccount[];
  /** What the key may do, one plain line each. */
  can: string[];
  notes: string[];
}

export interface Provider {
  id: string;
  name: string;
  /** Where the key is kept in the encrypted secrets file, and the env name the rest of the server reads it from. */
  secret: SecretName;
  /** Whether a pasted key has this provider's shape. Never makes a call. */
  recognise(key: string): boolean;
  /** Proves the key with reads only. Throws CheckError with a sentence for the page when it does not work. */
  check(key: string, d: { env: Env; fetch: Fetch; now: number }): Promise<Found>;
  /** The desk account of a saved key when the owner sets a floor for it (src/hyperliquid/floor.ts); null until it is known. */
  floorOf?(key: string, d: { env: Env; kv: Kv }): Promise<string | null>;
  /** Run after the check and before the key is kept: a failure leaves things as they were. */
  begin?(key: string, d: { env: Env; kv: Kv; fetch: Fetch; now: number }): Promise<void>;
  /** How to make a key, shown beside the paste box. */
  steps: string[];
  link: string;
}

/** A key that did not pass, said in words the page can show. Never holds the key. */
export class CheckError extends Error {}
