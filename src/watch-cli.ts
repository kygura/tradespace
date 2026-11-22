#!/usr/bin/env bun
// The radar watch (docs/radar-watch.md): an always-on service that measures every RADAR_INTERVAL_SEC (300) by fixed
// code, serves what it measured over its own API and MCP server, exports it to the radar-data branch, and wakes the
// interpretation routine on an urgent event. Its settings live in one store (the radar-control branch) that the MCP
// tools, hand edits and the routine all share. It measures and exposes; it never sizes or places a trade.
//
//   bun run watch            loop forever and serve the API on PORT (the container's command)
//   bun run watch --once     one tick, then exit (for any external cron; no API)
//   bun run watch --dry      one tick, print the snapshot and events, publish and wake nothing
//   bun run watch --coins BTC,ETH
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { CORE } from "./config.ts";
import { cooldownView, readCooldown, type CooldownView } from "./journal/cooldown.ts";
import { kvFromEnv, type Kv } from "./journal/store.ts";
import type { MarketRegime } from "./regime.ts";
import { readRegime } from "./scan.ts";
import { createApi } from "./watch/api.ts";
import { collect, type SlowCache } from "./watch/collect.ts";
import { configView, defaultConfig, parseConfig, parseGoals, parseProfiles, type Goals, type Profiles, type RadarConfig } from "./watch/config.ts";
import { historyRows, rollHistory, type HistoryRow } from "./watch/history.ts";
import { createRadarMcp } from "./watch/mcp.ts";
import { ghConfig, parseZones, publishFiles, readFile, rollEvents, stateJson } from "./watch/publish.ts";
import { tick } from "./watch/run.ts";
import { FileStore, GitStore, type ControlName, type ControlStore } from "./watch/store.ts";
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
/** The deploy's watchlist; radar/config.json's watch.coins replaces it while set (the --coins flag wins over both). */
const coinFlag = opt("--coins");
const baseCoins = (coinFlag ?? env.RADAR_COINS ?? CORE.join(","))
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
const intervalMs = Math.max(60, Number(env.RADAR_INTERVAL_SEC) || 300) * 1000;
/** Ticks land this long after each interval boundary, so a 15m bar that just closed is published. */
const OFFSET_MS = 20_000;
const STATE = "state/watch.json";
const HISTORY = "state/watch-history.json";
const HEARTBEAT = "state/watch-heartbeat.json";
const REGIME_TTL_MS = 60 * 60_000;

const gh = dry ? null : ghConfig(env);
// One settings store for everyone: the control branch when the watch can reach GitHub, a local folder otherwise.
const store: ControlStore = gh ? new GitStore(gh) : new FileStore(env.RADAR_CONTROL_DIR?.trim() || "radar");
// The desk's own store, for its stop-out cooldowns (calm-desk spec §3): Redis when KV_REST_API_URL is set, the
// journal's file when JOURNAL_DATA is. Without either the watch runs without them.
const deskKv: Kv | null = env.KV_REST_API_URL?.trim() || env.UPSTASH_REDIS_REST_URL?.trim() || env.JOURNAL_DATA?.trim() ? kvFromEnv(env) : null;
const log = (m: string) => console.log(`[${new Date().toISOString()}] ${m}`);

function loadJson<T>(path: string): T | null {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return null;
  }
}

let state: WatchState = loadJson<WatchState>(STATE) ?? emptyWatchState();
let events: RadarEvent[] = [];
let history: HistoryRow[] = loadJson<HistoryRow[]>(HISTORY) ?? [];
let latest: (Record<string, unknown> & { generatedAt: string }) | null = null;

/** What the readers control, from the control branch (or local files without a token). The last good copy stays. */
const control = {
  zones: { zones: [], lines: [] } as ZonesFile,
  config: defaultConfig() as RadarConfig,
  profiles: { accounts: [] } as Profiles,
  goals: { version: 0, entries: [] } as Goals,
  notes: { zones: "none yet", config: "defaults", profiles: "none yet", goals: "none yet" } as Record<ControlName, string>,
};
const coins = () => (coinFlag ? baseCoins : (control.config.coins ?? baseCoins));
const cache: SlowCache = {};
let regime: { at: number; value: MarketRegime | null; note: string } | null = null;

if (gh) {
  // A fresh container has no volume state: pick it up from the last export.
  try {
    if (!loadJson(STATE)) {
      const s = await readFile(gh, gh.dataBranch, "radar/state.json");
      if (s) state = JSON.parse(s) as WatchState;
    }
    const e = await readFile(gh, gh.dataBranch, "radar/events.json");
    if (e) events = JSON.parse(e) as RadarEvent[];
    if (!history.length) {
      const h = await readFile(gh, gh.dataBranch, "radar/history.json");
      if (h) history = JSON.parse(h) as HistoryRow[];
    }
  } catch (err) {
    log(`boot: could not read the data branch (${err instanceof Error ? err.message : err}); starting empty`);
  }
} else if (!dry) {
  log(`RADAR_GITHUB_TOKEN not set: no branch export; settings in ${store.where}`);
}

