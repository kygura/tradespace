#!/usr/bin/env bun
// The radar watch (docs/radar-watch.md): an always-on service that measures every RADAR_INTERVAL_SEC (300) by fixed
// code. Fired signals go to the signal queue in the desk's store (one write per tick; src/watch/queue.ts) and the
// "tradespace events" routine is woken with the unreviewed batch by the queue's wake policy (src/watch/wake.ts); the
// store side of a tick, thesis pass included, is src/watch/desk.ts. With
// RADAR_PUBLISH_GIT=1 each signal is also committed as a file to signals/, as before. It measures; it never sizes or
// places a trade.
//
//   bun run watch            loop forever, with GET /healthz on PORT (the container's command)
//   bun run watch --once     one tick, then exit (the GitHub Actions fallback; no server)
//   bun run watch --dry      one tick, print the snapshot and events, write and wake nothing
//   bun run watch --smoke    write one test file to signals/ and fire the routine once with a test text, then exit
//   bun run watch --coins BTC,NVDA   only these symbols from radar/assets.json
//   bun run watch replay [--days 60] [--coins BTC,ETH]   replay the price and funding triggers over Hyperliquid history
//   bun run watch novelty [--days 365] [--coins BTC,ETH] replay the novelty detector over Hyperliquid daily history
//   bun run watch onchain    print the on-chain listener's per-check hit rates (onchain:stats in the desk store)
//   RADAR_ROLE=cexfeed bun run watch   the CEX feed instead of the watch (Fly): Binance and Bybit into the store
//   RADAR_SHADOW=1 bun run watch       measure and log only: no queue, wake, novelty, git or store write (a new host
//                                      running beside the live watch before a cutover)
//
// Sources (src/watch/collect.ts, docs/radar-watch.md "Sources"): Hyperliquid first; OKX, Binance and Bybit fill what it
// can't give yet, each value stamped with its venue and fetch time. Binance and Bybit refuse US hosts (Ample); there
// they are parked after the first refusal and their data comes from the CEX feed the Fly app writes to the store.
//
// The on-chain listener (src/onchain/, docs/onchain.md) runs as its own process, `bun run onchain` (ample.toml
// [services.onchain]): it needs only Hyperliquid, while this watch needs a host Binance and Bybit answer.
import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { kvFromEnv, type Kv } from "./journal/store.ts";
import type { Bar, HlCtx } from "./types.ts";
import type { MarketRegime } from "./regime.ts";
import { readRegime } from "./scan.ts";
import { collect, type SlowCache } from "./watch/collect.ts";
import { breadthDue, breadthSweep, type BreadthState } from "./watch/breadth.ts";
import { emptyNovelty, isNoveltyState, newerNovelty, noveltyDue, noveltyIo, noveltyStep, noveltyUniverse, NOVELTY_KEY, type NoveltyState } from "./watch/novelty.ts";
import { hlAtOiCap } from "./sources/hyperliquid.ts";
import { settle } from "./http.ts";
import { defaultConfig, parseConfig, parseProfiles, triggeredTtlMin, type Profiles, type RadarConfig } from "./watch/config.ts";
import { defaultAssets, hlDex, marketsOf, parseAssets, sessionCoins, type AssetsFile } from "./watch/assets.ts";
import { parseNarrative, type Narrative } from "./watch/narratives.ts";
import { ghConfig, listDir, parseZones, readFile, signalPath, stateJson, writeSignal } from "./watch/publish.ts";
import { tick } from "./watch/run.ts";
import { VenueGate } from "./watch/sources.ts";
import { EXTRA_VENUES, NotListed } from "./sources/venues.ts";
import { HlTakerFlow } from "./watch/hlflow.ts";
import { CEX_FEED_KEY, isCexFeed, type CexFeed } from "./watch/cexfeed.ts";
import { smoke } from "./watch/smoke.ts";
import { emptyWatchState, type RadarEvent, type WatchState, type ZonesFile } from "./watch/types.ts";
import { atOrAbove, isQuiet, wakeConfig } from "./watch/wake.ts";
import { loadEvents, type CalEvent } from "./intel/events.ts";
import { ForcedWriter } from "./watch/forced-store.ts";
import { forcedBrief } from "./watch/forced.ts";
import { DEFAULT_WINDOW_WAKE, windowItems } from "./watch/windows.ts";
import { seedFired, type SignalPayload } from "./watch/queue.ts";
import { WatchDesk, runThesisPass } from "./watch/desk.ts";
import { timingPass } from "./desk/timing.ts";
import { tapeFromTick } from "./thesis/checks.ts";
import { goalsPass, passLine } from "./goals/recheck.ts";
import { queueBreaks } from "./thesis/recheck.ts";
import { emptyWire, feedsFromEnv, fetchFeeds, wireItems, WIRE_TTL_MS, type FeedItem } from "./watch/wire.ts";

