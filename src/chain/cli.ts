#!/usr/bin/env bun
// The on-chain collector by hand, and the GitHub Action's fallback (docs/chain.md).
//
//   bun run src/chain/cli.ts               collect once and print the snapshot text (writes nothing)
//   bun run src/chain/cli.ts --json        the same, the whole document as JSON
//   bun run src/chain/cli.ts --fallback    the Action: collect and store desk:chain only when the stored one is missing
//                                          or older than CHAIN_FALLBACK_AFTER (default 5h), marked by "action"
//
// Env: KV_REST_API_URL, KV_REST_API_TOKEN (the store; --fallback needs them), BGEOMETRICS_TOKEN (optional bitcoin-data
// key), CHAIN_EVERY, CHAIN_FALLBACK_AFTER (timeframes).
import { kvFromEnv } from "../journal/store.ts";
import { chainEveryMin, chainText, chainTick, collectChain, fallbackAfterMin, readChain } from "./index.ts";

const env = process.env as Record<string, string | undefined>;
const args = new Set(process.argv.slice(2));
const bgToken = env.BGEOMETRICS_TOKEN?.trim() || undefined;
const now = Date.now();

if (args.has("--fallback")) {
  if (!env.KV_REST_API_URL?.trim() || !env.KV_REST_API_TOKEN?.trim()) {
    console.error("chain fallback: KV_REST_API_URL and KV_REST_API_TOKEN are required (the store the desk reads)");
    process.exit(1);
  }
  const kv = kvFromEnv(env);
  const afterMin = fallbackAfterMin(env);
  const prev = await readChain(kv).catch(() => null);
  const r = await chainTick(kv, { now, by: "action", afterMin, bgToken }).catch((e: Error) => {
    console.error(`chain fallback: ${e.message}`);
    process.exit(1);
  });
  if (!r.wrote) console.log(`chain fallback: nothing to do, desk:chain is ${r.note}`);
  else {
    console.log(`chain fallback: wrote desk:chain (${r.note}); the stored one was ${prev ? `from ${prev.at} by ${prev.by}` : "missing"}`);
    console.log(chainText(r.doc, now, chainEveryMin(env)));
  }
} else {
  const kv = env.KV_REST_API_URL?.trim() && env.KV_REST_API_TOKEN?.trim() ? kvFromEnv(env) : null;
  const doc = await collectChain({ now, by: "cli", kv, bgToken });
  console.log(args.has("--json") ? JSON.stringify(doc, null, 2) : chainText(doc, now, chainEveryMin(env)));
}
