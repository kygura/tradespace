import { z } from "zod";
import type { Ctx, Driver, ToolDef } from "../core/context.ts";
import { newId, NAME_RE } from "../core/ids.ts";
import { fail, needsInput } from "../core/result.ts";
import type { ServerRec, ServiceRec } from "../core/types.ts";
import { localizeCommand, normalizeServerPath, serverRoot } from "./drivers.ts";
import { parseEnvList } from "./services.ts";

/** Server and service tools (Ample names and argument shapes). */

const MAX_OUT = 1024 * 1024;

/** A server and its driver, by id or name. */
export function serverOf(ctx: Ctx, ref: string): { server: ServerRec; driver: Driver } {
  const server = ctx.server(ref);
  if (server.state === "destroyed") throw needsInput("not_found", `Server ${ref} was destroyed.`);
  return { server, driver: ctx.driver(server.driver) };
}

function truncate(s: string): { text: string; truncated: boolean } {
  const b = Buffer.from(s, "utf8");
  if (b.byteLength <= MAX_OUT) return { text: s, truncated: false };
  return { text: b.subarray(b.byteLength - MAX_OUT).toString("utf8"), truncated: true };
}

function parseVolume(v: string): { name: string; mount: string } {
  const i = v.indexOf(":");
  if (i <= 0) throw needsInput("invalid_volume", `volume "${v}" must look like name:/mount/path.`);
  const name = v.slice(0, i);
  const mount = v.slice(i + 1);
  if (!NAME_RE.test(name)) throw needsInput("invalid_volume", `Volume name "${name}" must be lowercase letters, digits and hyphens.`);
  if (!mount.startsWith("/")) throw needsInput("invalid_volume", `Volume mount "${mount}" must be an absolute path.`);
  const m = normalizeServerPath(mount);
  if (m === "/") throw needsInput("invalid_volume", "A volume cannot be mounted at /.");
  return { name, mount: m };
}

/** "30m", "2h", "1d", "45s" or seconds. */
function parseDuration(d: string | undefined, dflt = 3600): number {
  if (!d) return dflt;
  const m = d.trim().match(/^(\d+(?:\.\d+)?)\s*(s|m|h|d)?$/i);
  if (!m) throw needsInput("invalid_duration", `duration "${d}" must look like 30m, 2h or 1d.`);
  const mult = { s: 1, m: 60, h: 3600, d: 86400 }[(m[2] ?? "s").toLowerCase() as "s"];
  return Math.round(Number(m[1]) * mult);
}

function serverView(s: ServerRec) {
  return {
    id: s.id,
    name: s.name,
    template: s.template,
    size: s.size,
    driver: s.driver,
    state: s.state,
    volumes: s.volumes.map((v) => `${v.name}:${v.mount}`),
    holds: s.holds,
    created_at: s.created_at,
  };
}

export function serviceView(ctx: Ctx, svc: ServiceRec) {
  const st = ctx.services.status(svc.id);
  const server = ctx.store.get("servers", svc.server_id);
  return {
    id: st.id,
    name: st.name,
    status: st.status,
    desired: st.desired,
    url: st.url,
    kind: st.kind,
    port: st.port,
    public: st.public,
    server: server?.name ?? st.server_id,
    server_id: st.server_id,
    dir: st.dir,
    command: st.command,
    health_path: st.health_path,
    pid: st.pid,
    restarts: st.restarts,
    last_exit: st.last_exit,
    uptime_secs: st.uptime_secs,
    ...(st.release_id ? { release_id: st.release_id } : {}),
  };
}

const liveOn = (ctx: Ctx, serverId: string) => ctx.store.all("services").filter((s) => s.server_id === serverId);

