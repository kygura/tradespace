// The hourly git copy of the desk's history (.github/workflows/ledger.yml): the setups inbox, the account modes and
// the desk's setups log, read from Upstash and written as JSON files the workflow commits to the `ledger` branch.
// Upstash stays the source of truth; the branch is a readable, diffable record.
//
// With --signals (every SIGNALS_EXPORT_EVERY, below) it also writes the signal queue with every whole payload
// (src/watch/queue.ts) to <dir>/records/signals.json: the queue keeps a reviewed item only REVIEWED_KEEP after its
// review, so the copy runs more often than that and every item reaches git with its payload. With --daily (once a day,
// the workflow's 03:41 UTC run) it also writes the routine's verdicts (with their crowd readings put back), the thesis
// ledger and the trade journal, and drops payloads whose item left the queue. Upstash bills every byte read, so the
// big records go once a day.
//
// Usage: bun run src/desk/ledger-export.ts <dir> [--signals] [--daily]
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { kvFromEnv } from "../journal/store.ts";
import { ThesisStore } from "../thesis/store.ts";
import { hydrateVerdicts, readVerdicts } from "../verdicts/record.ts";
import { hydrate, pruneOrphanPayloads, readQueue, REVIEWED_KEEP } from "../watch/queue.ts";
import { parseTimeframe } from "../timeframe.ts";
import { readInbox, readInboxState } from "./inbox.ts";
import { readSetups, SETUPS_MAX } from "./setups.ts";

const args = process.argv.slice(2);
const daily = args.includes("--daily");
/** How often the hourly run also copies the signal queue (a timeframe, SIGNALS_EXPORT_EVERY, default 3h, at most
 * REVIEWED_KEEP so no reviewed item leaves the queue uncopied): on UTC hours that are a multiple of it. */
const SIGNALS_EXPORT_EVERY = "3h";
const everyH = Math.min(parseTimeframe(REVIEWED_KEEP)!, parseTimeframe(process.env.SIGNALS_EXPORT_EVERY?.trim() || SIGNALS_EXPORT_EVERY) ?? 180) / 60;
const signalsToo = daily || args.includes("--signals") || Math.floor(Date.now() / 3_600_000) % Math.max(1, Math.round(everyH)) === 0;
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

if (signalsToo) {
  const pruned = daily ? await pruneOrphanPayloads(kv).catch((e) => (console.error(`payload prune failed: ${(e as Error).message}`), 0)) : 0;
  const { queue, version } = await readQueue(kv);
  const signals = { ...queue, version, items: await hydrate(kv, queue.items) };
  mkdirSync(join(dir, "records"), { recursive: true });
  write("records/signals.json", signals);
  console.log(`records: ${signals.items.length} signals (${signals.items.filter((x) => !x.payload?.stored).length} whole)${daily ? `; ${pruned} orphan payload(s) dropped` : ""}`);
}

if (daily) {
  const [verdicts, theses, journal] = await Promise.all([readVerdicts(kv), new ThesisStore(kv).all(), kv.get("journal")]);
  const withReadings = { ...verdicts, items: await hydrateVerdicts(kv, verdicts.items) };
  write("records/verdicts.json", withReadings);
  write("records/theses.json", theses);
  write("records/journal.json", journal ?? null);
  console.log(`records: ${withReadings.items.length} verdicts, ${theses.length} thesis subjects, journal ${journal ? "present" : "empty"}`);
}
