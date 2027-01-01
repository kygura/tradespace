#!/usr/bin/env bun
// The monolith (docs/server.md): one Bun process that is the whole backend. The same service used to be spread over
// the Fly watch, Vercel's cron and function, and the desk's own process; here it is one HTTP app and a few loops, each
// supervised on its own (src/server/supervisor.ts) and switched on by SERVER_LOOPS, so it can take them over from their
// old hosts one at a time.
//
//   bun run server
//
// HTTP (PORT, default 8080):
//   GET /healthz           every loop's state; 503 when one is stale or crash-looping. Public: states only.
//   GET /api/desk/health   the same with notes, errors and leases, behind APP_PASSWORD
//   /api/*                 the journal app, the agent API and MCP (src/journal/app.ts), as on Vercel
//   /api/desk/*            the desk's owner commands (src/server/desk-http.ts), behind APP_PASSWORD
//   anything else          the built frontend (vercel-static/, `bun run build:web`) when it is there
//
// Loops (SERVER_LOOPS, comma-separated, default all; "none" for HTTP only):
//   watch        the radar watch tick every RADAR_INTERVAL_SEC (src/watch/service.ts)
//                and the sector rows it keeps (src/watch/sector-store.ts, SECTORS_DB), read by GET /api/sectors.
//   scan         the scheduled scan at SCAN_TIMES UTC (src/schedule.ts), the same run as GET /api/cron/scan
//   session-end  the agent API's session-end sweep at SESSION_END_TIMES (default hourly at :07, as on Vercel)
//   goals        the goals' daily job at GOALS_TIMES (default 12:10, as on Vercel)
//   desk         the desk loop (src/desk/main.ts) on radar/desk-accounts.json
//   chain        the on-chain collector every CHAIN_EVERY (default 4h) into desk:chain (src/chain/index.ts). It runs
//                whenever the desk loop does, unless CHAIN=off; .github/workflows/chain.yml is its fallback.
//   guard        the Propr guardian (src/guard/propr-guard.ts): his limits made binding on Propr, every PROPR_GUARD_EVERY
//                (default 1m). Dry by default (records what it would close); PROPR_GUARD=live closes, =off stops it.
//                It runs whenever the desk loop does and PROPR_API_KEY is set, like chain.
//   hyperliquid  keeps a stop under every filled part of an entry on Hyperliquid and places its targets (src/hyperliquid).
//                It runs whenever HYPERLIQUID_AGENT_KEY is set.
//   push         rings the owner's phones for the urgent queue items, looking every 5s (src/push/loop.ts). It runs once a
//                phone has turned alerts on, from that moment on.
//   algos        works the running algos (src/algo, docs/algos.md): every 5s while one runs, on paper and on accounts in
//                auto mode. It starts nothing on its own; an agent does, with propr_place_algo.
//   stops        the stop map (docs/stops.md): hypertrade's crawler on BTC and ETH, snapshots in SQLite at STOPS_DB.
//                Opt-in: "all" leaves it out, list it by name.
//
// With the shared store (KV_REST_API_URL, KV_REST_API_TOKEN) each loop runs only while this process holds its lease
// (src/server/lease.ts), and the old hosts stand down while it does: the Fly watch, src/scheduler.ts and Vercel's cron
// routes. Files the loops write are mirrored to the store and restored on a fresh host (src/server/mirror.ts).
//
// Other env: HOST (default 0.0.0.0 with APP_PASSWORD, 127.0.0.1 without), PUBLIC_URL (self-ping every
// SERVER_PING_SECONDS, 25, so a host that pauses idle servers keeps this one awake), SERVER_NAME (shown in leases),
// SERVER_STATIC_DIR, SERVER_WEB_URL (where pages go when no frontend is built here; default the Vercel site, "off" for a
// 404), SCAN_ON_START=1, DESK_STATE_DIR (default state/desk), RADAR_STATE_DIR (the watch's, default state),
// SERVER_SECRETS_FILE (owner secrets read at boot, default <DESK_STATE_DIR>/../secrets/secrets.enc),
// SETUP_GRADES_DB (final setup grades, default <DESK_STATE_DIR>/grades.db),
// SERVER_LEASES=off, SERVER_LEASE_TTL (default 15m, 3m on a SQLite store; 3m to 30m; renewed every third).
import { hlCandles } from "../sources/hyperliquid.ts";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, normalize } from "node:path";
import { hostname } from "node:os";
import { createApp } from "../journal/app.ts";
import { LoginLimit } from "../journal/login-limit.ts";
import { Journal, kvFromEnv, type Kv } from "../journal/store.ts";
import { tfEnv } from "../timeframe.ts";
import { MAX_IMAGE_BYTES } from "../journal/vision.ts";
import { LOCK_STALE_MS } from "../scan-job.ts";
import { DEFAULT_SCAN_TIMES, nextRun, parseTimes } from "../schedule.ts";
import { deskLoop, deskMode, setupDesk, type Desk } from "../desk/main.ts";
import { createWatch, sectorsOn, watchStateDir } from "../watch/service.ts";
import { SectorStore, sectorStoreConfig } from "../watch/sector-store.ts";
import { sectorsRead } from "../watch/sectors-run.ts";
import { parseSectors, type SectorsFile } from "../watch/sectors.ts";
import { deskHttp, DESK_PREFIX } from "./desk-http.ts";
import { applySecrets, SECRET_NAMES } from "./secrets.ts";
import { PAGE_HEADERS } from "./page-headers.ts";
import { setupPage } from "./setup-page.ts";
import { configureHistory } from "../history/turso.ts";
import { makeUpkeep } from "./upkeep.ts";
import { hyperliquidVenue } from "../hyperliquid/venue.ts";
import { LockBusy } from "../exec/lock.ts";
import { chainEveryMin, chainOn, chainTick } from "../chain/index.ts";
import { guardClient, guardConfig, guardMemo, guardOn, guardTick } from "../guard/propr-guard.ts";
import { algoPass } from "../algo/pass.ts";
import { AgentJournal } from "../core/journal.ts";
import { LOOPS, OPT_IN_LOOPS, type LoopName } from "./lease.ts";
import { createStops, historyOf, liqHistoryOf, stopsConfig, type LiqLatestCoin } from "../stops/loop.ts";
import { StopStore } from "../stops/store.ts";
import type { GradeCache } from "../desk/grade.ts";
import { GradeStore, gradesDbPath } from "../desk/grade-store.ts";
import { fileMirror, hydrateLedger, type FileMirror, type MirroredFile } from "./mirror.ts";
import { LEASE_TTL_DEFAULT_MS, LEASE_TTL_LOCAL_MS, slotLoop, staleLine, Supervisor, type LoopAlert, type LoopCtx, type LoopSpec, type SlotMark } from "./supervisor.ts";
import { appPassword } from "../app-password.ts";
import { scrub } from "../exec/propr.ts";
import { appendItems, deskItem } from "../watch/queue.ts";
import { pushLoop } from "../push/loop.ts";
import { readPhones } from "../push/phones.ts";
import { postRoutine, routineTarget, routineWent } from "../watch/wake.ts";
import { liveTradingEnabled } from "../orders/state.ts";

