#!/usr/bin/env bun
// The radar watch (docs/radar-watch.md): measure every RADAR_INTERVAL_SEC (300), publish the snapshot and events to
// the radar-data branch, wake the interpretation routine on an urgent event.
//
//   bun run watch            loop forever (the container's command)
//   bun run watch --once     one tick, then exit (for any external cron)
//   bun run watch --dry      one tick, print the snapshot and events, publish and wake nothing
//   bun run watch --coins BTC,ETH
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { CORE } from "./config.ts";
import { collect, type SlowCache } from "./watch/collect.ts";
import { ghConfig, parseZones, publishFiles, readFile, rollEvents, stateJson } from "./watch/publish.ts";
import { tick } from "./watch/run.ts";
import { emptyWatchState, type RadarEvent, type WatchState, type ZonesFile } from "./watch/types.ts";
import { wake, wakeConfig, wakeDecision } from "./watch/wake.ts";

const env = process.env as Record<string, string | undefined>;
const argv = process.argv.slice(2);
const flag = (f: string) => argv.includes(f);
const opt = (f: string) => {
  const i = argv.indexOf(f);
  return i >= 0 ? argv[i + 1] : undefined;
};
const dry = flag("--dry");
const once = dry || flag("--once");
const coins = (opt("--coins") ?? env.RADAR_COINS ?? CORE.join(","))
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
const intervalMs = Math.max(60, Number(env.RADAR_INTERVAL_SEC) || 300) * 1000;
/** Ticks land this long after each interval boundary, so a 15m bar that just closed is published. */
const OFFSET_MS = 20_000;
const STATE = "state/watch.json";
const HEARTBEAT = "state/watch-heartbeat.json";

const gh = dry ? null : ghConfig(env);
const wcfg = wakeConfig(env);
const log = (m: string) => console.log(`[${new Date().toISOString()}] ${m}`);

function loadLocal(): WatchState | null {
  try {
    return JSON.parse(readFileSync(STATE, "utf8")) as WatchState;
  } catch {
    return null;
  }
}

let state: WatchState = loadLocal() ?? emptyWatchState();
let events: RadarEvent[] = [];
let zones: ZonesFile = { zones: [], lines: [] };
let zonesNote = "none yet";
const cache: SlowCache = {};

if (gh) {
  // A fresh container has no volume state: pick it up from the last published tick.
  try {
    if (!loadLocal()) {
      const s = await readFile(gh, gh.dataBranch, "radar/state.json");
      if (s) state = JSON.parse(s) as WatchState;
    }
    const e = await readFile(gh, gh.dataBranch, "radar/events.json");
    if (e) events = JSON.parse(e) as RadarEvent[];
  } catch (err) {
    log(`boot: could not read the data branch (${err instanceof Error ? err.message : err}); starting empty`);
  }
} else if (!dry) {
  log("RADAR_GITHUB_TOKEN not set: measuring only, nothing is published");
}

async function refreshZones() {
  if (!gh) {
    try {
      const { file, dropped } = parseZones(readFileSync(env.RADAR_ZONES_FILE ?? "radar-zones.json", "utf8"));
      zones = file;
      zonesNote = `local file${dropped.length ? `, dropped ${dropped.join(", ")}` : ""}`;
    } catch {
      zonesNote = "no zones (set RADAR_GITHUB_TOKEN or RADAR_ZONES_FILE)";
    }
    return;
  }
  try {
    const text = await readFile(gh, gh.zonesBranch, "radar/zones.json");
    if (text == null) {
      zonesNote = `no radar/zones.json on ${gh.zonesBranch}`;
      return;
    }
    const { file, dropped } = parseZones(text);
    zones = file;
    zonesNote = `${file.zones.length} zones, ${file.lines?.length ?? 0} lines (updated ${file.updatedAt ?? "?"})${dropped.length ? `; dropped ${dropped.join(", ")}` : ""}`;
  } catch (err) {
    zonesNote = `kept the last good zones (${err instanceof Error ? err.message : err})`;
  }
}

async function runTick() {
  const now = Date.now();
  await refreshZones();
  const { raws, venues } = await collect(coins, env, cache, fetch, now);
  const t = tick(raws, zones, state, now);
  state = t.state;
  events = rollEvents(events, t.events, now);
  const decision = wakeDecision(t.events, now, state.lastWake, wcfg);
  let woke = decision.reason;
  if (!dry && decision.wake.length) {
    const r = await wake(decision.wake, t.coins, t.generatedAt, env);
    woke = `routine ${r.routine}, ntfy ${r.ntfy}`;
    if (r.routine === "sent" || r.ntfy === "sent") state.lastWake = now;
  }
  const latest = {
    generatedAt: t.generatedAt,
    intervalSec: intervalMs / 1000,
    venues,
    zones: zonesNote,
    wake: woke,
    coins: t.coins,
    events24h: events.filter((e) => now - Date.parse(e.t) <= 24 * 3_600_000),
  };
  if (dry) {
    console.log(JSON.stringify({ ...latest, events: t.events }, null, 2));
    return;
  }
  mkdirSync("state", { recursive: true });
  writeFileSync(STATE, stateJson(state));
  if (gh) {
    try {
      await publishFiles(gh, { "radar/latest.json": JSON.stringify(latest), "radar/events.json": JSON.stringify(events), "radar/state.json": stateJson(state) }, `radar ${t.generatedAt}: ${t.events.length} event(s)`);
    } catch (err) {
      log(`publish failed: ${err instanceof Error ? err.message : err}`);
    }
  }
  const failed = Object.entries(venues).filter(([, v]) => v !== "ok").map(([k]) => k);
  log(`tick: ${raws.length}/${coins.length} coins, ${t.events.length} event(s)${t.events.length ? ` [${t.events.map((e) => `${e.severity} ${e.kind} ${e.coin}`).join(", ")}]` : ""}, wake: ${woke}${failed.length ? `, venues down: ${failed.join(", ")}` : ""}`);
}

async function safeTick() {
  try {
    await runTick();
  } catch (err) {
    log(`tick failed: ${err instanceof Error ? err.message : err}`);
  }
}

if (once) {
  await runTick();
  process.exit(0);
}

let stopping = false;
for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, () => (stopping = true));
log(`watch: ${coins.join(", ")} every ${intervalMs / 1000}s; publish ${gh ? `${gh.repo}@${gh.dataBranch}` : "off"}`);
await safeTick();
while (!stopping) {
  const next = Math.floor(Date.now() / intervalMs) * intervalMs + intervalMs + OFFSET_MS;
  while (!stopping && Date.now() < next) {
    mkdirSync("state", { recursive: true });
    writeFileSync(HEARTBEAT, JSON.stringify({ beat: new Date().toISOString(), next: new Date(next).toISOString() }));
    await Bun.sleep(Math.min(30_000, next - Date.now()));
  }
  if (!stopping) await safeTick();
}
process.exit(0);
