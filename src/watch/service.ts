// The radar watch as a service: one tick (runTick) and what it needs between ticks, held in a closure. src/watch-cli.ts
// runs it alone (Ample, Fly, the Actions fallback); src/server/main.ts runs it as one loop of the monolith. Measures
// only: it never sizes or places a trade. Sources, shadow mode and the CEX feed: see src/watch-cli.ts and
// docs/radar-watch.md.
import { PAPER_ID, paperKv } from "../paper/kv.ts";
import { lookAtPlans } from "../goals/steps.ts";
import { lookAtStanding } from "../say/waiting.ts";
import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { formatTimeframe } from "../timeframe.ts";
import { kvFromEnv, RedisKv, storeBytes, type Kv } from "../journal/store.ts";
import { storeConfigured } from "../desk/store.ts";
import type { Bar, HlCtx } from "../types.ts";
import type { MarketRegime } from "../regime.ts";
import { readRegime } from "../scan.ts";
import { collect, type SlowCache } from "./collect.ts";
import { breadthDue, breadthSweep, type BreadthState } from "./breadth.ts";
import { emptyNovelty, isNoveltyState, newerNovelty, noveltyDue, noveltyIo, noveltyStep, noveltyUniverse, NOVELTY_KEY, type NoveltyState } from "./novelty.ts";
import { hlAtOiCap } from "../sources/hyperliquid.ts";
import { settle } from "../http.ts";
import { defaultConfig, parseConfig, triggeredTtlMin, type Profiles, type RadarConfig } from "./config.ts";
import { profilesFromFile, readRoster } from "../desk/roster.ts";
import { defaultAssets, hlDex, marketsOf, parseAssets, sessionCoins, type AssetsFile } from "./assets.ts";
import { parseNarrative, type Narrative } from "./narratives.ts";
import { ghConfig, ghReadConfig, listDir, PUBLIC_READ_CACHE_DEFAULT_MIN, readFile, signalPath, stateJson, writeSignal } from "./publish.ts";
import { tick } from "./run.ts";
import { setupZones, type ZoneSetup } from "./zones.ts";
import { lineLive, readLines } from "./lines.ts";
import { VenueGate } from "./sources.ts";
import { SpotPerpCache } from "./spot-perp.ts";
import { EXTRA_VENUES, NotListed } from "../sources/venues.ts";
import { HlTakerFlow } from "./hlflow.ts";
import { CEX_FEED_1H_KEY, CEX_FEED_KEY, cexFeedReadOn, cexFeedUrl, fetchFeedUrl, isCexFeed, isCexFeedHourly, mergeFeed, type CexFeed, type CexFeedHourly } from "./cexfeed.ts";
import { emptyWatchState, type Line, type MeasuredLiq, type RadarEvent, type WatchState } from "./types.ts";
import { atOrAbove, isQuiet, wakeConfig } from "./wake.ts";
import { loadEvents, type CalEvent } from "../intel/events.ts";
import { ForcedWriter } from "./forced-store.ts";
import { forcedBrief } from "./forced.ts";
import { DEFAULT_WINDOW_WAKE, windowItems } from "./windows.ts";
import { seedFired, type SignalPayload } from "./queue.ts";
import { WatchDesk, runThesisPass } from "./desk.ts";
import { readInboxIfMoved } from "../desk/inbox-store.ts";
import { timingPass } from "../desk/timing.ts";
import { tapeFromTick } from "../thesis/checks.ts";
import { goalsPass, passLine } from "../goals/recheck.ts";
import { queueBreaks } from "../thesis/recheck.ts";
import { emptyWire, feedsFromEnv, fetchFeeds, wireItems, WIRE_TTL_MS, type FeedItem } from "./wire.ts";
import { pricedInLookup } from "./priced-in.ts";
import { FACTOR_COIN } from "./measure.ts";
import { attachSweepFuel, hlL2Book, type L2Book, type SweepSnapshots } from "./sweep-fuel.ts";
import { parseSectors, type SectorsFile } from "./sectors.ts";
import { SectorStore, sectorStoreConfig } from "./sector-store.ts";
import { sectorPass } from "./sectors-run.ts";