const serverCreate: ToolDef = {
  name: "server_create",
  description:
    "Create a server (idempotent by name): an isolated root where server_exec runs commands and service_start runs supervised processes. Volumes keep data across rebuilds.",
  input: z.object({
    name: z.string().regex(NAME_RE).describe("Lowercase letters, digits, hyphens"),
    size: z.string().optional().describe("Recorded for parity; Outpost does not limit resources"),
    template: z.string().optional().describe("bun-1, node-22, node-24, python-3.12, ubuntu-24.04 or empty"),
    volume: z.union([z.string(), z.array(z.string())]).optional().describe('"name:/mount/path" (or a list)'),
    wait: z.boolean().optional().describe("Accepted for parity; creation is always synchronous"),
    driver: z.enum(["local", "docker"]).optional().describe("Defaults to the daemon's OUTPOST_DRIVER"),
  }),
  async run(args, ctx) {
    const a = args as { name: string; size?: string; template?: string; volume?: string | string[]; driver?: "local" | "docker" };
    const vols = (a.volume === undefined ? [] : Array.isArray(a.volume) ? a.volume : [a.volume]).map(parseVolume);
    const existing = ctx.store.all("servers").find((s) => s.name === a.name && s.state !== "destroyed");
    if (existing) {
      const missing = vols.filter((v) => !existing.volumes.some((e) => e.name === v.name && e.mount === v.mount));
      if (missing.length) {
        const next = ctx.store.patch("servers", existing.id, { volumes: [...existing.volumes, ...missing] });
        try {
          await ctx.driver(next.driver).create(next);
        } catch (e) {
          throw fail("volume_failed", `Could not add volumes: ${e instanceof Error ? e.message : String(e)}`);
        }
        return { ...serverView(next), created: false, note: "Server existed; added the new volumes." };
      }
      return { ...serverView(existing), created: false };
    }
    const driver = a.driver ?? ctx.config.driver;
    const id = newId("srv");
    const now = ctx.now();
    const rec: ServerRec = {
      id,
      name: a.name,
      template: a.template ?? "empty",
      size: a.size ?? "small",
      driver,
      root: serverRoot(ctx.config, driver, id, a.name),
      volumes: vols,
      state: "running",
      holds: [],
      created_at: now,
      updated_at: now,
    };
    ctx.store.put("servers", rec);
    try {
      await ctx.driver(driver).create(rec);
    } catch (e) {
      ctx.store.delete("servers", id);
      if (e instanceof Error && "status" in e) throw e;
      throw fail("server_create_failed", e instanceof Error ? e.message : String(e));
    }
    return { ...serverView(rec), created: true };
  },
};

const serverDestroy: ToolDef = {
  name: "server_destroy",
  description: "Destroy a server and its files (volume data stays). Refuses while services live on it unless destroy_live_deployments is true.",
  destructive: true,
  input: z.object({
    id: z.string().describe("Server id or name"),
    destroy_live_deployments: z.boolean().optional(),
    yes: z.boolean().optional(),
  }),
  async run(args, ctx) {
    const a = args as { id: string; destroy_live_deployments?: boolean };
    const { server, driver } = serverOf(ctx, a.id);
    const svcs = liveOn(ctx, server.id);
    if (svcs.length && !a.destroy_live_deployments) {
      throw needsInput("live_deployments", `Server ${server.name} still runs ${svcs.length} service(s). Pass destroy_live_deployments to remove them too.`, {
        services: svcs.map((s) => ({ id: s.id, name: s.name, status: s.status })),
      });
    }
    for (const s of svcs) await ctx.services.remove(s.id);
    await driver.destroy(server);
    ctx.store.delete("servers", server.id);
    return { id: server.id, name: server.name, destroyed: true, removed_services: svcs.map((s) => s.id) };
  },
};

const serverExec: ToolDef = {
  name: "server_exec",
  description:
    "Run a command on a server and wait for it. One element runs through sh -c; several run as argv. Output over 1 MB keeps the tail and sets *_truncated.",
  input: z.object({
    id: z.string().describe("Server id or name"),
    command: z.array(z.string()).min(1),
    stream: z.boolean().optional().describe("Accepted for parity; output is returned when the command ends"),
    timeout_secs: z.number().int().min(1).max(3600).optional().describe("Default 600"),
    dir: z.string().optional().describe("Working directory inside the server (default /)"),
  }),
  async run(args, ctx) {
    const a = args as { id: string; command: string[]; timeout_secs?: number; dir?: string };
    const { server, driver } = serverOf(ctx, a.id);
    let command: string | string[] = a.command.length === 1 ? a.command[0]! : a.command;
    if (driver.kind === "local" && typeof command === "string") {
      // No chroot locally: rewrite `cd /abs` and a leading absolute program so Ample-style commands work.
      command = localizeCommand(command, (p) => driver.hostPath(server, p));
    }
    const r = await driver.exec(server, command, { cwd: a.dir ?? "/", timeoutSecs: a.timeout_secs ?? 600 });
    const out = truncate(r.stdout);
    const err = truncate(r.stderr);
    return {
      id: server.id,
      exit_code: r.exit_code,
      signal: r.signal,
      timed_out: r.timed_out,
      duration_ms: r.duration_ms,
      stdout: out.text,
      stderr: err.text,
      stdout_truncated: out.truncated,
      stderr_truncated: err.truncated,
      truncated: out.truncated || err.truncated,
    };
  },
};

