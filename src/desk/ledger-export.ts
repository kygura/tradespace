// The hourly git copy of the desk's history (.github/workflows/ledger.yml): the setups inbox, the account modes and
// the desk's setups log, read from Upstash and written as JSON files the workflow commits to the `ledger` branch.
// Upstash stays the source of truth; the branch is a readable, diffable record.
//
// With --daily (once a day, the workflow's 03:41 UTC run) it also writes the records with provenance the desk and the
// routine decide from: the signal queue with every whole payload (src/watch/queue.ts), the routine's verdicts, the
// thesis ledger and the trade journal, to <dir>/records/. Once a day, not hourly: the queue with its payloads is a few
// MB, and Upstash bills every byte read. The same run drops payloads whose item left the queue.
//
// Usage: bun run src/desk/ledger-export.ts <dir> [--daily]
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { kvFromEnv } from "../journal/store.ts";
import { ThesisStore } from "../thesis/store.ts";
import { readVerdicts } from "../verdicts/record.ts";
import { hydrate, pruneOrphanPayloads, readQueue } from "../watch/queue.ts";
import { readInbox, readInboxState } from "./inbox.ts";
import { readSetups, SETUPS_MAX } from "./setups.ts";

const args = process.argv.slice(2);
const daily = args.includes("--daily");
const dir = args.find((a) => !a.startsWith("--")) ?? "ledger-out";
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

if (daily) {
  const pruned = await pruneOrphanPayloads(kv).catch((e) => (console.error(`payload prune failed: ${(e as Error).message}`), 0));
  const [{ queue, version }, verdicts, theses, journal] = await Promise.all([readQueue(kv), readVerdicts(kv), new ThesisStore(kv).all(), kv.get("journal")]);
  const signals = { ...queue, version, items: await hydrate(kv, queue.items) };
  mkdirSync(join(dir, "records"), { recursive: true });
  write("records/signals.json", signals);
  write("records/verdicts.json", verdicts);
  write("records/theses.json", theses);
  write("records/journal.json", journal ?? null);
  console.log(`records: ${signals.items.length} signals (${signals.items.filter((x) => !x.payload?.stored).length} whole), ${verdicts.items.length} verdicts, ${theses.length} thesis subjects, journal ${journal ? "present" : "empty"}; ${pruned} orphan payload(s) dropped`);
}
