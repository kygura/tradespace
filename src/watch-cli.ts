#!/usr/bin/env bun
// The radar watch (docs/radar-watch.md): an always-on service that measures every RADAR_INTERVAL_SEC (300) by fixed
// code. Fired signals go to the signal queue in the desk's store (one write per tick; src/watch/queue.ts) and the
// "tradespace events" routine is woken with the unreviewed batch by the queue's wake policy (src/watch/wake.ts). With
// RADAR_PUBLISH_GIT=1 each signal is also committed as a file to signals/, as before. It measures; it never sizes or
// places a trade.
//
//   bun run watch            loop forever, with GET /healthz on PORT (the container's command)
//   bun run watch --once     one tick, then exit (the GitHub Actions fallback; no server)
//   bun run watch --dry      one tick, print the snapshot and events, write and wake nothing
//   bun run watch --smoke    write one test file to signals/ and fire the routine once with a test text, then exit
//   bun run watch --coins BTC,NVDA   only these symbols from radar/assets.json
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { cooldownView, readCooldown, type CooldownView } from "./journal/cooldown.ts";
import { kvFromEnv, type Kv } from "./journal/store.ts";
import type { MarketRegime } from "./regime.ts";
import { readRegime } from "./scan.ts";
import { collect, type SlowCache } from "./watch/collect.ts";
import { defaultConfig, parseConfig, parseProfiles, type Profiles, type RadarConfig } from "./watch/config.ts";
import { defaultAssets, hlDex, parseAssets, type AssetsFile } from "./watch/assets.ts";
import { parseNarrative, type Narrative } from "./watch/narratives.ts";
import { ghConfig, listDir, parseZones, readFile, signalPath, stateJson, writeSignal } from "./watch/publish.ts";
import { tick } from "./watch/run.ts";
import { smoke } from "./watch/smoke.ts";
import { emptyWatchState, type WatchState, type ZonesFile } from "./watch/types.ts";
import { atOrAbove, isQuiet, queueWake, wake, wakeConfig } from "./watch/wake.ts";
import { WatchQueue, toQueued, type SignalPayload } from "./watch/queue.ts";
import { tapeFromTick } from "./thesis/checks.ts";
import { ntfyPush, thesisPass } from "./thesis/recheck.ts";

