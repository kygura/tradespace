// The hourly git copy of the desk's history (.github/workflows/ledger.yml): the setups inbox, the account modes and
// the desk's setups log, read from Upstash and written as JSON files the workflow commits to the `ledger` branch.
// Upstash stays the source of truth; the branch is a readable, diffable record. Usage: bun run src/desk/ledger-export.ts <dir>
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { kvFromEnv } from "../journal/store.ts";
import { readInbox, readInboxState } from "./inbox.ts";
import { readSetups, SETUPS_MAX } from "./setups.ts";

const dir = process.argv[2] ?? "ledger-out";
const env = process.env as Record<string, string | undefined>;
if (!(env.KV_REST_API_URL?.trim() || env.UPSTASH_REDIS_REST_URL?.trim())) {
  console.error("KV_REST_API_URL and KV_REST_API_TOKEN are needed to read the desk's store.");
  process.exit(1);
}
const kv = kvFromEnv(env);
const [inbox, state, setups] = await Promise.all([readInbox(kv), readInboxState(kv), readSetups(kv, { limit: SETUPS_MAX })]);
mkdirSync(dir, { recursive: true });
const write = (name: string, v: unknown) => writeFileSync(join(dir, name), JSON.stringify(v, null, 2) + "\n");
write("inbox.json", inbox);
write("desk-state.json", state);
write("setups.json", setups);
console.log(`ledger: ${inbox.items.length} inbox items, ${setups.items.length} setups log entries`);