type Env = Record<string, string | undefined>;

/** Where the watch keeps watch.json and novelty.json: RADAR_STATE_DIR, default "state" (relative to the working dir, as
 * on Fly, where the volume is mounted at /app/state). On Ample the working dir is the release folder, replaced on every
 * deploy, so the server sets RADAR_STATE_DIR=/data/watch on its volume. The heartbeat stays in state/. */
export const watchStateDir = (env: Env): string => env.RADAR_STATE_DIR?.trim() || "state";
export interface WatchOptions {
  /** One tick that prints the snapshot and events, writes and wakes nothing. */
  dry?: boolean;
  /** One tick then exit (the Actions fallback): no Hyperliquid trades stream. */
  once?: boolean;
  /** Only these symbols from radar/assets.json (--coins, RADAR_COINS). */
  only?: Set<string> | null;
  log?: (m: string) => void;
  /** The stops loop's latest measured liquidation maps in this process (src/server/main.ts), null before its first pass.
   * Without it (a watch on its own host) every snapshot keeps the estimated clusters. */
  measuredLiq?: () => MeasuredLiq[] | null;
  /** The stops loop's stop and liquidation snapshots before a time, from its SQLite file in this process
   * (src/server/main.ts). A level_sweep event reads what rested between the level and the wick from them
   * (src/watch/sweep-fuel.ts). Without it those figures are null (unknown). */
  sweepSnapshots?: SweepSnapshots | null;
  /** The l2Book read for a level_sweep's book walls (tests inject it); Hyperliquid's by default. */
  l2Book?: L2Book | null;
  /** The sector rows' store (src/watch/sector-store.ts), shared with the server's GET /api/sectors; default one opened
   * here at SECTORS_DB. */
  sectorStore?: () => SectorStore;
  /** The desk's store handed in (the server's kv, whatever its kind; null for none). Absent: the env's configured store
   * (Upstash, KV_SQLITE or JOURNAL_DATA), or none. */
  kv?: Kv | null;
}

/** SECTORS=off turns the sector pass off; on by default. */
export const sectorsOn = (env: Env): boolean => env.SECTORS?.trim().toLowerCase() !== "off";

export function createWatch(env: Env, o: WatchOptions = {}) {
const dry = !!o.dry;
const once = dry || !!o.once;
const only = o.only ?? null;
const intervalMs = Math.max(60, Number(env.RADAR_INTERVAL_SEC) || 300) * 1000;
/** Ticks land this long after each interval boundary, so a 15m bar that just closed is published. */
const OFFSET_MS = 20_000;
const STATE_DIR = watchStateDir(env);
const STATE = join(STATE_DIR, "watch.json");
const HEARTBEAT = "state/watch-heartbeat.json";
const NOVELTY_FILE = join(STATE_DIR, "novelty.json");
const REGIME_TTL_MS = 60 * 60_000;

/** Shadow: everything is measured and logged, nothing is queued, woken, committed or written to the store. */
const shadow = env.RADAR_SHADOW?.trim() === "1";
const gh = dry ? null : ghConfig(env);
/** Where settings and narratives are read: GitHub with the token, the public repo with RADAR_PUBLIC_READ=1, else
 * (null) the deployed copy. */
const ghRead = dry ? null : ghReadConfig(env);
/** Signal files in git are off by default (each was a commit to main and a Vercel build); the queue replaces them. */
const publishGit = !shadow && env.RADAR_PUBLISH_GIT?.trim() === "1";
const log = o.log ?? ((m: string) => console.log(`[${new Date().toISOString()}] ${m}`));
// The desk's own store: its stop-out cooldowns (calm-desk spec §3), the thesis ledger and the signal queue. The server's
// kv when handed in, else the env's configured store (Redis, KV_SQLITE or JOURNAL_DATA). Without one the watch runs
// without them. Every
// command is counted and the count logged once an hour with the wakes (the store and the routine are on free tiers).
const budget = { hour: Math.floor(Date.now() / 3_600_000), kv: 0, wakes: 0, out: RedisKv.bytesOut, in: RedisKv.bytesIn };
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
  const bw = storeBytes(budget.out, budget.in);
  log(`budget ${new Date(budget.hour * 3_600_000).toISOString().slice(0, 13)}h: ${budget.kv} kv command(s), ${budget.wakes} wake(s)${bw ? `, ${bw}` : ""}`);
  Object.assign(budget, { hour, kv: 0, wakes: 0, out: RedisKv.bytesOut, in: RedisKv.bytesIn });
}
const baseKv: Kv | null = o.kv !== undefined ? o.kv : storeConfigured(env) ? kvFromEnv(env) : null;
const storeKv: Kv | null = baseKv ? countKv(baseKv) : null;
/** The store, read-only in shadow: only the CEX feed is read from it then. */
const deskKv: Kv | null = shadow ? null : storeKv;
const desk = deskKv ? new WatchDesk(deskKv, { env, fetch, log }) : null;
/** Venues refusing this host stay parked between ticks (src/watch/sources.ts). */
const gate = new VenueGate(env);
const notListed = new NotListed();
/** Hyperliquid taker flow from its trades stream (src/watch/hlflow.ts): only in the long-running loop. */
const flow = once ? null : new HlTakerFlow({ log });
/** The CEX feed, read once a tick when the store is reachable and RADAR_CEX_FEED=1 opts in (relying on the host that
 * writes it, Fly, is always a choice); the last good copy stays. */