const env = process.env as Record<string, string | undefined>;
const argv = process.argv.slice(2);
const flag = (f: string) => argv.includes(f);
if (flag("--smoke")) {
  // Over `fly ssh console` the shell may not carry the app's secrets: take them from the running watch process.
  const procEnv = (pid: string): Record<string, string> => {
    try {
      const lines = readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").filter((l) => l.includes("="));
      return Object.fromEntries(lines.map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
    } catch {
      return {};
    }
  };
  let running: Record<string, string> = {};
  try {
    for (const pid of readdirSync("/proc").filter((d) => /^\d+$/.test(d) && d !== String(process.pid))) {
      const cmd = (() => { try { return readFileSync(`/proc/${pid}/cmdline`, "utf8"); } catch { return ""; } })();
      if (cmd.includes("watch-cli.ts") && !cmd.includes("--smoke")) running = { ...running, ...procEnv(pid) };
    }
  } catch {}
  const pid1: Record<string, string> = { ...procEnv("1"), ...running };
  const r = await smoke({ ...pid1, ...Object.fromEntries(Object.entries(env).filter(([, v]) => v)) });
  console.log(`smoke: file ${r.file}; routine ${r.routine}`);
  process.exit(r.ok ? 0 : 1);
}
const opt = (f: string) => {
  const i = argv.indexOf(f);
  return i >= 0 ? argv[i + 1] : undefined;
};
const dry = flag("--dry");
const once = dry || flag("--once");
/** --coins or RADAR_COINS narrows radar/assets.json to these symbols (a dev convenience); unset tracks the whole list. */
const only = (() => {
  const raw = opt("--coins") ?? env.RADAR_COINS;
  return raw ? new Set(raw.split(",").map((s) => s.trim().toUpperCase()).filter(Boolean)) : null;
})();
const intervalMs = Math.max(60, Number(env.RADAR_INTERVAL_SEC) || 300) * 1000;
/** Ticks land this long after each interval boundary, so a 15m bar that just closed is published. */
const OFFSET_MS = 20_000;
const STATE = "state/watch.json";
const HEARTBEAT = "state/watch-heartbeat.json";
const REGIME_TTL_MS = 60 * 60_000;

const gh = dry ? null : ghConfig(env);
/** Signal files in git are off by default (each was a commit to main and a Vercel build); the queue replaces them. */
const publishGit = env.RADAR_PUBLISH_GIT?.trim() === "1";
const log = (m: string) => console.log(`[${new Date().toISOString()}] ${m}`);
// The desk's own store: its stop-out cooldowns (calm-desk spec §3), the thesis ledger and the signal queue. Redis when
// KV_REST_API_URL is set, the journal's file when JOURNAL_DATA is. Without either the watch runs without them. Every
// command is counted and the count logged once an hour with the wakes (the store and the routine are on free tiers).
const budget = { hour: Math.floor(Date.now() / 3_600_000), kv: 0, wakes: 0 };
function countKv(kv: Kv): Kv {
  return new Proxy(kv, {
    get(target, prop, recv) {
      const v = Reflect.get(target, prop, recv);
      if (typeof v !== "function" || prop === "kind") return v;
      return (...args: unknown[]) => {
        budget.kv += prop === "push" ? 2 : 1;
        return (v as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
}
function logBudget(now: number) {
  const hour = Math.floor(now / 3_600_000);
  if (hour === budget.hour) return;
  log(`budget ${new Date(budget.hour * 3_600_000).toISOString().slice(0, 13)}h: ${budget.kv} kv command(s), ${budget.wakes} wake(s)`);
  Object.assign(budget, { hour, kv: 0, wakes: 0 });
}
const deskKv: Kv | null = env.KV_REST_API_URL?.trim() || env.UPSTASH_REDIS_REST_URL?.trim() || env.JOURNAL_DATA?.trim() ? countKv(kvFromEnv(env)) : null;
const queue = deskKv ? new WatchQueue(deskKv) : null;
/** Open theses as of the last thesis pass, for the idle backstop. */
let openTheses = 0;

function loadJson<T>(path: string): T | null {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return null;
  }
}

const saved = loadJson<WatchState>(STATE);
let state: WatchState = saved ?? emptyWatchState();
/** Without saved state (a fresh container) the first tick only learns: every edge would look new and fire again. */
let warm = saved != null;
let lastTickAt: number | null = null;

/** What the readers control, from the control branch (or local files without a token). The last good copy stays. */
const control = {
  zones: { zones: [], lines: [] } as ZonesFile,
  config: defaultConfig() as RadarConfig,
  profiles: { accounts: [] } as Profiles,
  assets: { assets: defaultAssets() } as AssetsFile,
  notes: { assets: "CORE", zones: "none yet", config: "defaults", profiles: "none yet", narratives: "none yet" } as Record<"assets" | "zones" | "config" | "profiles" | "narratives", string>,
};
const cache: SlowCache = {};
let regime: { at: number; value: MarketRegime | null; note: string } | null = null;

if (!gh && !dry) log("RADAR_GITHUB_TOKEN not set: settings read from RADAR_CONTROL_DIR");
if (!queue && !dry) log("no desk store (KV_REST_API_URL or JOURNAL_DATA): no signal queue, so nothing wakes the routine");

const active = () => control.assets.assets.filter((a) => !only || only.has(a.symbol));

async function readControlFile(name: "assets" | "zones" | "config" | "profiles"): Promise<string | null> {
  if (gh) return readFile(gh, gh.branch, `radar/${name}.json`);
  try {
    return readFileSync(`${env.RADAR_CONTROL_DIR ?? "radar"}/${name}.json`, "utf8");
  } catch {
    return null;
  }
}

async function refreshControl() {
  const where = gh ? gh.branch : (env.RADAR_CONTROL_DIR ?? "radar");
  const step = async (name: "assets" | "zones" | "config" | "profiles", apply: (text: string) => string) => {
    try {
      const text = await readControlFile(name);
      control.notes[name] = text == null ? (name === "config" ? "defaults (no radar/config.json)" : name === "assets" ? "CORE crypto (no radar/assets.json)" : `none (no radar/${name}.json on ${where})`) : apply(text);
    } catch (err) {
      control.notes[name] = `kept the last good copy (${err instanceof Error ? err.message : err})`;
    }
  };
  const dropped = (d: string[]) => (d.length ? `; dropped ${d.join(", ")}` : "");
  await Promise.all([
    step("assets", (t) => {
      const { file, dropped: d } = parseAssets(t);
      // An empty or fully broken list would silence the watch: keep the last good one.
      if (!file.assets.length) throw new Error(`no usable assets${dropped(d)}`);
      control.assets = file;
      const eq = file.assets.filter((a) => a.class === "equity").length;
      return `${file.assets.length} assets, ${eq} equities (updated ${file.updatedAt ?? "?"})${dropped(d)}`;
    }),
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
  ]);
}

/** narratives/*.json, re-read only when a file's sha changes. A file that can't be parsed is named in the note. */
const narrativeCache = new Map<string, { sha: string; n: Narrative | null; problem?: string }>();
let narratives: Narrative[] = [];
async function refreshNarratives(venues: Record<string, string>) {
  try {
    const problems: string[] = [];
    if (gh) {
      const files = (await listDir(gh, gh.branch, "narratives")).filter((x) => x.name.endsWith(".json"));
      for (const k of [...narrativeCache.keys()]) if (!files.some((x) => x.path === k)) narrativeCache.delete(k);
      for (const x of files) {
        if (narrativeCache.get(x.path)?.sha === x.sha) continue;
        const text = await readFile(gh, gh.branch, x.path);
        const r = text == null ? { narrative: null, problem: "gone" } : parseNarrative(text, x.name.replace(/\.json$/, ""));
        narrativeCache.set(x.path, { sha: x.sha, n: r.narrative, problem: r.problem });
      }
    } else {
      const dir = env.RADAR_NARRATIVES_DIR ?? "narratives";
      narrativeCache.clear();
      for (const name of (() => { try { return readdirSync(dir); } catch { return []; } })().filter((x) => x.endsWith(".json"))) {
        const r = parseNarrative(readFileSync(`${dir}/${name}`, "utf8"), name.replace(/\.json$/, ""));
        narrativeCache.set(name, { sha: "", n: r.narrative, problem: r.problem });
      }
    }
    narratives = [...narrativeCache.values()].flatMap((v) => (v.n ? [v.n] : []));
    for (const v of narrativeCache.values()) if (v.problem) problems.push(v.problem);
    const open = narratives.filter((n) => n.status === "open").length;
    control.notes.narratives = `${open} open of ${narratives.length}${problems.length ? `; skipped ${problems.join(", ")}` : ""}`;
  } catch (err) {
    control.notes.narratives = `kept the last good set (${err instanceof Error ? err.message : err})`;
    venues.narratives = "failed";
  }
}

/** The higher-timeframe regime (src/regime.ts, the scan's own read), refreshed hourly. */
async function refreshRegime(now: number, venues: Record<string, string>) {
  if (regime && now - regime.at < REGIME_TTL_MS && Math.floor(regime.at / 86_400_000) === Math.floor(now / 86_400_000)) return;
  const v: Record<string, string> = {};
  try {
    // The regime is the scan's crypto read on Hyperliquid's main perps.
    const crypto = active().filter((a) => a.class === "crypto" && !hlDex(a.hl)).map((a) => a.hl);
    const value = await readRegime(crypto, fetch, now, null, v);
    regime = { at: now, value, note: v.daily ?? "ok" };
  } catch (err) {
    regime = { at: now, value: regime?.value ?? null, note: `failed: ${err instanceof Error ? err.message : err}` };
  }
  venues.regime = regime.note;
}

async function runTick() {
  const now = Date.now();
  await refreshControl();
  const nvenues: Record<string, string> = {};
  await refreshNarratives(nvenues);
  const assets = active();
  const { raws, venues } = await collect(assets, env, cache, fetch, now);
  await refreshRegime(now, venues);
  Object.assign(venues, nvenues);
  let cooldown: CooldownView | null = null;
  if (deskKv) {
    try {
      cooldown = cooldownView(await readCooldown(deskKv, now), now);
      venues.desk = "ok";
    } catch (err) {
      venues.desk = `failed: ${err instanceof Error ? err.message : err}`;
    }
  }
  const t = tick(raws, control.zones, state, now, { config: control.config, cooldown, narratives });
  state = t.state;
  const wcfg = wakeConfig(env, control.config.wake);
  const fired = warm || dry ? atOrAbove(t.events, wcfg.minSeverity) : [];
  const failed = Object.entries(venues).filter(([, v]) => v !== "ok").map(([k]) => k);
  if (dry) {
    console.log(JSON.stringify({ generatedAt: t.generatedAt, venues, control: control.notes, regime: regime?.value ?? null, cooldown, coins: t.coins, events: t.events, fired: fired.map((e) => signalPath(e)) }, null, 2));
    return;
  }
  const payloads: SignalPayload[] = fired.map((e) => ({
    event: e,
    asset: control.assets.assets.find((a) => a.symbol === e.coin) ?? null,
    snapshot: t.coins[e.coin] ?? null,
    narratives: narratives.filter((n) => n.status === "open" && n.assets.some((a) => a.symbol === e.coin)),
    generatedAt: t.generatedAt,
  }));
  // RADAR_PUBLISH_GIT=1: also one file per fired signal, as before the queue (the regime and profiles inline).
  const files: string[] = [];
  if (gh && publishGit) {
    for (const p of payloads) {
      const path = signalPath(p.event, gh.dir);
      const body = JSON.stringify({ ...p, regime: regime?.value ?? null, profiles: control.profiles }, null, 2);
      try {
        await writeSignal(gh, path, body, `signal: ${p.event.severity} ${p.event.kind} ${p.event.coin}`);
        files.push(path);
      } catch (err) {
        log(`signal file failed: ${err instanceof Error ? err.message : err}`);
      }
    }
  }
  // The queue: this tick's signals in one write, then the wake policy on what is still unreviewed. A failed write or
  // wake is not retried here; the next tick decides again.
  let woke = warm ? "no desk store" : "warming up (no saved state)";
  let queued = 0;
  if (queue && warm) {
    try {
      const q = await queue.sync(payloads.map(toQueued), { regime: regime?.value ?? null, profiles: control.profiles, at: t.generatedAt });
      queued = payloads.length;
      const call = queueWake(q.items, now, state.lastWake, wcfg, openTheses > 0);
      woke = call.reason;
      if (call.wake) {
        const r = await wake(call, t.generatedAt, env, fetch);
        woke = `${call.reason}: ${call.batch.length} signal(s)${call.quiet ? ", quiet" : ""}, routine ${r.routine}, ntfy ${r.ntfy}`;
        if (r.routine === "sent") {
          state.lastWake = now;
          budget.wakes += 1;
        }
      }
    } catch (err) {
      woke = `queue failed: ${err instanceof Error ? err.message : err}`;
    }
  }
  // The thesis ledger (docs/THESIS.md), on the desk's store, after the wake so it never delays it: fired signals attach
  // to open theses, then every open thesis is rechecked against this tick's tape; a break is pushed once (never in quiet
  // hours, never without NTFY_TOPIC; the mark is set only after delivery). The pass has a budget; the rest waits a tick.
  let theses = "off (no desk store)";
  if (deskKv) {
    try {
      theses = await thesisPass({
        kv: deskKv,
        now,
        tape: tapeFromTick(now, t.coins, raws, state.hlOi),
        fired: queued ? fired : [],
        dir: gh?.dir,
        quiet: isQuiet(now, wcfg),
        push: ntfyPush(env, fetch),
        log,
        onChecked: (n) => (openTheses = n),
      });
    } catch (err) {
      theses = `failed: ${err instanceof Error ? err.message : err}`;
    }
  }
  warm = true;
  mkdirSync("state", { recursive: true });
  writeFileSync(STATE, stateJson(state));
  lastTickAt = now;
  logBudget(now);
  log(`tick: ${raws.length}/${assets.length} assets, ${t.events.length} event(s)${t.events.length ? ` [${t.events.map((e) => `${e.severity} ${e.kind} ${e.coin}`).join(", ")}]` : ""}, ${queued} queued${publishGit ? `, ${files.length} file(s)` : ""}, wake: ${woke}, theses: ${theses}${failed.length ? `, venues down: ${failed.join(", ")}` : ""}`);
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
// Only a health check, for Fly's check and the Actions fallback: 200 while ticks are fresh.
const server = Bun.serve({
  hostname: env.HOST?.trim() || "0.0.0.0",
  port,
  fetch(req) {
    if (new URL(req.url).pathname !== "/healthz") return new Response("not found", { status: 404 });
    const age = lastTickAt == null ? null : Date.now() - lastTickAt;
    const ok = age != null && age <= 3 * intervalMs;
    return Response.json({ ok, ageSec: age == null ? null : Math.round(age / 1000) }, { status: ok ? 200 : 503 });
  },
});

let stopping = false;
for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, () => (stopping = true));
await refreshControl();
log(`watch: ${active().map((a) => a.symbol).join(", ")} every ${intervalMs / 1000}s; health on :${server.port}; signals ${queue ? `queued in the desk store (${deskKv!.kind})` : "off"}${gh && publishGit ? ` and committed to ${gh.repo}@${gh.branch}/${gh.dir}` : ""}`);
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
