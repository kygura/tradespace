import { z } from "zod";
import { readFileSync } from "node:fs";
import type { Collection } from "./core/store.ts";
import type { ToolDef } from "./core/context.ts";
import { awaitExecution } from "./core/dispatch.ts";
import * as servers from "./modules/servers.ts";
import * as services from "./modules/services.ts";
import * as workspaces from "./modules/workspaces.ts";
import * as deploy from "./modules/deploy.ts";
import * as uploads from "./modules/uploads.ts";
import * as manifest from "./modules/manifest.ts";
import * as buckets from "./modules/buckets.ts";
import * as databases from "./modules/databases.ts";
import * as jobs from "./modules/jobs.ts";
import * as email from "./modules/email.ts";

export const VERSION: string = (() => {
  try {
    return (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;
  } catch {
    return "0.0.0";
  }
})();
const startedAt = Date.now();

const waitInput = z.object({
  id: z.string().min(1).describe("execution_id from a call that answered status running (or its execution_key)"),
  wait_secs: z.number().min(0).max(45).default(30).describe("Seconds to wait for it to finish (0-45)"),
});

const executionGet: ToolDef<typeof waitInput> = {
  name: "execution_get",
  description:
    "Result of a call that answered status running. Waits up to wait_secs; answers running again if still working (call again). Never re-runs the work.",
  input: waitInput,
  untracked: true,
  async run(args, ctx) {
    return await awaitExecution(ctx, args.id, args.wait_secs);
  },
};

const COUNTED: Collection[] = ["servers", "services", "apps", "workspaces", "buckets", "databases", "jobs", "uploads", "executions"];

const infoInput = z.object({});
const info: ToolDef<typeof infoInput> = {
  name: "info",
  description: "Daemon version, configuration summary (no secrets) and resource counts.",
  input: infoInput,
  untracked: true,
  async run(_args, ctx) {
    const c = ctx.config;
    const counts: Record<string, number> = {};
    for (const k of COUNTED) counts[k] = ctx.store.all(k).length;
    counts.services_running = ctx.store.all("services").filter((s) => s.status === "running").length;
    return {
      name: "outpost",
      version: VERSION,
      uptime_secs: Math.round((Date.now() - startedAt) / 1000),
      config: {
        home: c.home,
        api: `${c.apiHost}:${c.apiPort}`,
        api_base: c.apiBase,
        proxy_port: c.proxyPort,
        public_base: c.publicBase,
        domain: c.domain || null,
        tool_prefix: c.toolPrefix,
        driver: c.driver,
        port_range_start: c.portRangeStart,
        soft_timeout_secs: c.softTimeoutSecs,
        auth: c.tokens.length > 0 ? `${c.tokens.length} token(s)` : "none",
        real_email: Boolean(c.resendApiKey),
      },
      counts,
      never_sleeps: true,
    };
  },
};

export const coreTools: ToolDef[] = [executionGet as unknown as ToolDef, info as unknown as ToolDef];

/** Every module that may export `tools`. A missing export counts as none (modules without tools, e.g. services). */
const MODULES: Record<string, unknown> = { servers, services, workspaces, deploy, uploads, manifest, buckets, databases, jobs, email };

function moduleTools(m: unknown): ToolDef[] {
  const t = (m as { tools?: unknown }).tools;
  return Array.isArray(t) ? (t as ToolDef[]) : [];
}

/** Base name → tool, across core and every module. Throws on a duplicate name so collisions show at boot. */
export function allTools(extra: ToolDef[] = []): Map<string, ToolDef> {
  const map = new Map<string, ToolDef>();
  const owner = new Map<string, string>();
  const add = (from: string, list: ToolDef[]) => {
    for (const t of list) {
      if (map.has(t.name)) throw new Error(`Duplicate tool name "${t.name}" in ${from} (already defined by ${owner.get(t.name)})`);
      map.set(t.name, t);
      owner.set(t.name, from);
    }
  };
  add("core", coreTools);
  for (const [name, m] of Object.entries(MODULES)) add(name, moduleTools(m));
  add("extra", extra);
  return map;
}