const feedOn = cexFeedReadOn(env);
let feed: CexFeed | null = null;
/** The hourly OI series as last read (CEX_FEED_1H_KEY): read again only when the document's oi1hAt moves. */
let feedHourly: CexFeedHourly | null = null;
const feedUrl = cexFeedUrl(env);
async function readFeed(venues: Record<string, string>) {
  if (!feedOn) return;
  if (!active().some((a) => a.cex)) return;
  if (feedUrl) {
    try {
      const v = await fetchFeedUrl(feedUrl, fetch);
      if (v) feed = v;
      else venues.feed = "not a feed at RADAR_CEX_FEED_URL";
    } catch (err) {
      venues.feed = `not read (${err instanceof Error ? err.message : err})`;
    }
    return;
  }
  if (!storeKv) return;
  try {
    const v = await storeKv.get(CEX_FEED_KEY);
    if (isCexFeed(v) && v.oi1hAt && feedHourly?.at !== v.oi1hAt) {
      const h = await storeKv.get(CEX_FEED_1H_KEY).catch(() => null);
      if (isCexFeedHourly(h)) feedHourly = h;
    }
    if (isCexFeed(v)) feed = mergeFeed(v, feedHourly);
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
 * memory and in novelty.json in the state dir (every tick it worked); the store's copy (NOVELTY_KEY) is read once per process, only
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
    mkdirSync(STATE_DIR, { recursive: true });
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
  setups: [] as ZoneSetup[],
  lines: [] as Line[],
  config: defaultConfig() as RadarConfig,
  profiles: { accounts: [] } as Profiles,
  assets: { assets: defaultAssets() } as AssetsFile,
  sectors: { sectors: [] } as SectorsFile,
  notes: { assets: "CORE", zones: "none yet", lines: "none yet", config: "defaults", profiles: "none yet", narratives: "none yet", sectors: "none yet" } as Record<"assets" | "zones" | "lines" | "config" | "profiles" | "narratives" | "sectors", string>,
};
const cache: SlowCache = {};
/** OKX spot and swap 1h candles for the spot-vs-perp flow, one fetch per coin per hour, in memory. */
const spotPerpCache = new SpotPerpCache();
let regime: { at: number; value: MarketRegime | null; note: string } | null = null;

if (!gh && !dry)
  log(ghRead
    ? `RADAR_GITHUB_TOKEN not set: settings and narratives read live from ${ghRead.repo}@${ghRead.branch} without a token (new commits picked up within ${formatTimeframe(ghRead.cacheMin ?? PUBLIC_READ_CACHE_DEFAULT_MIN)}; the deployed copy until the first read works); no signal files committed`
    : `RADAR_GITHUB_TOKEN not set and RADAR_PUBLIC_READ not 1: settings and narratives read from the deployed copy (${env.RADAR_CONTROL_DIR ?? "radar"}); no signal files committed`);
if (shadow) log("shadow: measuring and logging only; the store is read for the CEX feed and never written");
else if (!desk && !dry) log("no desk store (KV_REST_API_URL, KV_SQLITE or JOURNAL_DATA): no signal queue, so nothing wakes the routine");

const active = () => control.assets.assets.filter((a) => !only || only.has(a.symbol));
if (!feedOn && !dry) log("CEX feed off (RADAR_CEX_FEED not set): Binance and Bybit read only where this host reaches them");

/** Settings files read from GitHub at least once in this process. A tokenless read that fails before then falls back to
 * the deployed copy; after it, the last good copy is kept. */
const readFromGit = new Set<string>();
async function readControlFile(name: "assets" | "config" | "desk-accounts" | "sectors"): Promise<string | null> {
  if (ghRead) {
    try {
      const text = await readFile(ghRead, ghRead.branch, `radar/${name}.json`);
      readFromGit.add(name);
      return text;
    } catch (err) {
      if (ghRead.token || readFromGit.has(name)) throw err;
    }
  }
  try {
    return readFileSync(`${env.RADAR_CONTROL_DIR ?? "radar"}/${name}.json`, "utf8");
  } catch {
    return null;
  }
}

async function refreshControl() {
  const where = ghRead ? ghRead.branch : (env.RADAR_CONTROL_DIR ?? "radar");
  const step = async (file: "assets" | "config" | "desk-accounts" | "sectors", apply: (text: string) => string) => {
    const name = file === "desk-accounts" ? "profiles" : file;
    try {
      const text = await readControlFile(file);
      control.notes[name] = text == null ? (name === "config" ? "defaults (no radar/config.json)" : name === "assets" ? "CORE crypto (no radar/assets.json)" : `none (no radar/${file}.json on ${where})`) : apply(text);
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
    step("config", (t) => {
      const { config, dropped: d } = parseConfig(t);
      control.config = config;
      return `from radar/config.json (updated ${config.updatedAt ?? "?"})${dropped(d)}`;
    }),
    // The one account list (radar/desk-accounts.json), active accounts only. The desk's copy in the store, which adds
    // the Propr accounts its API lists, replaces this on each tick while it is fresh (liveProfiles).
    step("desk-accounts", (t) => {
      const profiles = profilesFromFile(t, new Date().toISOString());
      control.profiles = profiles;
      return `${profiles.accounts.length} active account(s) from radar/desk-accounts.json`;
    }),
    step("sectors", (t) => {
      const { file, dropped: d } = parseSectors(t);
      if (!file.sectors.length) throw new Error(`no usable sectors${dropped(d)}`);
      control.sectors = file;
      return `${file.sectors.length} sectors, ${new Set(file.sectors.flatMap((x) => x.coins)).size} coins (updated ${file.updatedAt ?? "?"})${dropped(d)}`;
    }),
  ]);
}

/** What the queue carries as `profiles`: the desk's live roster while fresh, else the account file's active accounts. */
async function liveProfiles(now: number): Promise<Profiles> {
  return (deskKv ? await readRoster(deskKv, now) : null) ?? control.profiles;
}

/** narratives/*.json, re-read only when a file's sha changes. A file that can't be parsed is named in the note. */
const narrativeCache = new Map<string, { sha: string; n: Narrative | null; problem?: string }>();
let narratives: Narrative[] = [];
let narrativesFromGit = false;
async function gitNarratives(r: NonNullable<typeof ghRead>) {
  const files = (await listDir(r, r.branch, "narratives")).filter((x) => x.name.endsWith(".json"));
  const fresh = new Map<string, { sha: string; n: Narrative | null; problem?: string }>();
  for (const x of files) {
    const had = narrativeCache.get(x.path);
    if (had?.sha === x.sha) {
      fresh.set(x.path, had);
      continue;
    }
    const text = await readFile(r, r.branch, x.path);
    const p = text == null ? { narrative: null, problem: "gone" } : parseNarrative(text, x.name.replace(/\.json$/, ""));
    fresh.set(x.path, { sha: x.sha, n: p.narrative, problem: p.problem });
  }
  narrativeCache.clear();
  for (const [k, v] of fresh) narrativeCache.set(k, v);
}
async function refreshNarratives(venues: Record<string, string>) {
  try {
    const problems: string[] = [];
    // A tokenless read that fails before the first one worked reads the deployed copy; after it, the last good set stays.
    let fromGit = false;
    if (ghRead) {
      try {
        await gitNarratives(ghRead);
        fromGit = narrativesFromGit = true;
      } catch (err) {
        if (ghRead.token || narrativesFromGit) throw err;
      }
    }
    if (!fromGit) {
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

/** The sector rows' store, opened on the first sweep that has a taxonomy; a path that cannot be opened turns the pass
 * off for this process (named in the tick line) instead of failing the tick. */
const sectorCfg = sectorStoreConfig(env, STATE_DIR);
let sectorStore: SectorStore | null = null;
let sectorProblem: string | null = sectorsOn(env) ? null : "off (SECTORS=off)";
function openSectors(): SectorStore | null {
  if (sectorStore || sectorProblem) return sectorStore;
  try {
    sectorStore = o.sectorStore ? o.sectorStore() : new SectorStore(sectorCfg.dbPath);
  } catch (err) {
    sectorProblem = `off (${sectorCfg.dbPath}: ${err instanceof Error ? err.message : err})`;
  }
  return sectorStore;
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

/** The live setups, whose entries are the zones this tick measures against, and the price lines he drew. A failed read
 * keeps the last ones, which still end at their own expiry. */
async function refreshSetups(now: number) {
  if (!storeKv) return void (control.notes.zones = control.notes.lines = "none (no desk store)");
  try {
    control.setups = (await readInboxIfMoved(storeKv)).items;
    control.notes.zones = `${setupZones(control.setups, control.assets.assets, now).length} from live setups`;
  } catch (err) {
    control.notes.zones = `kept the last setups read (${err instanceof Error ? err.message : err})`;
  }
  try {
    control.lines = await readLines(storeKv, now);
    control.notes.lines = `${control.lines.length} standing`;
  } catch (err) {
    control.notes.lines = `kept the last lines read (${err instanceof Error ? err.message : err})`;
  }
}

async function runTick() {
  const now = Date.now();
  await refreshControl();
  await refreshSetups(now);
  const nvenues: Record<string, string> = {};
  await refreshNarratives(nvenues);
  const assets = active();
  flow?.follow(assets.map((a) => a.hl));
  await readFeed(nvenues);
  const { raws, venues, markets, dexes } = await collect(assets, env, cache, fetch, now, { gate, prev: { hlOi: state.hlOi, hlOi1h: state.hlOi1h }, flow, feed, notListed, spotPerp: spotPerpCache });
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
  const t = tick(raws, setupZones(control.setups, control.assets.assets, now), state, now, { config: control.config, lines: control.lines.filter((l) => lineLive(l, now)), narratives, factors: marketsOf(assets), session: sessionCoins(assets), events: calendar?.events ?? [], measuredLiq: o.measuredLiq?.() ?? null });
  state = t.state;
  const wcfg = wakeConfig(env, control.config.wake);
  // A level sweep that fired gets what it cleared (src/watch/sweep-fuel.ts): the stop and liquidation maps before the bar,
  // OI over the bar and one l2Book read for walls near the level. Facts only, never a gate.
  const hlOf = (coin: string) => control.assets.assets.find((a) => a.symbol === coin)?.hl ?? coin;
  const oiOf = (coin: string) => [...(state.hlOi1h?.[coin] ?? []), ...(state.hlOi[coin] ?? [])];
  // The stop-out locks, read only when something is to be queued.
  let events = await attachSweepFuel(t.events, { snapshots: o.sweepSnapshots ?? null, l2Book: o.l2Book === undefined ? hlL2Book : o.l2Book, oi: oiOf, hlName: hlOf, now });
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
  let sectorRun: ReturnType<typeof sectorPass> | null = null;
  let sectorNote = "";
  if (dry || breadthDue(breadth, now)) {
    const caps = await Promise.all(dexes.map((d) => settle(hlAtOiCap(fetch, d))));
    const atCap = caps.every((c) => c.ok) ? new Set(caps.flatMap((c) => (c.ok ? c.value : []))) : null;
    if (!atCap) venues["hyperliquid:oicap"] = `failed: ${caps.flatMap((c) => (c.ok ? [] : [c.error])).join("; ")}`;
    const b = breadthSweep({ markets, dexes, atCap, exclude: new Set(assets.map((a) => a.hl)), state: breadth, fired: state.fired, now });
    breadth = b.state;
    wide = b.events;
    wideNote = `${b.rows.length} markets, ${wide.length} flagged`;
    // Sectors (src/watch/sectors.ts): one row per basket coin from the same contexts, the stages read, a confirmed stage
    // change queued as one low sector_stage item. Dry runs none of it; shadow stores rows but commits and queues nothing.
    if (control.sectors.sectors.length) {
      const store = dry ? null : openSectors();
      if (store) {
        try {
          sectorRun = sectorPass(store, control.sectors, markets, now, sectorCfg);
          sectorNote = sectorRun.note;
        } catch (err) {
          sectorNote = `failed: ${err instanceof Error ? err.message : err}`;
        }
      } else sectorNote = dry ? "not run (dry)" : (sectorProblem ?? "no store");
    }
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
    const w = wireItems(f.items, wire, now, { lookup: pricedInLookup(raws, state.hlOi, state.hlOi1h, now), coins: raws.map((r) => r.coin), market: FACTOR_COIN });
    wire = w.state;
    wireQueued = w.items;
    venues.wire = f.failed.length === wireFeeds.length ? `failed: ${f.failed.join(", ")}` : "ok";
  }
  const win = windowItems(now, calendar?.events ?? [], { cfg: { ...DEFAULT_WINDOW_WAKE, ...control.config.wake.windows }, quiet: isQuiet(now, wcfg), sent: windowSent, signals: events });
  // "ok (21:35Z)" is the feed's fresh note: up, like "ok".
  const failed = Object.entries(venues).filter(([, v]) => v !== "ok" && !v.startsWith("ok (")).map(([k]) => k);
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
  const sectorItems = sectorRun && !shadow ? sectorRun.items : [];
  const queued = desk ? payloads.length + win.items.length + wireQueued.length + sectorItems.length : 0;
  let tapeMemo: ReturnType<typeof tapeFromTick> | null = null;
  // The stage state is written once its items are queued (with no desk store there is nothing to queue them to, so it
  // is written at once); in shadow it is never written, so the host that queues decides.
  const sectorCommit = () => {
    if (!sectorRun || shadow) return;
    try {
      sectorRun.commit();
    } catch (err) {
      sectorNote += `; stages not saved (${err instanceof Error ? err.message : err})`;
    }
    sectorRun = null;
  };
  if (!desk) sectorCommit();
  const tape = () => (tapeMemo ??= tapeFromTick(now, t.coins, raws, state.hlOi));
  if (desk) {
    try {
      const d = await desk.tick({
        now,
        generatedAt: t.generatedAt,
        payloads,
        cfg: wcfg,
        regime: regime?.value ?? null,
        profiles: await liveProfiles(now),
        fired: state.fired,
        breadth: breadth ?? undefined,
        items: [...win.items, ...wireQueued, ...sectorItems],
        theses: () => runThesisPass({ kv: deskKv!, now, tape: tape(), fired, dir: gh?.dir, push: queueBreaks(deskKv!), log }),
        goals: () => goalsPass({ kv: deskKv!, now, sources: { tape: tape() } }).then(passLine),
        timing: () => timingPass(deskKv!, tape(), now, undefined, triggeredTtlMin(control.config)),
      });
      woke = d.woke;
      sectorCommit();
      if (windowSent.size > 500) windowSent.clear(); // the queue dedupes by id anyway
      for (const k of win.keys) windowSent.add(k);
      theses = d.theses;
      goals = d.goals;
      timingNote = d.timing;
      budget.wakes += d.wakes;
    } catch (err) {
      woke = `desk failed: ${err instanceof Error ? err.message : err}`;
    }
    // The instructions that wait for something the tape shows: the real accounts' and the paper one's (src/say/waiting.ts).
    for (const [store, paper] of [[deskKv!, false], [paperKv(deskKv!, PAPER_ID), true]] as const)
      await lookAtStanding(store, tape(), { paper }).then(
        (r) => r.met && log(`standing: ${r.met} of ${r.looked} ${paper ? "on paper " : ""}met`),
        (err) => log(`standing: not looked at (${err instanceof Error ? err.message : err})`),
      );
    // The next step of each long plan, and whether the plan is over (docs/plans.md).
    await lookAtPlans(deskKv!, tape()).then(
      (r) => (r.met || r.ended) && log(`plans: ${r.met} step(s) ready, ${r.ended} over, of ${r.looked}`),
      (err) => log(`plans: not looked at (${err instanceof Error ? err.message : err})`),
    );
    forcedNote = await forcedWriter.write(deskKv!, t.coins, now).catch((err: unknown) => `failed: ${err instanceof Error ? err.message : err}`);
  }
  mkdirSync(STATE_DIR, { recursive: true });
  // Temp file then rename: a crash mid-write must never leave a torn watch.json on the volume.
  writeFileSync(`${STATE}.tmp`, stateJson(state));
  renameSync(`${STATE}.tmp`, STATE);
  lastTickAt = now;
  logBudget(now);
  log(`tick${shadow ? " (shadow)" : ""}: ${raws.length}/${assets.length} assets, ${t.events.length} event(s)${t.events.length ? ` [${t.events.map((e) => `${e.severity} ${e.kind} ${e.coin}`).join(", ")}]` : ""}${wideNote ? `, breadth ${wideNote}` : ""}${novelNote ? `, novelty ${novelNote}` : ""}${sectorNote ? `, sectors ${sectorNote}` : ""}, ${queued} queued${publishGit ? `, ${files.length} file(s)` : ""}, wake: ${woke}, forced: ${forcedNote}, theses: ${theses}, goals: ${goals}, timing: ${timingNote}${failed.length ? `, venues down: ${failed.join(", ")}` : ""}; sources: ${sourceLine(raws)}`);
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

/** A tick that throws is logged and does not stop the caller's loop. */
async function safeTick(): Promise<boolean> {
  try {
    await runTick();
    return true;
  } catch (err) {
    log(`tick failed: ${err instanceof Error ? err.message : err}`);
    return false;
  }
}

/** The next tick time after `now`: each interval boundary plus OFFSET_MS. */
const nextTickAt = (now: number) => Math.floor(now / intervalMs) * intervalMs + intervalMs + OFFSET_MS;
const describe = () => `${active().map((a) => a.symbol).join(", ")} every ${intervalMs / 1000}s; signals ${desk ? `queued in the desk store (${deskKv!.kind})` : "off"}${gh && publishGit ? ` and committed to ${gh.repo}@${gh.branch}/${gh.dir}` : ""}`;
const stop = () => flow?.stop();
/** kv: the store, read-only in shadow (the server's lease is read from it); null without one. */
return { runTick, safeTick, refreshControl, nextTickAt, describe, stop, shadow, intervalMs, HEARTBEAT, kv: storeKv, lastTickAt: () => lastTickAt };
}
export type Watch = ReturnType<typeof createWatch>;
