#!/usr/bin/env bun
// Runs the scan on a server (the Hetzner box, next to Hypertrade) at fixed UTC times, in place of the desk's Vercel
// schedule (vercel.json, "schedules.scan"). Never alongside it: each keeps its own repeat state, so every slot would
// queue its ideas and run the executor twice.
//
//   bun run scheduler
//
// Each slot spawns `bun run src/cli.ts <SCAN_ARGS>` in this folder, so the run is the same one Actions made: state in
// state/state.json (keep that folder on a persistent volume), reports in out/, the Today feed and the signal queue in
// Upstash when KV_REST_API_URL and KV_REST_API_TOKEN are set. Runs never overlap: the next slot is only computed once
// the current run has ended.
//
// Env (all optional):
//   SCAN_TIMES          UTC slots, default 01:05,03:05,05:05,07:05,09:05,13:05,17:05,21:05
//   SCAN_ARGS           flags for src/cli.ts, default --execute --publish --routine
//   SCAN_ON_START=1     also run once at boot (handy for the first check after a deploy)
//   SCAN_TIMEOUT_SECONDS  kill a run after this long, default 300 (Actions used a 5-minute job timeout)
//   SCAN_KEEP_REPORTS   timestamped reports to keep in out/, default 56 (one week at eight a day)
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { kvFromEnv } from "./journal/store.ts";
import { liveHolder } from "./server/lease.ts";
import { DEFAULT_SCAN_ARGS, DEFAULT_SCAN_TIMES, filesToPrune, nextRun, parseArgs, parseTimes } from "./schedule.ts";

const times = parseTimes(process.env.SCAN_TIMES?.trim() || DEFAULT_SCAN_TIMES);
const args = parseArgs(process.env.SCAN_ARGS?.trim() || DEFAULT_SCAN_ARGS);
const timeoutMs = Math.max(30, Number(process.env.SCAN_TIMEOUT_SECONDS) || 300) * 1000;
const keep = Math.max(1, Number(process.env.SCAN_KEEP_REPORTS) || 56);
const HEARTBEAT = "state/scheduler.json";

let stopping = false;
let child: ReturnType<typeof Bun.spawn> | null = null;
let lastRun: { startedAt: string; exitCode: number | null; seconds: number } | null = null;

const log = (msg: string) => console.log(`[${new Date().toISOString()}] ${msg}`);

function heartbeat(next: number) {
  mkdirSync("state", { recursive: true });
  writeFileSync(HEARTBEAT, JSON.stringify({ beat: new Date().toISOString(), nextRun: new Date(next).toISOString(), lastRun }));
}

function prune() {
  try {
    for (const f of filesToPrune(readdirSync("out"), keep)) rmSync(join("out", f));
  } catch {
    // no out/ yet
  }
}

/** The monolith's scan loop (src/server/main.ts) holds the "scan" lease in the shared store while it runs: this
 * scheduler then skips its slots (docs/server.md, cut-over). Without the store's variables there is no lease to read. */
const leaseKv = process.env.KV_REST_API_URL?.trim() || process.env.UPSTASH_REDIS_REST_URL?.trim() ? kvFromEnv(process.env) : null;

async function runScan() {
  const holder = leaseKv ? await liveHolder(leaseKv, "scan", Date.now()).catch(() => null) : null;
  if (holder) {
    log(`scan: skipped, the server's scan loop on ${holder.host} holds the lease`);
    return;
  }
  const started = Date.now();
  log(`scan: bun run src/cli.ts ${args.join(" ")}`);
  child = Bun.spawn(["bun", "run", "src/cli.ts", ...args], { stdout: "inherit", stderr: "inherit", env: process.env });
  const timer = setTimeout(() => {
    log(`scan: still running after ${timeoutMs / 1000}s, stopping it`);
    child?.kill();
  }, timeoutMs);
  const exitCode = await child.exited;
  clearTimeout(timer);
  child = null;
  const seconds = Math.round((Date.now() - started) / 1000);
  lastRun = { startedAt: new Date(started).toISOString(), exitCode, seconds };
  log(`scan: exit ${exitCode} after ${seconds}s`);
  prune();
}

for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.on(sig, () => {
    stopping = true;
    log(`${sig}: stopping${child ? " (waiting for the running scan)" : ""}`);
    if (!child) process.exit(0);
  });
}

log(`scheduler: slots ${process.env.SCAN_TIMES?.trim() || DEFAULT_SCAN_TIMES} UTC, args "${args.join(" ")}"`);
if (process.env.SCAN_ON_START === "1") await runScan();

while (!stopping) {
  const at = nextRun(Date.now(), times);
  log(`next scan at ${new Date(at).toISOString()}`);
  // Wake at least once a minute so the heartbeat stays fresh for the container health check.
  while (!stopping && Date.now() < at) {
    heartbeat(at);
    await Bun.sleep(Math.min(60_000, at - Date.now()));
  }
  if (stopping) break;
  await runScan();
}
process.exit(0);