type Env = Record<string, string | undefined>;

export const DEFAULT_SESSION_END_TIMES = Array.from({ length: 24 }, (_, h) => `${String(h).padStart(2, "0")}:07`).join(",");
export const DEFAULT_GOALS_TIMES = "12:10";
/** Final setup grades older than this go when the store opens (calibration reads 90 days). */
const GRADES_KEEP_DAYS = 180;

/** How often running algos are looked at. Propr has no order stream, so this is also how fast a resting order follows the price. */
const ALGO_TICK_MS = 5_000;

/** SERVER_LOOPS → the loops to run. "all" (or unset) is every loop, "none" is HTTP only. Throws on an unknown name. */
export function parseLoops(spec: string | undefined): Set<LoopName> {
  const s = (spec ?? "all").trim().toLowerCase();
  if (!s || s === "all") return new Set(LOOPS.filter((l) => !OPT_IN_LOOPS.includes(l)));
  if (s === "none" || s === "off") return new Set();
  const out = new Set<LoopName>();
  for (const raw of s.split(",").map((x) => x.trim()).filter(Boolean)) {
    if (!(LOOPS as readonly string[]).includes(raw)) throw new Error(`SERVER_LOOPS: unknown loop "${raw}" (${LOOPS.join(", ")}, all, none)`);
    out.add(raw as LoopName);
  }
  return out;
}

const healthJson = (ok: boolean, body: Record<string, unknown>) => Response.json(body, { status: ok ? 200 : 503, headers: { "cache-control": "no-store" } });

/** The public /healthz answer: which loops run, by a fixed list of fields. Notes and errors are free text, so they are only
 * in the owner's view. */