const env = process.env as Record<string, string | undefined>;
const argv = process.argv.slice(2);
const flag = (f: string) => argv.includes(f);
if (argv[0] === "replay") {
  // The trigger replay (src/watch/replay.ts): reads Hyperliquid history, touches no state, wakes nothing.
  process.exit(await (await import("./watch/replay-cli.ts")).main(argv.slice(1)));
}
if (argv[0] === "novelty") {
  // The novelty replay (src/watch/novelty-cli.ts): reads Hyperliquid history, touches no state, wakes nothing.
  process.exit(await (await import("./watch/novelty-cli.ts")).main(argv.slice(1)));
}
if (argv[0] === "onchain") {
  // The on-chain listener's record (src/onchain/outcome.ts): reads the store, changes nothing.
  const { STATS_KEY } = await import("./onchain/store.ts");
  const { statsText } = await import("./onchain/outcome.ts");
  const { DEFAULT_ONCHAIN } = await import("./onchain/config.ts");
  const s = await kvFromEnv(env).get(STATS_KEY);
  console.log(s ? statsText(s as Parameters<typeof statsText>[0], DEFAULT_ONCHAIN.horizons) : "no on-chain stats yet (onchain:stats is empty)");
  process.exit(0);
}
if (argv[0] === "cexfeed" || env.RADAR_ROLE?.trim() === "cexfeed") {
  // The CEX feed (src/watch/cexfeed-cli.ts): Binance and Bybit, fetched where they answer, into the shared store.
  process.exit(await (await import("./watch/cexfeed-cli.ts")).main(argv[0] === "cexfeed" ? argv.slice(1) : argv));
}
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
const NOVELTY_FILE = "state/novelty.json";
const REGIME_TTL_MS = 60 * 60_000;

/** Shadow: everything is measured and logged, nothing is queued, woken, committed or written to the store. */
const shadow = env.RADAR_SHADOW?.trim() === "1";
const gh = dry ? null : ghConfig(env);
/** Signal files in git are off by default (each was a commit to main and a Vercel build); the queue replaces them. */
const publishGit = !shadow && env.RADAR_PUBLISH_GIT?.trim() === "1";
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
const storeKv: Kv | null = env.KV_REST_API_URL?.trim() || env.UPSTASH_REDIS_REST_URL?.trim() || env.JOURNAL_DATA?.trim() ? countKv(kvFromEnv(env)) : null;
/** The store, read-only in shadow: only the CEX feed is read from it then. */
const deskKv: Kv | null = shadow ? null : storeKv;
const desk = deskKv ? new WatchDesk(deskKv, { env, fetch, log }) : null;
/** Venues refusing this host stay parked between ticks (src/watch/sources.ts). */
const gate = new VenueGate(env);
const notListed = new NotListed();
/** Hyperliquid taker flow from its trades stream (src/watch/hlflow.ts): only in the long-running loop. */
const flow = once ? null : new HlTakerFlow({ log });
/** The CEX feed, read once a tick when the store is reachable; the last good copy stays. */
let feed: CexFeed | null = null;
async function readFeed(venues: Record<string, string>) {
  if (!storeKv || !active().some((a) => a.cex)) return;
  try {
    const v = await storeKv.get(CEX_FEED_KEY);
    if (isCexFeed(v)) feed = v;
    else if (v == null) venues.feed = "none in the store";
  } catch (err) {
    venues.feed = `not read (${err instanceof Error ? err.message : err})`;
  }
}

function loadJson<T>(path: string): T | null {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return null;
  }
}

let state: WatchState = loadJson<WatchState>(STATE) ?? emptyWatchState();
/** A fresh process (a deploy, or the Actions fallback with a stale cache) takes the dedupe marks stored with the queue
 * before its first tick, so it does not fire again what is already queued. Its first tick queues what it measures. */
let seeded = false;
/** The breadth sweep's state (src/watch/breadth.ts): in memory, written on the queue's document with the tick's signals,
 * seeded from it by a fresh process. */
let breadth: BreadthState | null = null;
let lastTickAt: number | null = null;
/** The novelty job's state (src/watch/novelty.ts): the funding caches, the cooldowns and the pass in progress. Kept in
 * memory and in state/novelty.json (every tick it worked); the store's copy (NOVELTY_KEY) is read once per process, only
 * when a pass is owed, and written once a day, when the pass ends. Candles of the pass in progress stay in memory. */
