#!/usr/bin/env bun
import { createApi } from "./api.ts";
import { type Config, loadConfig, paths } from "./core/config.ts";
import { pruneExecutions } from "./core/dispatch.ts";
import { createRuntime } from "./runtime.ts";
import { VERSION } from "./tools.ts";

const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost", "[::1]"]);

/** Refuse to serve without auth unless explicitly asked and only on loopback. Returns noAuth or throws. */
export function authMode(config: Config, env: Record<string, string | undefined> = process.env): { noAuth: boolean } {
  if (config.tokens.length > 0) return { noAuth: false };
  if (env.OUTPOST_INSECURE_NO_AUTH === "1") {
    if (!LOOPBACK.has(config.apiHost)) {
      throw new Error(`OUTPOST_INSECURE_NO_AUTH=1 is only allowed with a loopback OUTPOST_API_HOST (got ${config.apiHost}). Set OUTPOST_TOKEN.`);
    }
    return { noAuth: true };
  }
  throw new Error("Set OUTPOST_TOKEN (comma-separated for several). For a local loopback-only daemon, OUTPOST_INSECURE_NO_AUTH=1 skips auth.");
}

const log = (msg: string) => process.stderr.write(`[outpost] ${new Date().toISOString()} ${msg}\n`);

export async function main(): Promise<void> {
  const config = loadConfig();
  let auth: { noAuth: boolean };
  try {
    auth = authMode(config);
  } catch (e) {
    log(e instanceof Error ? e.message : String(e));
    process.exit(1);
  }
  if (auth.noAuth) log("WARNING: running without auth (OUTPOST_INSECURE_NO_AUTH=1, loopback only)");

  const rt = createRuntime(config, { storeFile: paths(config).state });
  const api = createApi(rt, auth);

  await rt.ctx.services.restoreAll().catch((e) => log(`restore failed: ${e instanceof Error ? e.message : e}`));
  rt.scheduler.start();
  pruneExecutions(rt.ctx);
  const pruner = setInterval(() => pruneExecutions(rt.ctx), 86400_000);

  const apiServer = Bun.serve({
    hostname: config.apiHost,
    port: config.apiPort,
    idleTimeout: 0, // SSE log streams and 45 s tool calls outlive Bun's 10 s default.
    maxRequestBodySize: 2 * 1024 * 1024 * 1024,
    fetch: (req) => api.fetch(req),
  });

  const proxy = rt.proxy;
  const proxyServer = Bun.serve({
    hostname: "0.0.0.0",
    port: config.proxyPort,
    idleTimeout: 0,
    fetch: (req, server) => proxy.fetch(req, server) as Response | Promise<Response>,
    ...(proxy.websocket ? { websocket: proxy.websocket as never } : {}),
  } as Parameters<typeof Bun.serve>[0]);

  log(
    `v${VERSION} api http://${config.apiHost}:${apiServer.port} · proxy :${proxyServer.port} · tools ${rt.tools.size} as ${config.toolPrefix}_* · driver ${config.driver} · home ${config.home}`,
  );

  let stopping = false;
  const shutdown = async (sig: string) => {
    if (stopping) return;
    stopping = true;
    log(`${sig}: shutting down`);
    clearInterval(pruner);
    rt.scheduler.stop();
    apiServer.stop();
    proxyServer.stop();
    await rt.ctx.services.shutdown().catch((e) => log(`shutdown: ${e instanceof Error ? e.message : e}`));
    rt.store.flush();
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

if (import.meta.main) await main();