async function refreshControl() {
  const step = async (name: ControlName, apply: (text: string) => string) => {
    try {
      const { text } = await store.read(name);
      control.notes[name] = text == null ? (name === "config" ? "defaults (no radar/config.json)" : `none (no radar/${name}.json in ${store.where})`) : apply(text);
    } catch (err) {
      control.notes[name] = `kept the last good copy (${err instanceof Error ? err.message : err})`;
    }
  };
  const dropped = (d: string[]) => (d.length ? `; dropped ${d.join(", ")}` : "");
  await Promise.all([
    step("zones", (t) => {
      const { file, dropped: d } = parseZones(t);
      control.zones = file;
      return `${file.zones.length} zones, ${file.lines?.length ?? 0} lines (updated ${file.updatedAt ?? "?"})${dropped(d)}`;
    }),
    step("config", (t) => {
      const { config, dropped: d } = parseConfig(t);
      control.config = config;
      return `from radar/config.json (updated ${config.updatedAt ?? "?"})${dropped(d)}`;
    }),
    step("profiles", (t) => {
      const { profiles, dropped: d } = parseProfiles(t);
      control.profiles = profiles;
      return `${profiles.accounts.length} accounts (updated ${profiles.updatedAt ?? "?"})${dropped(d)}`;
    }),
    step("goals", (t) => {
      const { goals, dropped: d } = parseGoals(t);
      control.goals = goals;
      return `${goals.entries.filter((g) => g.status === "active").length} active of ${goals.entries.length}, version ${goals.version}${dropped(d)}`;
    }),
  ]);
}

/** The higher-timeframe regime (src/regime.ts, the scan's own read), refreshed hourly. */
async function refreshRegime(now: number, venues: Record<string, string>) {
  if (regime && now - regime.at < REGIME_TTL_MS && Math.floor(regime.at / 86_400_000) === Math.floor(now / 86_400_000)) return;
  const v: Record<string, string> = {};
  try {
    const value = await readRegime(coins(), fetch, now, null, v);
    regime = { at: now, value, note: v.daily ?? "ok" };
  } catch (err) {
    regime = { at: now, value: regime?.value ?? null, note: `failed: ${err instanceof Error ? err.message : err}` };
  }
  venues.regime = regime.note;
}

async function runTick() {
  const now = Date.now();
  await refreshControl();
  const list = coins();
  const { raws, venues } = await collect(list, env, cache, fetch, now);
  await refreshRegime(now, venues);
  let cooldown: CooldownView | null = null;
  if (deskKv) {
    try {
      cooldown = cooldownView(await readCooldown(deskKv, now), now);
      venues.desk = "ok";
    } catch (err) {
      venues.desk = `failed: ${err instanceof Error ? err.message : err}`;
    }
  }
  const t = tick(raws, control.zones, state, now, { config: control.config, cooldown });
  state = t.state;
  events = rollEvents(events, t.events, now);
  history = rollHistory(history, historyRows(t.coins), now);
  const wcfg = wakeConfig(env, control.config.wake);
  const decision = wakeDecision(t.events, now, state.lastWake, wcfg);
  let woke = decision.reason;
  if (!dry && decision.wake.length) {
    const r = await wake(decision.wake, t.coins, t.generatedAt, env);
    woke = `routine ${r.routine}, ntfy ${r.ntfy}`;
    if (r.routine === "sent" || r.ntfy === "sent") state.lastWake = now;
  }
  latest = {
    generatedAt: t.generatedAt,
    intervalSec: intervalMs / 1000,
    venues,
    control: control.notes,
    config: configView(control.config),
    regime: regime?.value ?? null,
    profiles: control.profiles,
    goals: control.goals.entries.filter((g) => g.status === "active"),
    watchlist: list,
    cooldown,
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
  writeFileSync(HISTORY, JSON.stringify(history));
  if (gh) {
    try {
      const day = history.filter((r) => now - Date.parse(r.t) <= 24 * 3_600_000);
      await publishFiles(
        gh,
        { "radar/latest.json": JSON.stringify(latest), "radar/events.json": JSON.stringify(events), "radar/history.json": JSON.stringify(day), "radar/state.json": stateJson(state) },
        `radar ${t.generatedAt}: ${t.events.length} event(s)`,
      );
    } catch (err) {
      log(`publish failed: ${err instanceof Error ? err.message : err}`);
    }
  }
  const failed = Object.entries(venues).filter(([, v]) => v !== "ok").map(([k]) => k);
  log(`tick: ${raws.length}/${list.length} coins, ${t.events.length} event(s)${t.events.length ? ` [${t.events.map((e) => `${e.severity} ${e.kind} ${e.coin}`).join(", ")}]` : ""}, wake: ${woke}${failed.length ? `, venues down: ${failed.join(", ")}` : ""}`);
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

const port = Number(env.PORT) || 8080;
const settings = () => ({ notes: control.notes, watchlist: coins(), zones: control.zones, config: configView(control.config), profiles: control.profiles, goals: control.goals });
const api = createApi({ latest: () => latest, events: () => events, history: () => history, control: settings }, { token: env.RADAR_API_TOKEN, intervalMs });
const mcp = createRadarMcp({ store, latest: () => latest, events: () => events, history: () => history, settings, afterWrite: refreshControl }, { token: env.RADAR_API_TOKEN });
const server = Bun.serve({
  hostname: env.HOST?.trim() || "0.0.0.0",
  port,
  fetch: (req) => {
    const p = new URL(req.url).pathname;
    return p === "/mcp" || p.startsWith("/mcp/") ? mcp(req) : api(req);
  },
});

let stopping = false;
for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, () => (stopping = true));
log(`watch: every ${intervalMs / 1000}s; API and MCP on :${server.port} (${env.RADAR_API_TOKEN?.trim() ? "on" : "off: set RADAR_API_TOKEN"}); settings in ${store.where}; export ${gh ? `${gh.repo}@${gh.dataBranch}` : "off"}`);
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
server.stop();
process.exit(0);
