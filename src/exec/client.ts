// The client every order path uses, from the server's env: Propr's API with PROPR_API_KEY and, with HYPERLIQUID_AGENT_KEY
// and a store, the Hyperliquid account beside Propr's (src/hyperliquid/venue.ts). Null when neither key is set.
import type { Fetch } from "../http.ts";
import type { Kv } from "../journal/store.ts";
import { ProprClient, proprBaseUrl } from "./propr.ts";

type Env = Record<string, string | undefined>;
export const hasTradeKey = (env: Env): boolean => !!(env.PROPR_API_KEY?.trim() || env.HYPERLIQUID_AGENT_KEY?.trim());

export function tradeClient(env: Env, f: Fetch = fetch, kv?: Kv | null): ProprClient | null {
  const key = env.PROPR_API_KEY?.trim();
  const hl = env.HYPERLIQUID_AGENT_KEY?.trim();
  const base = proprBaseUrl(env.PROPR_API_URL);
  if (hl && kv) {
    // Loaded on the first call: signing needs packages, and the watch and scan images have none.
    let venue: Promise<Fetch> | null = null;
    const through = (async (input: RequestInfo | URL, init?: RequestInit) => {
      venue ??= import("../hyperliquid/venue.ts").then((m) => m.hyperliquidVenue({ key: hl, env, kv, fetch: f, propr: !!key }).fetch);
      return (await venue)(input, init);
    }) as Fetch;
    return new ProprClient(key || "no-propr-key", base, through);
  }
  return key ? new ProprClient(key, base, f) : null;
}
