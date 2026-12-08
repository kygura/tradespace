#!/usr/bin/env bun
// The on-chain listener as its own always-on process (src/onchain/, docs/onchain.md): one websocket to Hyperliquid's
// trades, outsized positions recorded in the signal queue and graded. It needs only Hyperliquid, so it runs on any
// host (Ample today, ample.toml [services.onchain]); the radar watch stays where Binance and Bybit answer.
//
//   bun run onchain          listen forever, with GET /healthz on PORT
//   bun run onchain stats    print the per-check hit rates (onchain:stats in the desk store), change nothing
//
// ONCHAIN=record (the default) never wakes anything; wake lets the checks radar/onchain.json lists in wakeChecks queue
// for review; off exits at once. Settings are read at start (radar/onchain.json from the repo when RADAR_GITHUB_TOKEN
// is set or RADAR_PUBLIC_READ=1, else, or when a tokenless read fails, the local file): a change takes a restart. State lives in ONCHAIN_STATE_DIR (default state/).
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { kvFromEnv, type Kv } from "./journal/store.ts";
import { ghReadConfig, readFile } from "./watch/publish.ts";
import { loadEvents, type CalEvent } from "./intel/events.ts";
import { DEFAULT_ONCHAIN, onchainMode, parseOnchainConfig } from "./onchain/config.ts";
import { OnchainListener } from "./onchain/listener.ts";
import { STATS_KEY } from "./onchain/store.ts";
import { statsText } from "./onchain/outcome.ts";

const env = process.env as Record<string, string | undefined>;
const argv = process.argv.slice(2);
const log = (m: string) => console.log(`[${new Date().toISOString()}] ${m}`);
const hasStore = Boolean(env.KV_REST_API_URL?.trim() || env.UPSTASH_REDIS_REST_URL?.trim() || env.JOURNAL_DATA?.trim());

if (argv[0] === "stats") {
  const s = await kvFromEnv(env).get(STATS_KEY);
  console.log(s ? statsText(s as Parameters<typeof statsText>[0], DEFAULT_ONCHAIN.horizons) : "no on-chain stats yet (onchain:stats is empty)");
  process.exit(0);
}

const mode = onchainMode(env);
if (mode === "off") {
  log("onchain: ONCHAIN=off, not listening");
  process.exit(0);
}

const gh = ghReadConfig(env);
async function readSettings(): Promise<string | null> {
  if (gh?.token) return readFile(gh, gh.branch, "radar/onchain.json");
  if (gh) {
    const text = await readFile(gh, gh.branch, "radar/onchain.json").catch(() => null);
    if (text != null) return text;
  }
  try {
    return readFileSync(join(env.RADAR_CONTROL_DIR?.trim() || "radar", "onchain.json"), "utf8");
  } catch {
    return null;
  }
}

// The calendar (for the HIP-3 off-hours check's nearby events), read again every hour.
const CALENDAR_EVERY = 60 * 60_000;
let events: CalEvent[] = [];
async function refreshCalendar() {
  const c = await loadEvents(env).catch((err: unknown) => ({ events, note: `failed: ${err instanceof Error ? err.message : err}` }));
  events = c.events;
  if (c.note.startsWith("failed")) log(`onchain: calendar ${c.note}`);
}

const stateDir = env.ONCHAIN_STATE_DIR?.trim() || "state";
mkdirSync(stateDir, { recursive: true });
const kv: Kv | null = hasStore ? kvFromEnv(env) : null;
if (!kv) log("onchain: no desk store (KV_REST_API_URL): alerts stay in the local state file only");

const { config, dropped } = parseOnchainConfig(await readSettings().catch((err: unknown) => {
  log(`onchain: radar/onchain.json not read (${err instanceof Error ? err.message : err}); using the defaults`);
  return null;
}));
if (dropped.length) log(`onchain: radar/onchain.json: kept the defaults for ${dropped.join(", ")}`);
await refreshCalendar();
setInterval(() => void refreshCalendar(), CALENDAR_EVERY);

const listener = new OnchainListener({ cfg: config, mode, kv, log, statePath: join(stateDir, "onchain.json"), events: () => events, env });

// Healthy while frames arrive: Hyperliquid answers the 30 s ping, so a live socket is never quiet for long. The first
// STALE_MS after boot count as healthy, so a deploy's health gate doesn't race the first connect.
const STALE_MS = 3 * 60_000;
const bootAt = Date.now();
const port = Number(env.PORT) || 8080;
const server = Bun.serve({
  hostname: env.HOST?.trim() || "0.0.0.0",
  port,
  fetch(req) {
    if (new URL(req.url).pathname !== "/healthz") return new Response("not found", { status: 404 });
    const at = listener.lastFrameAt;
    const age = at ? Date.now() - at : null;
    const ok = age != null ? age <= STALE_MS : Date.now() - bootAt <= STALE_MS;
    return Response.json({ ok, ageSec: age == null ? null : Math.round(age / 1000) }, { status: ok ? 200 : 503 });
  },
});
// Hosts that pause idle servers (Ample): a self-ping through the public URL every 25 s keeps the socket open.
const self = env.PUBLIC_URL?.trim();
if (self) setInterval(() => fetch(new URL("/healthz", self), { signal: AbortSignal.timeout(10_000) }).catch(() => {}), 25_000);

let stopping = false;
const go = (): Promise<void> =>
  listener.start().catch((err: unknown) => {
    log(`onchain: not started (${err instanceof Error ? err.message : err}); trying again in a minute`);
    if (!stopping) setTimeout(() => void go(), 60_000);
  });
await go();
log(`onchain: ${mode} mode; health on :${server.port}; state in ${stateDir}; ${kv ? `alerts to the desk store (${kv.kind})` : "no store"}`);

await new Promise<void>((resolve) => {
  for (const sig of ["SIGTERM", "SIGINT"] as const)
    process.on(sig, () => {
      stopping = true;
      resolve();
    });
});
await listener.stop();
server.stop();
process.exit(0);
