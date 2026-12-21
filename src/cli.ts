#!/usr/bin/env bun
// perp-radar CLI.
//   bun run scan                      table + ideas, writes out/latest.json and out/<timestamp>.json
//   bun run scan --json               print the report as JSON only
//   bun run scan --coins BTC,ETH,SOL  scan just these coins (the regime still reads the core coins)
//   bun run scan --publish            send the run to the desk's Today feed ("feed:runs" in the desk's store: Upstash,
//                                     KV_SQLITE or JOURNAL_DATA; skipped when none is set)
//   bun run scan --routine            queue the run's ideas on the signal queue in the desk's store (src/routine.ts,
//                                     scanItems); the watch wakes the routine with them
// The scan reports ideas only: it places no order. Entries go through the execution engine (src/engine/run.ts).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { DEFAULT_CONFIG } from "./config.ts";
import { renderReport } from "./format.ts";
import { publishReport } from "./feed.ts";
import { kvFromEnv } from "./journal/store.ts";
import { deskStore } from "./desk/store.ts";
import { routineConfigFromEnv, scanItems } from "./routine.ts";
import { unsavedItem } from "./scan-job.ts";
import { appendItems } from "./watch/queue.ts";
import { scan, emptyState, type State } from "./scan.ts";
import { loadNarratives } from "./narratives-load.ts";

const args = process.argv.slice(2);
const flag = (n: string) => args.includes(`--${n}`);
const opt = (n: string) => {
  const i = args.indexOf(`--${n}`);
  return i >= 0 ? args[i + 1] : undefined;
};

const STATE = "state/state.json";
const OUT = opt("out") ?? "out";

function loadState(): State {
  try {
    return existsSync(STATE) ? { ...emptyState(), ...JSON.parse(readFileSync(STATE, "utf8")) } : emptyState();
  } catch {
    return emptyState();
  }
}

const coins = opt("coins")?.split(",").map((s) => s.trim()).filter(Boolean);
// The regime's cycle overlay is computed once a UTC day and kept in the state file; CYCLE=off skips it.
const cycle = process.env.CYCLE?.trim().toLowerCase() !== "off";
const narratives = await loadNarratives(process.env);
const { report, state } = await scan({ config: DEFAULT_CONFIG, state: loadState(), coins, cycle, env: process.env, narratives });
const settingsNote = "repo variables";

const json = JSON.stringify(report, null, 2);
// A failed write must not stop the feed and the queue below.
let saved = true;
try {
  mkdirSync("state", { recursive: true });
  writeFileSync(STATE, JSON.stringify(state));
  mkdirSync(OUT, { recursive: true });
  writeFileSync(`${OUT}/latest.json`, json);
  writeFileSync(`${OUT}/${report.generatedAt.replace(/[:.]/g, "-")}.json`, json);
} catch (e) {
  console.error(`state/report not written (the next run can repeat this run's alerts): ${e instanceof Error ? e.message : String(e)}`);
  process.exitCode = 1;
  saved = false;
}

if (flag("json")) console.log(json);
else console.log(renderReport(report));

// The desk's feed in its own store (Upstash, KV_SQLITE or JOURNAL_DATA): skipped when none is configured.
if (flag("publish")) console.error(`Trading Desk feed: ${await publishReport(report, deskStore(process.env), settingsNote)}`);

if (flag("routine")) {
  const at = new Date().toISOString();
  const items = [...scanItems(report, routineConfigFromEnv(process.env)), ...(saved ? [] : [unsavedItem(at)])];
  try {
    const n = items.length ? await appendItems(kvFromEnv(process.env), items, at) : 0;
    console.error(`signal queue: ${items.length ? `${n} new of ${items.length} item(s)` : "nothing to queue"}`);
  } catch (e) {
    console.error(`signal queue: FAILED (${e instanceof Error ? e.message : String(e)})`);
    process.exitCode = 1;
  }
}