export function healthResponse(sup: Supervisor, desk?: "on" | "off" | "not set up"): Response {
  const h = sup.health();
  const loops = Object.fromEntries(Object.entries(h.loops).map(([n, l]) => [n, { state: l.state, stale: l.stale, failing: l.failing }]));
  return healthJson(h.ok, { ok: h.ok, uptimeSec: h.uptimeSec, failing: h.failing, loops, ...(desk ? { desk } : {}) });
}

/** The owner's view (GET /api/desk/health): the supervisor's own, in full. */
export function healthDetail(sup: Supervisor, extra: Record<string, unknown> = {}): Response {
  const h = sup.health();
  return healthJson(h.ok, { ...h, ...extra });
}

const log = (m: string) => console.log(`[${new Date().toISOString()}] ${m}`);
const why = (e: unknown) => (e instanceof Error ? e.message : String(e));

export interface ServerParts {
  fetch: (req: Request) => Promise<Response>;
  supervisor: Supervisor;
  loops: Set<LoopName>;
  kv: Kv;
  desk: Desk | null;
  mirror: FileMirror | null;
  start(): Promise<void>;
  stop(): Promise<void>;
}

/** The last slot a scheduled loop ran, in the store: a restart across a slot runs it late instead of never. */
const slotKey = (loop: string) => `server:slot:${loop}`;

/** Tells the owner a loop is down, or back: a high item on the signal queue. The watch is what wakes the routine for the
 * queue, so when it is the one down (or runs elsewhere), or the queue cannot be written, the routine is woken directly. */
export function loopAlerts(o: { kv: Kv; env: Env; watchHere: boolean; fetch?: typeof fetch }): (a: LoopAlert) => Promise<void> {
  return async (a) => {
    const at = new Date(a.at).toISOString();
    const text = scrub(a.text);
    const queued = await appendItems(o.kv, [deskItem({ id: `server-${a.loop}-${a.down ? "down" : "up"}-${a.at}`, kind: "server_loop", severity: a.down ? "high" : "medium", coin: "", at, text, detail: { loop: a.loop, down: a.down } })], at).then(() => true, () => false);
    if (queued && ((o.watchHere && a.loop !== "watch") || !a.down)) return;
    const r = routineTarget(o.env).token ? await postRoutine(`${text}. Tell the owner in one line; the detail is on the server's health page.`, o.env, o.fetch) : null;
    if (!queued && !(r && routineWent(r))) throw new Error(`queue not written${r ? `, routine: ${r}` : ""}`);
  };
}

/** A failed scan or goals job is run again after this long. */
const SLOT_RETRY_MS = 10 * 60_000;

/** One of the app's cron routes, called in-process. 409 is a scan lock someone holds: a run that died leaves it until it
 * expires, so wait for that and ask once more. A live run renews its lock, so two never run at once; a lock that outlasts
 * the wait is a failure, and one another run took meanwhile is not. */
