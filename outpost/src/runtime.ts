import type { Config } from "./core/config.ts";
import type { Ctx, Driver, ToolDef } from "./core/context.ts";
import { notFound } from "./core/result.ts";
import { Store } from "./core/store.ts";
import type { ServerRec } from "./core/types.ts";
import { createDrivers } from "./modules/drivers.ts";
import { createLogs } from "./modules/logs.ts";
import { createServices } from "./modules/services.ts";
import { createProxy } from "./modules/proxy.ts";
import { createDeployer } from "./modules/deploy.ts";
import { createScheduler } from "./modules/jobs.ts";
import { setRegistry } from "./modules/registry.ts";
import { allTools } from "./tools.ts";

export interface Scheduler {
  start(): void;
  stop(): void;
  runNow?: (...a: never[]) => unknown;
}

export interface Proxy {
  fetch(req: Request, server?: unknown): Response | Promise<Response | undefined> | undefined;
  /** Optional Bun websocket handler for upgraded connections (proxy passthrough). */
  websocket?: unknown;
}

export interface Runtime {
  config: Config;
  store: Store;
  ctx: Ctx;
  tools: Map<string, ToolDef>;
  scheduler: Scheduler;
  proxy: Proxy;
}

export interface RuntimeOpts {
  /** state.json path; omitted = in-memory store (tests, embedded MCP without persistence). */
  storeFile?: string | null;
  /** Extra tools (tests). */
  extraTools?: ToolDef[];
}

/** Wire every module into one Ctx. Modules reach each other only through it (getCtx is lazy, so order is free). */
export function createRuntime(config: Config, opts: RuntimeOpts = {}): Runtime {
  const store = new Store(opts.storeFile ?? null);
  let ctx: Ctx | undefined;
  const getCtx = (): Ctx => {
    if (!ctx) throw new Error("Outpost runtime is still being built");
    return ctx;
  };

  const drivers = createDrivers(config) as unknown as Record<"local" | "docker", Driver>;
  const logs = createLogs(config);
  const services = createServices(getCtx);
  const deployer = createDeployer(getCtx);

  ctx = {
    config,
    store,
    logs,
    services,
    deployer,
    driver(kind) {
      const k = kind ?? config.driver;
      const d = drivers[k];
      if (!d) throw new Error(`No ${k} driver`);
      return d;
    },
    server(ref: string): ServerRec {
      const rec = store.find("servers", ref);
      if (!rec || rec.state === "destroyed") throw notFound("server", ref);
      return rec;
    },
    now: () => new Date().toISOString(),
  };

  const tools = allTools(opts.extraTools);
  setRegistry(tools);
  const scheduler = createScheduler(getCtx) as unknown as Scheduler;
  const proxy = createProxy(ctx) as unknown as Proxy;
  return { config, store, ctx, tools, scheduler, proxy };
}