const serverKeepAwake: ToolDef = {
  name: "server_keep_awake",
  description: "Record a keep-awake hold (Outpost never sleeps servers; holds are kept for parity and shown). release clears them.",
  input: z.object({
    id: z.string(),
    duration: z.string().optional().describe("30m, 2h, 1d (default 1h)"),
    reason: z.string().optional(),
    release: z.boolean().optional(),
  }),
  async run(args, ctx) {
    const a = args as { id: string; duration?: string; reason?: string; release?: boolean };
    const { server } = serverOf(ctx, a.id);
    const now = Date.now();
    let holds = server.holds.filter((h) => Date.parse(h.until) > now);
    if (a.release) holds = [];
    else holds.push({ reason: a.reason ?? "keep awake", until: new Date(now + parseDuration(a.duration) * 1000).toISOString() });
    ctx.store.patch("servers", server.id, { holds });
    return { id: server.id, holds, note: "Outpost servers are always on; holds have no effect." };
  },
};

const serviceStart: ToolDef = {
  name: "service_start",
  description:
    "Start a supervised process on a server (create or update by server+name). Same arguments while running = no-op. Web services get $PORT and must listen on 0.0.0.0; the call returns once GET health_path answers below 500.",
  input: z.object({
    server: z.string().describe("Server id or name"),
    name: z.string().regex(NAME_RE),
    dir: z.string().describe("Absolute directory inside the server"),
    command: z.string().optional().describe("Start command (not needed for kind static)"),
    env: z.array(z.string()).optional().describe('["KEY=value"]'),
    kind: z.enum(["web", "worker", "static"]).optional().describe("Default web"),
    port: z.number().int().min(1).max(65535).optional(),
    public: z.boolean().optional(),
    health_path: z.string().optional().describe("Default /"),
    wait_secs: z.number().int().min(1).max(600).optional().describe("Health wait, default 60"),
  }),
  async run(args, ctx) {
    const a = args as {
      server: string; name: string; dir: string; command?: string; env?: string[]; kind?: "web" | "worker" | "static";
      port?: number; public?: boolean; health_path?: string; wait_secs?: number;
    };
    const { server } = serverOf(ctx, a.server);
    const svc = await ctx.services.start({
      server_id: server.id,
      name: a.name,
      dir: normalizeServerPath(a.dir),
      command: a.command ?? "",
      env: parseEnvList(a.env),
      kind: a.kind,
      port: a.port,
      public: a.public,
      health_path: a.health_path,
      wait_secs: a.wait_secs,
    });
    return serviceView(ctx, svc);
  },
};

const idInput = z.object({ id: z.string().describe("Service id (dep_...), name, link or URL") });

const serviceRestart: ToolDef = {
  name: "service_restart",
  description: "Restart a service (after changing its files) and wait until it is healthy.",
  input: idInput.extend({ wait_secs: z.number().int().min(1).max(600).optional() }),
  async run(args, ctx) {
    const a = args as { id: string; wait_secs?: number };
    const svc = await ctx.services.restart(must(ctx, a.id).id, a.wait_secs);
    return serviceView(ctx, svc);
  },
};

const serviceStatus: ToolDef = {
  name: "service_status",
  description: "A service's state, URL, port, restarts and recent log lines.",
  untracked: true,
  input: idInput.extend({ tail: z.number().int().min(0).max(500).optional() }),
  async run(args, ctx) {
    const a = args as { id: string; tail?: number };
    const svc = must(ctx, a.id);
    const logs = ctx.logs.tail(svc.id, { tail: a.tail ?? 20 }).map((e) => `${e.ts} ${e.stream} ${e.line}`);
    return { ...serviceView(ctx, svc), logs };
  },
};

const serviceDelete: ToolDef = {
  name: "service_delete",
  description: "Stop a service and remove it (its files stay on the server).",
  destructive: true,
  input: idInput.extend({ yes: z.boolean().optional() }),
  async run(args, ctx) {
    const svc = must(ctx, (args as { id: string }).id);
    await ctx.services.remove(svc.id);
    return { id: svc.id, name: svc.name, deleted: true };
  },
};

const serviceStop: ToolDef = {
  name: "service_stop",
  description: "Stop a service and keep it stopped (service_restart starts it again). Outpost-only.",
  input: idInput,
  async run(args, ctx) {
    const svc = await ctx.services.stop(must(ctx, (args as { id: string }).id).id);
    return serviceView(ctx, svc);
  },
};

function must(ctx: Ctx, ref: string): ServiceRec {
  const s = ctx.services.resolve(ref);
  if (!s) throw needsInput("not_found", `No service named or with id "${ref}".`);
  return s;
}

export const tools: ToolDef[] = [
  serverCreate,
  serverDestroy,
  serverExec,
  serverKeepAwake,
  serviceStart,
  serviceRestart,
  serviceStatus,
  serviceDelete,
  serviceStop,
];