export async function cronJob(call: (path: string) => Promise<Response>, path: string, ctx: Pick<LoopCtx, "sleep" | "log">): Promise<string> {
  const ask = async () => {
    const res = await call(path);
    return { res, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
  };
  let { res, body } = await ask();
  if (res.status === 409) {
    const since = body.startedAt;
    ctx.log(`${path}: busy since ${since ?? "?"}, asking again once that lock has expired`);
    if (!(await ctx.sleep((Date.parse(String(since)) || Date.now()) + LOCK_STALE_MS + 1_000 - Date.now()))) throw new Error(`${path}: stopped while waiting for the lock`);
    ({ res, body } = await ask());
    if (res.status === 409 && body.startedAt === since) throw new Error(`${path}: the lock taken at ${since ?? "?"} is still held`);
  }
  if (res.status === 409) return `busy since ${body.startedAt ?? "?"}`;
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status} ${String(body.error ?? "").slice(0, 200)}`);
  if (path === "/api/cron/scan") return `done, ${body.ideas ?? 0} idea(s)`;
  return String(body.status ?? "done");
}

/** Everything wired from the environment; nothing runs until start(). */
/** How often the file mirror pushes what changed to the store (SERVER_MIRROR_EVERY). */
/** Where the site lives (Vercel), for pages this host has no frontend for. SERVER_WEB_URL overrides; "off" keeps the 404. */
export const WEB_URL_DEFAULT = "https://tradespace-projects-8bb1.vercel.app";
export function webUrl(env: Env): string | null {
  const v = env.SERVER_WEB_URL?.trim();
  if (v === "off" || v === "none") return null;
  try {
    const u = new URL(v || WEB_URL_DEFAULT);
    return u.protocol === "https:" || u.protocol === "http:" ? u.origin : null;
  } catch {
    return null;
  }
}

/** 1h: watch.json (about 290 KB) changes every tick, so each pass pushes it; at 15m that was about 1.2 MB an hour of the
 * store's bandwidth. A stop flushes, so only a crash loses up to an hour of watch state (its dedupe marks are on the
 * signal queue too). */
export const MIRROR_EVERY_DEFAULT_MIN = 60;

export function buildServer(env0: Env, o: { log?: (m: string) => void; mirror?: boolean; onSecret?: () => void } = {}): ServerParts {
  const say = o.log ?? log;
  // The loops call the app's own cron routes with CRON_SECRET; without one, a random secret only this process knows.
  const env: Env = { ...env0, CRON_SECRET: env0.CRON_SECRET?.trim() || `internal-${crypto.randomUUID()}` };
  // Owner secrets stored encrypted on the disk (src/server/secrets.ts) fill what the host's env leaves unset.
  const hostSet = new Set<string>(SECRET_NAMES.filter((n) => env[n]?.trim()));
  applySecrets(env, say);
  // The off-server history in Turso (src/history/turso.ts), off without TURSO_DATABASE_URL and TURSO_AUTH_TOKEN.
  const hist = configureHistory(env, { log: say });
  const logins = new LoginLimit();
  const setup = setupPage({ env, logins, onStored: () => (say("secrets: history database stored from the owner page"), o.onSecret?.()) });
  const loops = parseLoops(env.SERVER_LOOPS);
  const kv = kvFromEnv(env);
  const journal = new Journal(kv);
  const host = env.SERVER_NAME?.trim() || env.HOSTNAME?.trim() || hostname();
  const leases = env.SERVER_LEASES?.trim().toLowerCase() !== "off";

  let desk: Desk | null = null;
  let deskProblem: string | null = null;
  const deskDir = env.DESK_STATE_DIR?.trim() || "state/desk";
  // Files are copied only to a remote store (Redis): any other kind (file, SQLite) sits on the same persistent disk.
  const mirrorOn = o.mirror ?? kv.kind === "redis";
  // What the desk keeps only in files: its journal, thesis, spend, and the breakeven plans and chases on open trades.
  const deskFiles: MirroredFile[] = [
    { path: join(deskDir, "spend.json"), key: "desk/spend.json" },
    { path: join(deskDir, "THESIS.md"), key: "desk/THESIS.md" },
    { path: join(deskDir, "journal.md"), key: "desk/journal.md", maxBytes: 256 * 1024 },
    { path: join(deskDir, "breakevens.json"), key: "desk/breakevens.json" },
    { path: join(deskDir, "chases.json"), key: "desk/chases.json" },
  ];
  const mirror = mirrorOn
    ? fileMirror(kv, [
        { path: join(watchStateDir(env), "watch.json"), key: "state/watch.json" },
        { path: join(watchStateDir(env), "novelty.json"), key: "state/novelty.json" },
        ...deskFiles,
      ], say)
    : null;
  // On a store beside the files the copy is for the daily off-server snapshot, and for a restore onto a new disk.
  const backup = mirror ?? (kv.kind === "memory" ? null : fileMirror(kv, deskFiles, say));

  const specs: LoopSpec[] = [];
  let app: (req: Request) => Promise<Response>;

  const cron = (path: string) => app(new Request(`http://internal${path}`, { headers: { authorization: `Bearer ${env.CRON_SECRET}` } }));
  const slots = (name: LoopName, spec: string, path: string, staleMin: number, onStart = false): LoopSpec => ({
    name,
    staleMs: staleMin * 60_000,
    alertAfter: name === "session-end" ? 2 : 1,
    run: slotLoop({
      times: parseTimes(spec),
      nextRun,
      onStart,
      // The scan places no order and repeats no alert it saved; the goals pass writes only what changed. The session-end
      // sweep cancels orders, and its next hourly slot already takes up a failed one: no extra run of it.
      ...(name === "session-end" ? {} : { retryMs: SLOT_RETRY_MS }),
      job: (ctx) => cronJob(cron, path, ctx),
      store: { get: async () => ((await kv.get(slotKey(name))) as SlotMark | null) ?? null, set: (m) => kv.set(slotKey(name), m) },
    }),
  });

  // The stop map's SQLite file opens on first use (the loop's start or a read), so a server without the loop never
  // creates it and a bad path fails the loop on /healthz instead of the whole process.
  const stopsCfg = loops.has("stops") ? stopsConfig(env) : null;
  let stopStore: StopStore | null = null;
  const openStops = (): StopStore => (stopStore ??= new StopStore(stopsCfg!.dbPath));
  // The stops loop's measured liquidation maps, handed to the watch in memory (no store read): see src/watch/forced.ts
  // pickClusters. Null until the stops loop's first pass, or when it isn't run here.
  let liqLatest: LiqLatestCoin[] | null = null;
  // The sector rows' SQLite file (src/watch/sector-store.ts): one connection for the watch's writes and GET
  // /api/sectors' reads, opened on first use, only where the watch runs.
  const sectorCfg = loops.has("watch") && sectorsOn(env) ? sectorStoreConfig(env, watchStateDir(env)) : null;
  let sectorStore: SectorStore | null = null;
  let historyTimer: ReturnType<typeof setInterval> | null = null;
  const openSectors = (): SectorStore => (sectorStore ??= new SectorStore(sectorCfg!.dbPath));
  const sectorsFallback = (): SectorsFile | null => {
    try {
      return parseSectors(readFileSync(`${env.RADAR_CONTROL_DIR ?? "radar"}/sectors.json`, "utf8")).file;
    } catch {
      return null;
    }
  };
  if (loops.has("watch")) {
    const intervalMs = Math.max(60, Number(env.RADAR_INTERVAL_SEC) || 300) * 1000;
    specs.push({
      name: "watch",
      staleMs: 3 * intervalMs + 5 * 60_000,
      async run(ctx: LoopCtx) {
        // A level sweep reads the stop and liquidation maps from before its bar straight from the stops loop's SQLite
        // file (src/watch/sweep-fuel.ts); only coins the loop crawls, only when the loop runs here.
        const sweepSnapshots = stopsCfg
          ? (coin: string, t: number) => (stopsCfg.coins.includes(coin) ? { liq: openStops().liqSnapshots(coin, 4, t + 1), stops: openStops().snapshots(coin, 4, t + 1) } : null)
          : null;
        const w = createWatch(env, { log: (m) => ctx.log(m), kv, measuredLiq: () => liqLatest, sweepSnapshots, ...(sectorCfg ? { sectorStore: openSectors } : {}) });
        await w.refreshControl();
        ctx.log(w.describe());
        for (;;) {
          try {
            await w.runTick();
            ctx.ok("tick");
          } catch (e) {
            ctx.fail(e);
          }
          if (!(await ctx.sleep(w.nextTickAt(Date.now()) - Date.now()))) return;
        }
      },
    });
  }
  if (loops.has("scan")) specs.push(slots("scan", env.SCAN_TIMES?.trim() || DEFAULT_SCAN_TIMES, "/api/cron/scan", 15, env.SCAN_ON_START === "1"));
  if (loops.has("session-end")) specs.push(slots("session-end", env.SESSION_END_TIMES?.trim() || DEFAULT_SESSION_END_TIMES, "/api/cron/session-end", 10));
  if (loops.has("goals")) specs.push(slots("goals", env.GOALS_TIMES?.trim() || DEFAULT_GOALS_TIMES, "/api/cron/goals", 10));
  if (loops.has("desk")) {
    specs.push({
      name: "desk",
      staleMs: 15 * 60_000,
      async run(ctx) {
        if (!desk) throw new Error(`desk not set up: ${deskProblem ?? "unknown"}`);
        await deskLoop(desk, { sleep: ctx.sleep, beat: ctx.beat, ok: ctx.ok, fail: ctx.fail });
      },
    });
  }
  if (chainOn(env, loops)) {
    // The on-chain collector: a document younger than CHAIN_EVERY (by this server or the Action's fallback) is left as it
    // is and the loop sleeps until it is due. A failed pass tries again in 15m.
    const everyMin = chainEveryMin(env);
    specs.push({
      name: "chain",
      staleMs: (everyMin + 30) * 60_000,
      async run(ctx) {
        for (;;) {
          let wait = everyMin * 60_000;
          try {
            const r = await chainTick(kv, { now: Date.now(), by: `server:${host}`, afterMin: everyMin - 5, bgToken: env.BGEOMETRICS_TOKEN?.trim() || undefined });
            ctx.ok(r.note);
            if (!r.wrote && r.doc) wait = Math.max(60_000, Date.parse(r.doc.at) + everyMin * 60_000 - Date.now());
          } catch (e) {
            ctx.fail(e);
            wait = 15 * 60_000;
          }
          if (!(await ctx.sleep(wait))) return;
        }
      },
    });
  }
  if (guardOn(env, loops as Set<string>)) {
    const cfg = guardConfig(env);
    const client = guardClient(env)!;
    specs.push({
      name: "guard",
      staleMs: (cfg.everyMin + 10) * 60_000,
      async run(ctx) {
        ctx.log(`propr guard: ${cfg.mode}, every ${cfg.everyMin}m`);
        // Its state and the journal's gate doc stay in memory for this run (re-read from the store on the next run).
        const memo = guardMemo();
        for (;;) {
          try {
            ctx.ok(await guardTick({ kv, client, cfg, now: Date.now(), log: (m) => ctx.log(m), apiUrl: env.PROPR_API_URL, memo, candles: (coin, tf, hours) => hlCandles(coin, tf, hours) }));
          } catch (e) {
            ctx.fail(e);
          }
          if (!(await ctx.sleep(cfg.everyMin * 60_000))) return;
        }
      },
    });
  }
  const hlKey = env.HYPERLIQUID_AGENT_KEY?.trim();
  if (hlKey) {
    const venue = hyperliquidVenue({ key: hlKey, env, kv, fetch, propr: false });
    specs.push({
      name: "hyperliquid",
      staleMs: 5 * 60_000,
      async run(ctx) {
        let said = "";
        for (;;) {
          let busy = false;
          try {
            const r = await venue.tend();
            busy = r.busy;
            const text = r.lines.join("\n");
            if (text !== said) {
              for (const l of r.lines) ctx.log(l);
              const at = new Date().toISOString();
              await appendItems(kv, r.lines.map((l) => deskItem({ id: `hl-${Bun.hash(l).toString(36)}`, kind: "order_failed", severity: "high", coin: /^([A-Z0-9]+): /.exec(l)?.[1] ?? "", at, text: `Hyperliquid: ${l}`, detail: { kind: "hyperliquid" } })), at);
              said = text;
            }
            ctx.ok(busy ? "orders working" : "nothing working");
          } catch (e) {
            // An order is going out: its own send does this work.
            if (e instanceof LockBusy) busy = true;
            else ctx.fail(e);
          }
          if (!(await ctx.sleep(busy ? 5_000 : 30_000))) return;
        }
      },
    });
  }
  if (loops.has("algos")) {
    const journal = new AgentJournal(kv, null);
    specs.push({
      name: "algos",
      staleMs: 5 * 60_000,
      async run(ctx) {
        for (;;) {
          try {
            const r = await algoPass({ env, kv, journal, caller: { keyId: "system", name: "algos" } }, (m) => ctx.log(m));
            ctx.ok(r.real + r.paper ? `${r.real} running, ${r.paper} on paper` : "none running");
          } catch (e) {
            ctx.fail(e);
          }
          if (!(await ctx.sleep(ALGO_TICK_MS))) return;
        }
      },
    });
  }
  if (mirror) {
    // SERVER_MIRROR_EVERY (a timeframe, default 1h): a pass pushes only files that changed, but watch.json changes
    // every tick, so a 1m pass sent it 60 times an hour. A desk write through the API flushes at once regardless.
    const everyMs = tfEnv(env, ["SERVER_MIRROR_EVERY"], MIRROR_EVERY_DEFAULT_MIN, 1, 60) * 60_000;
    specs.push({
      name: "mirror",
      staleMs: everyMs + 10 * 60_000,
      lease: false,
      async run(ctx) {
        for (;;) {
          try {
            const n = await mirror.flush();
            ctx.ok(n ? `${n} file(s) pushed` : "up to date");
          } catch (e) {
            ctx.fail(e);
          }
          if (!(await ctx.sleep(everyMs))) return;
        }
      },
    });
  }

  if (stopsCfg) {
    specs.push({
      name: "stops",
      staleMs: 10 * 60_000,
      async run(ctx) {
        await createStops({
          store: openStops(),
          cfg: stopsCfg,
          kv: kv.kind === "memory" ? null : kv,
          log: (m) => ctx.log(m),
          onLiq: (l) => {
            liqLatest = l;
          },
        }).run(ctx);
      },
    });
  }

  // SERVER_LEASE_TTL: how long a loop's lease lasts (renewed every third of it, one store command each). Longer is fewer
  // Upstash commands but a slower takeover after a crash (a clean stop gives the lease back at once).
  const leaseTtlMs = tfEnv(env, ["SERVER_LEASE_TTL"], (kv.kind === "sqlite" ? LEASE_TTL_LOCAL_MS : LEASE_TTL_DEFAULT_MS) / 60_000, 3, 30) * 60_000;
  const sup = new Supervisor(specs, { kv: leases ? kv : null, host, log: say, leaseTtlMs, onAlert: loopAlerts({ kv, env, watchHere: loops.has("watch") }) });

  // The loop that rings the phones starts with the first phone, now or at boot (start(), below): not in SERVER_LOOPS.
  const ringPhones = () => sup.add(pushLoop({ kv, env }));

  const ownerHandle = async (req: Request, path: string): Promise<Response | null> => {
    // Before the desk check: it says why the desk is not there.
    if (path === `${DESK_PREFIX}health` && req.method === "GET") return healthDetail(sup, { desk: desk ? deskMode(desk) : deskProblem ? `not set up: ${deskProblem}` : "off" });
    if (!desk) return Response.json({ ok: false, text: loops.has("desk") ? `the desk is not set up: ${deskProblem}` : "the desk loop is off on this server (SERVER_LOOPS)" }, { status: 503 });
    return deskHttp({ desk, onChange: () => mirror?.flush().then(() => {}) })(req, path);
  };
  // Final setup grades (src/desk/grade-store.ts), opened on first use; a host whose disk cannot hold the file grades on
  // every read instead.
  let gradeStore: GradeStore | null | undefined;
  const grades = (): GradeStore | null => {
    if (gradeStore === undefined) {
      try {
        gradeStore = new GradeStore(gradesDbPath(env));
        gradeStore.prune(Date.now() - GRADES_KEEP_DAYS * 86_400_000);
      } catch (e) {
        say(`setup grades: no store at ${gradesDbPath(env)} (${(e as Error).message}); setups are graded on every read`);
        gradeStore = null;
      }
    }
    return gradeStore;
  };
  const setupGrades: GradeCache = { get: (id) => grades()?.get(id) ?? null, put: (g) => grades()?.put(g), finals: (since) => grades()?.finals(since) ?? [] };
  app = createApp({ env, journal, logins, server: { ownerRoutes: { prefix: DESK_PREFIX, handle: ownerHandle }, exchangeKeys: { hostSet, log: say, onChange: () => (o.onSecret?.(), !!o.onSecret && !!env.INVOCATION_ID) }, phones: { onPhone: ringPhones, log: say }, runs: (l) => sup.runs(l), stopsHistory: stopsCfg ? (coin, limit) => historyOf(openStops(), coin, limit) : undefined, liqHistory: stopsCfg ? (coin, limit) => liqHistoryOf(openStops(), coin, limit) : undefined, setupGrades, sectors: sectorCfg ? () => sectorsRead(openSectors(), Date.now(), sectorsFallback()) : undefined, stale: () => staleLine(sup.health().loops) } });

  const staticDir = env.SERVER_STATIC_DIR?.trim() || "vercel-static";
  const fileAt = (p: string): string | null => {
    const f = normalize(join(staticDir, p));
    if (!f.startsWith(join(normalize(staticDir), "/"))) return null;
    return existsSync(f) && statSync(f).isFile() ? f : null;
  };

  const fetchHandler = async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    let asked: string;
    try {
      asked = decodeURIComponent(url.pathname);
    } catch {
      return new Response("bad request: the address is malformed", { status: 400 });
    }
    if (url.pathname === "/healthz") return healthResponse(sup, desk ? "on" : deskProblem ? "not set up" : "off");
    if (url.pathname.startsWith("/api/") || url.pathname === "/api") return app(req);
    const sec = await setup(req);
    if (sec) return sec;
    if (req.method !== "GET" && req.method !== "HEAD") return new Response("not found", { status: 404 });
    const f = fileAt(asked) ?? fileAt("index.html");
    if (f) return new Response(Bun.file(f), { headers: PAGE_HEADERS });
    // No frontend on this host: the site lives on Vercel, so send the page there (same path and query).
    const web = webUrl(env);
    if (web) return Response.redirect(new URL(url.pathname + url.search, web).toString(), 302);
    return new Response("tradespace server: no frontend built here (bun run build:web). See /healthz.", { status: 404 });
  };

  return {
    fetch: fetchHandler,
    supervisor: sup,
    loops,
    kv,
    get desk() {
      return desk;
    },
    mirror,
    async start() {
      if (backup) {
        try {
          const restored = await backup.hydrate();
          if (restored.length) say(`mirror: restored ${restored.join(", ")} from the store`);
        } catch (e) {
          say(`mirror: restore failed (${why(e)})`);
        }
      }
      if (loops.has("desk")) {
        try {
          // The server's own store, whatever its kind: the desk's signal queue sink, routine wakes, setups log, ledger
          // copy (desk:state:<id>) and Propr context all go to it.
          // TRADING_ENABLED not true: the desk is dry (setups log only, no ledger ticket, push or firm call).
          const d = setupDesk(env, { dry: !liveTradingEnabled(env), kv });
          // Only a remote store (Redis) restores the ledger: a local one (file, SQLite) lives on the same persistent
          // disk as the ledger files, so there is nothing newer to bring back.
          if (kv.kind === "redis") {
            const back = await hydrateLedger(kv, d.accounts, d.dir).catch((e) => (say(`desk: ledger not restored (${why(e)})`), [] as string[]));
            if (back.length) say(`desk: ledger restored from the store for ${back.join(", ")}`);
          }
          desk = d;
          say(`desk: ${d.accounts.filter((a) => a.enabled).map((a) => a.id).join(", ")} | ${deskMode(d)}${d.dry ? " | DRY RUN" : ""} | state ${d.dir}`);
        } catch (e) {
          deskProblem = why(e);
          say(`desk: not set up (${deskProblem})`);
        }
      }
      if (Object.keys(await readPhones(kv).catch((e) => (say(`phone alerts: the list of phones was not read (${why(e)})`), {}))).length) ringPhones();
      sup.start();
      // Hourly upkeep (src/server/upkeep.ts): the daily orphan payload prune on every server; with Turso, the first
      // fill, the daily document snapshot and the daily prune.
      if (hist.on) say("history: Turso on");
      const upkeep = makeUpkeep({
        kv,
        hist,
        log: say,
        files: backup,
        tell: async (text) => {
          const at = new Date().toISOString();
          await appendItems(kv, [deskItem({ id: `server-backup-${at.slice(0, 10)}`, kind: "server_backup", severity: "medium", coin: "", at, text, detail: {} })], at);
        },
      });
      void upkeep();
      historyTimer = setInterval(() => void upkeep(), 60 * 60_000);
      historyTimer.unref?.();
    },
    async stop() {
      if (historyTimer) clearInterval(historyTimer);
      await sup.stop();
      stopStore?.close();
      stopStore = null;
      if (mirror) await mirror.flush().catch((e) => say(`mirror: last push failed (${why(e)})`));
    },
  };
}