let novelty: NoveltyState = (() => {
  const x = loadJson<unknown>(NOVELTY_FILE);
  return isNoveltyState(x) ? x : emptyNovelty();
})();
let noveltyRead = false;
let noveltyUnsaved = false;
const noveltyBars = new Map<string, Bar[]>();

async function runNovelty(now: number, assets: ReturnType<typeof active>, markets: HlCtx[]): Promise<{ events: RadarEvent[]; note: string } | null> {
  if (!deskKv || (!noveltyDue(novelty, now) && !noveltyUnsaved)) return null;
  if (!noveltyRead) {
    try {
      const v = await deskKv.get(NOVELTY_KEY);
      novelty = newerNovelty(novelty, isNoveltyState(v) ? v : null);
      noveltyRead = true;
    } catch (err) {
      return { events: [], note: `store not read (${err instanceof Error ? err.message : err})` };
    }
  }
  const r = await noveltyStep(novelty, () => noveltyUniverse(assets, markets), noveltyIo(fetch, () => now), now, noveltyBars);
  novelty = r.state;
  let note = r.note;
  if (r.calls || r.finished) {
    mkdirSync("state", { recursive: true });
    writeFileSync(`${NOVELTY_FILE}.tmp`, JSON.stringify(novelty));
    renameSync(`${NOVELTY_FILE}.tmp`, NOVELTY_FILE);
  }
  if (r.finished) noveltyUnsaved = true;
  if (noveltyUnsaved) {
    try {
      await deskKv.set(NOVELTY_KEY, novelty);
      noveltyUnsaved = false;
    } catch (err) {
      note += `; not stored (${err instanceof Error ? err.message : err}), retried next tick`;
    }
  }
  return { events: r.events, note };
}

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
if (shadow) log("shadow: measuring and logging only; the store is read for the CEX feed and never written");
else if (!desk && !dry) log("no desk store (KV_REST_API_URL or JOURNAL_DATA): no signal queue, so nothing wakes the routine");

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

/** The wire feeds' state (src/watch/wire.ts): headlines already seen, in memory; a restart re-learns them first. */
const wireFeeds = feedsFromEnv(env.RADAR_WIRE_FEEDS);
let wire = emptyWire();
let wireReadAt = 0;

/** The event calendar (src/intel/events.ts: macro.ts's releases and radar/events.json), re-read hourly; the last good
 * copy stays. The window keys already queued by this process (src/watch/windows.ts), so a moment is queued once. */
