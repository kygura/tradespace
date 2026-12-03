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
import { readdirSync, readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { smoke } from "./watch/smoke.ts";
import { createWatch } from "./watch/service.ts";
import { liveHolder } from "./server/lease.ts";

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

const log = (m: string) => console.log(`[${new Date().toISOString()}] ${m}`);
const w = createWatch(env, { dry, only, log });

/** The monolith (src/server/main.ts) holds the "watch" lease while its watch loop runs: this process then stands down,
 * so the two never queue and wake twice during the cut-over (docs/server.md). Without a store there is no lease. */
async function serverHolds(): Promise<string | null> {
  if (!w.kv) return null;
  const h = await liveHolder(w.kv, "watch", Date.now()).catch(() => null);
  return h ? `${h.host} (${h.owner.slice(0, 8)})` : null;
}

if (once) {
  const held = dry ? null : await serverHolds();
  if (held) {
    log(`standing down: the server's watch loop on ${held} holds the lease`);
    process.exit(0);
  }
  await w.runTick();
  process.exit(0);
}

let standing: string | null = null;
async function maybeTick() {
  const held = await serverHolds();
  if (held) {
    if (standing !== held) log(`standing down: the server's watch loop on ${held} holds the lease`);
    standing = held;
    return;
  }
  if (standing) log("the server's watch lease is gone: ticking again");
  standing = null;
  await w.safeTick();
}

const port = Number(env.PORT) || 8080;
// Only a health check, for Fly's check and the Actions fallback: 200 while ticks are fresh (or while standing down).
const server = Bun.serve({
  hostname: env.HOST?.trim() || "0.0.0.0",
  port,
  fetch(req) {
    if (new URL(req.url).pathname !== "/healthz") return new Response("not found", { status: 404 });
    const last = w.lastTickAt();
    const age = last == null ? null : Date.now() - last;
    const ok = standing != null || (age != null && age <= 3 * w.intervalMs);
    return Response.json({ ok, ageSec: age == null ? null : Math.round(age / 1000), standingDownFor: standing }, { status: ok ? 200 : 503 });
  },
});

let stopping = false;
for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, () => (stopping = true));
await w.refreshControl();
log(`watch: ${w.describe()}; health on :${server.port}`);
await maybeTick();
while (!stopping) {
  const next = w.nextTickAt(Date.now());
  while (!stopping && Date.now() < next) {
    mkdirSync("state", { recursive: true });
    writeFileSync(w.HEARTBEAT, JSON.stringify({ beat: new Date().toISOString(), next: new Date(next).toISOString() }));
    await Bun.sleep(Math.min(30_000, next - Date.now()));
  }
  if (!stopping) await maybeTick();
}
server.stop();
process.exit(0);