if (import.meta.main) {
  const env = process.env as Env;
  const password = appPassword(env);
  const local = ["127.0.0.1", "localhost", "::1"];
  const HOST = env.HOST?.trim() || (password ? "0.0.0.0" : "127.0.0.1");
  if (!password && !local.includes(HOST)) {
    console.error("APP_PASSWORD must be set when HOST is not localhost: the journal and the desk's commands are behind it.");
    process.exit(1);
  }
  // Under systemd (Ample: Restart=always) a stored secret restarts the process so every part reads it from boot.
  const s = buildServer(env, { onSecret: () => env.INVOCATION_ID && setTimeout(() => process.kill(process.pid, "SIGTERM"), 1500) });
  // development off: an error answers a bare 500, never Bun's page with the source on it.
  // idleTimeout 255 s (Bun's most): the long model routes (research, goals chat) ran up to 300 s on Vercel.
  const server = Bun.serve({ hostname: HOST, port: Number(env.PORT) || 8080, maxRequestBodySize: MAX_IMAGE_BYTES + 256 * 1024, idleTimeout: 255, development: false, fetch: s.fetch });
  log(`server on http://${HOST}:${server.port} (${s.supervisor.host}): loops ${[...s.loops].join(", ") || "none"}; store ${s.kv.kind}${password ? "; password on" : "; no password (local only)"}${env.SERVER_LEASES?.trim().toLowerCase() === "off" ? "; leases off" : ""}`);
  await s.start();
  const self = env.PUBLIC_URL?.trim();
  if (self) {
    const ping = `${self.replace(/\/+$/, "")}/healthz`;
    setInterval(() => fetch(ping, { signal: AbortSignal.timeout(10_000) }).catch(() => {}), Math.max(5, Number(env.SERVER_PING_SECONDS) || 25) * 1000);
  }
  let stopping = false;
  for (const sig of ["SIGTERM", "SIGINT"] as const) {
    process.on(sig, async () => {
      if (stopping) process.exit(1);
      stopping = true;
      log(`${sig}: stopping the loops`);
      await s.stop();
      server.stop();
      process.exit(0);
    });
  }
}