let calendar: { at: number; events: CalEvent[]; note: string } | null = null;
/** The trapped-side map on the desk store (src/watch/forced-store.ts), written when it moved or hourly. */
const forcedWriter = new ForcedWriter();
const windowSent = new Set<string>();
async function refreshCalendar(now: number, venues: Record<string, string>) {
  if (calendar && now - calendar.at < REGIME_TTL_MS) return;
  const c = await loadEvents(env).catch((err: unknown) => ({ events: calendar?.events ?? [], note: `failed: ${err instanceof Error ? err.message : err}` }));
  calendar = { at: now, events: c.events, note: c.note };
  venues.calendar = c.note.startsWith("failed") ? c.note : "ok";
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
  flow?.follow(assets.map((a) => a.hl));
  await readFeed(nvenues);
  const { raws, venues, markets, dexes } = await collect(assets, env, cache, fetch, now, { gate, prev: { hlOi: state.hlOi, hlOi1h: state.hlOi1h }, flow, feed, notListed });
  await refreshRegime(now, venues);
  await refreshCalendar(now, venues);
  Object.assign(venues, nvenues);
  if (desk && !seeded && !dry && !shadow) {
    try {
      const stored = await desk.queue.load();
      state = { ...state, fired: seedFired(state.fired, stored.fired) };
      if (stored.breadth && (!breadth || stored.breadth.at > breadth.at)) breadth = stored.breadth;
      seeded = true;
    } catch (err) {
      log(`queue not read before the tick: ${err instanceof Error ? err.message : err}`);
    }
  }
  const t = tick(raws, control.zones, state, now, { config: control.config, narratives, factors: marketsOf(assets), session: sessionCoins(assets), events: calendar?.events ?? [] });
  state = t.state;
  const wcfg = wakeConfig(env, control.config.wake);
  // The stop-out locks, read only when something is to be queued.
  let events = t.events;
  if (desk) {
    const c = await desk.cooldown(events, dry ? "low" : wcfg.minSeverity, now);
    events = c.events;
    if (c.note) venues.desk = c.note;
  }
  const fired = atOrAbove(events, wcfg.minSeverity);
  // The breadth sweep, once per UTC hour on the contexts this tick fetched (plus one OI-cap read per dex): its events
  // are low and always queued, whatever the queued severity, and never wake on their own.
  let wide: ReturnType<typeof breadthSweep>["events"] = [];
  let wideNote = "";
  if (dry || breadthDue(breadth, now)) {
    const caps = await Promise.all(dexes.map((d) => settle(hlAtOiCap(fetch, d))));
    const atCap = caps.every((c) => c.ok) ? new Set(caps.flatMap((c) => (c.ok ? c.value : []))) : null;
    if (!atCap) venues["hyperliquid:oicap"] = `failed: ${caps.flatMap((c) => (c.ok ? [] : [c.error])).join("; ")}`;
    const b = breadthSweep({ markets, dexes, atCap, exclude: new Set(assets.map((a) => a.hl)), state: breadth, fired: state.fired, now });
    breadth = b.state;
    wide = b.events;
    wideNote = `${b.rows.length} markets, ${wide.length} flagged`;
  }
  // The novelty job (src/watch/novelty.ts): once per closed UTC day, spread over ticks while its funding cache fills.
  // Its items are low or medium and always queued, like the breadth sweep's.
  let novel: RadarEvent[] = [];
  let novelNote = "";
  if (!dry && !shadow) {
    try {
      const n = await runNovelty(now, assets, markets);
      if (n) [novel, novelNote] = [n.events, n.note];
    } catch (err) {
      novelNote = `failed: ${err instanceof Error ? err.message : err}`;
    }
  }
  // Volatility windows (src/watch/windows.ts): a session window or a release about to start or just past queues one
  // "window" item, which wakes the routine past the floor (wake.ts).
  // Wire shocks (src/watch/wire.ts): the public feeds every WIRE_TTL_MS, a new shock headline queued as one high item.
  let wireQueued: ReturnType<typeof wireItems>["items"] = [];
  if (!dry && desk && wireFeeds.length && now - wireReadAt >= WIRE_TTL_MS) {
    wireReadAt = now;
    const f = await fetchFeeds(wireFeeds, fetch).catch(() => ({ items: [] as FeedItem[], failed: ["all"] }));
    const w = wireItems(f.items, wire, now);
    wire = w.state;
    wireQueued = w.items;
    venues.wire = f.failed.length === wireFeeds.length ? `failed: ${f.failed.join(", ")}` : "ok";
  }
  const win = windowItems(now, calendar?.events ?? [], { cfg: { ...DEFAULT_WINDOW_WAKE, ...control.config.wake.windows }, quiet: isQuiet(now, wcfg), sent: windowSent, signals: events });
  const failed = Object.entries(venues).filter(([, v]) => v !== "ok").map(([k]) => k);
  if (dry) {
    console.log(JSON.stringify({ generatedAt: t.generatedAt, venues, control: control.notes, regime: regime?.value ?? null, coins: t.coins, events, breadth: wide, windows: win.items.map((x) => x.text), fired: [...fired, ...wide].map((e) => signalPath(e)) }, null, 2));
    return;
  }
  const payloads: SignalPayload[] = [...fired, ...wide, ...novel].map((e) => ({
    event: e,
    asset: control.assets.assets.find((a) => a.symbol === e.coin) ?? null,
    // The forced map rides along trimmed to its top pressure items: the queue holds hundreds of snapshots.
    snapshot: t.coins[e.coin] ? { ...t.coins[e.coin], forced: forcedBrief(t.coins[e.coin]!.forced) } : null,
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
  // The desk's store: this tick's signals and the wake in one write, the wake sent, then the thesis pass (docs/THESIS.md)
  // after it so it never delays it: fired signals attach to open theses, every open thesis is rechecked against this
  // tick's tape, a break is queued once as a high thesis_break item (the next tick's wake carries it). A failed wake is
  // not retried here; the next tick decides again from the queue.
  let woke = "no desk store";
  let forcedNote = "off (no desk store)";
  let theses = "off (no desk store)";
  let goals = "off (no desk store)";
  let timingNote = "off (no desk store)";
  const queued = desk ? payloads.length + win.items.length + wireQueued.length : 0;
  let tapeMemo: ReturnType<typeof tapeFromTick> | null = null;
  const tape = () => (tapeMemo ??= tapeFromTick(now, t.coins, raws, state.hlOi));
  if (desk) {
    try {
      const d = await desk.tick({
        now,
        generatedAt: t.generatedAt,
        payloads,
        cfg: wcfg,
        regime: regime?.value ?? null,
        profiles: control.profiles,
        fired: state.fired,
        breadth: breadth ?? undefined,
        items: [...win.items, ...wireQueued],
        theses: () => runThesisPass({ kv: deskKv!, now, tape: tape(), fired, dir: gh?.dir, push: queueBreaks(deskKv!), log }),
        goals: () => goalsPass({ kv: deskKv!, now, sources: { tape: tape() } }).then(passLine),
        timing: () => timingPass(deskKv!, tape(), now, undefined, triggeredTtlMin(control.config)),
      });
      woke = d.woke;
      if (windowSent.size > 500) windowSent.clear(); // the queue dedupes by id anyway
      for (const k of win.keys) windowSent.add(k);
      theses = d.theses;
      goals = d.goals;
      timingNote = d.timing;
      budget.wakes += d.wakes;
    } catch (err) {
      woke = `desk failed: ${err instanceof Error ? err.message : err}`;
    }
    forcedNote = await forcedWriter.write(deskKv!, t.coins, now).catch((err: unknown) => `failed: ${err instanceof Error ? err.message : err}`);
  }
  mkdirSync("state", { recursive: true });
  // Temp file then rename: a crash mid-write must never leave a torn watch.json on the volume.
  writeFileSync(`${STATE}.tmp`, stateJson(state));
  renameSync(`${STATE}.tmp`, STATE);
  lastTickAt = now;
  logBudget(now);
  log(`tick${shadow ? " (shadow)" : ""}: ${raws.length}/${assets.length} assets, ${t.events.length} event(s)${t.events.length ? ` [${t.events.map((e) => `${e.severity} ${e.kind} ${e.coin}`).join(", ")}]` : ""}${wideNote ? `, breadth ${wideNote}` : ""}${novelNote ? `, novelty ${novelNote}` : ""}, ${queued} queued${publishGit ? `, ${files.length} file(s)` : ""}, wake: ${woke}, forced: ${forcedNote}, theses: ${theses}, goals: ${goals}, timing: ${timingNote}${failed.length ? `, venues down: ${failed.join(", ")}` : ""}; sources: ${sourceLine(raws)}`);
}

/** "oi.cex okx×3, taker hyperliquid×6 okx×2, …": which venue each fallback reading came from this tick. */
function sourceLine(raws: Awaited<ReturnType<typeof collect>>["raws"]): string {
  const by: Record<string, Record<string, number>> = {};
  // The extra venues' current funding and OI are counted as one entry per venue (coins answered), not per reading.
  const extra = new Set(EXTRA_VENUES.map((a) => a.venue));
  const others: Record<string, Set<string>> = {};
  for (const r of raws)
    for (const [k, v] of Object.entries(r.sources ?? {})) {
      const [kind, venue] = k.split(".");
      if ((kind === "funding" || kind === "oi") && venue && (extra.has(venue) || k === "oi.okx")) (others[venue] ??= new Set()).add(r.coin);
      else if (!k.startsWith("bars") && k !== "mark" && k !== "funding.hl" && k !== "oi.hl") (by[k] ??= {})[v.venue] = (by[k]![v.venue] ?? 0) + 1;
    }
  const line = Object.entries(by).map(([k, m]) => `${k} ${Object.entries(m).map(([v, n]) => `${v}×${n}`).join(" ")}`);
  if (Object.keys(others).length) line.push(`venues now ${Object.entries(others).map(([v, c]) => `${v}×${c.size}`).join(" ")}`);
  return line.join(", ") || "hyperliquid only";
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

// Hosts that pause idle servers (Ample): a self-ping through the public URL every 25 s keeps the loop running.
const self = env.PUBLIC_URL?.trim();
if (self) setInterval(() => fetch(new URL("/healthz", self), { signal: AbortSignal.timeout(10_000) }).catch(() => {}), 25_000);
let stopping = false;
for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, () => (stopping = true));
await refreshControl();
log(`watch${shadow ? " (shadow: logs only)" : ""}: ${active().map((a) => a.symbol).join(", ")} every ${intervalMs / 1000}s; health on :${server.port}; signals ${desk ? `queued in the desk store (${deskKv!.kind})` : "off"}${gh && publishGit ? ` and committed to ${gh.repo}@${gh.branch}/${gh.dir}` : ""}`);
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
flow?.stop();
server.stop();
process.exit(0);
