import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { z } from "zod";
import { paths } from "../core/config.ts";
import type { Ctx, Deployer, ToolDef } from "../core/context.ts";
import { awaitExecution } from "../core/dispatch.ts";
import { NAME_RE, newId, slugify } from "../core/ids.ts";
import { fail, needsInput, notFound, OutpostError, toEnvelope } from "../core/result.ts";
import type { AppRec, ReleaseInfo, ServerRec, ServiceKind, ServiceRec, WorkspaceRec } from "../core/types.ts";
import { detect, parseAnswers, type Plan, type PlanService } from "./detect.ts";
import { loadManifest, parseKV, stringifyToml, type Manifest } from "./manifest.ts";
import { callTool, getTool } from "./registry.ts";
import {
  copyTree,
  createWorkspace,
  digestDir,
  fetchCapped,
  findApp,
  getWorkspace,
  liveSourceDir,
  MAX_DOWNLOAD,
  resolveWorkspace,
  safeJoin,
} from "./workspaces.ts";

const KEEP_RELEASES = 5;
const BUILD_TIMEOUT = 20 * 60;
const deploying = new Map<string, Promise<unknown>>();

type WsExtra = WorkspaceRec & { plan_answers?: Record<string, string> };

/** Options a deploy can carry; saved on the app and reused by later deploys. */
interface DeployOptions {
  env?: Record<string, string>;
  kind?: ServiceKind;
  public?: boolean;
  port?: number;
  start?: string;
  build_command?: string;
  install_command?: string;
  release_command?: string;
  health_path?: string;
  health_timeout_secs?: number;
  database?: string[];
  link?: string[];
  volume?: string;
  runtime?: string;
  service?: string;
}

const OPTION_KEYS = [
  "kind",
  "public",
  "port",
  "start",
  "build_command",
  "install_command",
  "release_command",
  "health_path",
  "health_timeout_secs",
  "database",
  "link",
  "volume",
  "runtime",
] as const;

export const deployInput = z.object({
  path: z.string().optional().describe("Workspace id or name (or an absolute directory on the daemon's host)"),
  service_or_path: z.string().optional().describe("Workspace id/name, or a service name from the workspace's manifest"),
  name: z.string().optional().describe("App name; defaults to the workspace's name. Deploying the same name again updates that app"),
  env: z.array(z.string()).optional().describe("KEY=value, merged over the app's saved env"),
  kind: z.enum(["web", "worker", "static"]).optional(),
  public: z.boolean().optional(),
  private: z.boolean().optional(),
  port: z.number().int().min(1).max(65535).optional(),
  start: z.string().optional(),
  build_command: z.string().optional(),
  install_command: z.string().optional(),
  release_command: z.string().optional(),
  health_path: z.string().optional(),
  health_timeout_secs: z.number().int().min(1).max(600).optional(),
  database: z.array(z.string()).optional().describe("Database names to bind; KEY=name binds under KEY instead of DATABASE_URL"),
  link: z.array(z.string()).optional().describe("NAME=service: injects NAME_URL with that service's URL"),
  volume: z.string().optional().describe("name:/mount/path, attached when the app's server is created"),
  runtime: z.string().optional().describe("Server template, e.g. bun-1, node-22, python-3.12"),
  target_server: z.string().optional().describe("Existing server id or name to run on"),
  force: z.boolean().optional().describe("Rebuild even when source and options are unchanged"),
  wait_secs: z.number().int().min(0).max(600).optional(),
});
type DeployArgs = z.infer<typeof deployInput>;

// ---------------------------------------------------------------------------------------------------------------
// Helpers

function sortObj(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortObj);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).filter(([, x]) => x !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => [k, sortObj(x)]));
  return v;
}

function lastLines(text: string, n = 40): string[] {
  return text.split("\n").filter((l) => l.trim() !== "").slice(-n);
}

function deployFailure(code: string, message: string, d: { owner?: string; diagnosis: string; evidence: string[]; change?: string; confidence?: string; extra?: Record<string, unknown> }): OutpostError {
  return fail(code, message, {
    owner: d.owner ?? "app",
    diagnosis: d.diagnosis,
    evidence: d.evidence.slice(-40),
    suggested_fix: { change: d.change ?? "Fix the error shown in evidence, then deploy again.", confidence: d.confidence ?? "medium" },
    ...d.extra,
  });
}

function serverReleaseDir(app: string, rel: string): string {
  return `/srv/releases/${app}/${rel}`;
}

function ensureServer(ctx: Ctx, appName: string, template: string, volume: string | undefined, targetServer: string | undefined, app: AppRec | undefined): Promise<ServerRec> {
  return (async () => {
    if (targetServer) return ctx.server(targetServer);
    if (app?.server_id) {
      const s = ctx.store.get("servers", app.server_id);
      if (s && s.state !== "destroyed") return s;
    }
    const existing = ctx.store.all("servers").find((s) => s.name === appName && s.state !== "destroyed");
    if (existing) return existing;
    if (getTool("server_create")) {
      await callTool(ctx, "server_create", { name: appName, template, ...(volume ? { volume } : {}) });
      const s = ctx.store.all("servers").find((x) => x.name === appName && x.state !== "destroyed");
      if (s) return s;
    }
    // Fallback when the servers module is not registered: create the record and let the driver build it.
    const id = newId("srv");
    const kind = ctx.config.driver;
    const now = ctx.now();
    const volumes = volume ? [parseVolume(volume)] : [];
    for (const v of volumes) mkdirSync(join(paths(ctx.config).volumes, v.name), { recursive: true });
    const rec: ServerRec = {
      id,
      name: appName,
      template,
      size: "small",
      driver: kind,
      root: kind === "local" ? join(paths(ctx.config).servers, id, "root") : `outpost-${id}`,
      volumes,
      state: "running",
      holds: [],
      created_at: now,
      updated_at: now,
    };
    await ctx.driver(kind).create(rec);
    ctx.store.put("servers", rec);
    return rec;
  })();
}

function parseVolume(v: string): { name: string; mount: string } {
  const i = v.indexOf(":");
  if (i <= 0 || !v.slice(i + 1).startsWith("/")) throw needsInput("invalid_volume", `volume "${v}" must be name:/mount/path.`);
  const name = v.slice(0, i);
  if (!NAME_RE.test(name)) throw needsInput("invalid_volume", `Volume name "${name}" must be lowercase letters, digits and hyphens.`);
  return { name, mount: v.slice(i + 1) };
}

/** Workspace + optional manifest service for a deploy's path / service_or_path. */
function resolveTarget(ctx: Ctx, a: DeployArgs): { ws: WorkspaceRec; service?: string; manifest?: Manifest } {
  const refs = [a.path, a.service_or_path].filter((x): x is string => !!x);
  if (!refs.length) throw needsInput("invalid_arguments", "Give path (a workspace id) or service_or_path.");
  let ws: WorkspaceRec | undefined;
  let service: string | undefined;
  for (const r of refs) {
    if (!ws) {
      try {
        ws = resolveWorkspace(ctx, r);
        continue;
      } catch {
        /* maybe a service name */
      }
    }
    service = r;
  }
  if (!ws && service) {
    // A manifest service name: the newest workspace whose manifest names it.
    const cands = ctx.store.all("workspaces").sort((x, y) => y.updated_at.localeCompare(x.updated_at));
    ws = cands.find((w) => {
      try {
        return !!loadManifest(w.dir)?.manifest.services[service!];
      } catch {
        return false;
      }
    });
    if (!ws) throw notFound("workspace or manifest service", service);
  }
  const manifest = loadManifest(ws!.dir)?.manifest;
  if (service && !manifest?.services[service]) throw needsInput("not_found", `No service "${service}" in ${ws!.name}'s manifest, and no workspace by that name.`);
  return { ws: ws!, service, manifest };
}

function pickService(plan: Plan, service: string | undefined, kind?: ServiceKind): PlanService {
  if (service) {
    const s = plan.services.find((x) => x.name === service);
    if (!s) throw needsInput("not_found", `No service ${service} in the plan.`);
    return s;
  }
  return plan.services.find((s) => (kind ? s.kind === kind : s.kind !== "worker")) ?? plan.services[0]!;
}

function bindDatabases(ctx: Ctx, list: string[] | undefined, appName: string): { env: Record<string, string>; map: Record<string, string> } {
  const env: Record<string, string> = {};
  const map: Record<string, string> = {};
  for (const entry of list ?? []) {
    const i = entry.indexOf("=");
    const key = i > 0 ? entry.slice(0, i) : "DATABASE_URL";
    const name = i > 0 ? entry.slice(i + 1) : entry;
    const db = ctx.store.find("databases", name);
    if (!db) throw needsInput("database_not_found", `No database "${name}". Create it with database_create first.`, { resolution: "database" });
    if (db.state !== "ready") throw needsInput("database_not_ready", `Database ${name} is ${db.state}${db.error ? `: ${db.error}` : ""}.`);
    env[key] = db.url;
    map[key] = db.id;
    if (!db.bound_to.includes(appName)) ctx.store.patch("databases", db.id, { bound_to: [...db.bound_to, appName] });
  }
  return { env, map };
}

function resolveLinks(ctx: Ctx, list: string[] | undefined): Record<string, string> {
  const env: Record<string, string> = {};
  for (const entry of list ?? []) {
    const i = entry.indexOf("=");
    const name = i > 0 ? entry.slice(0, i) : entry;
    const target = i > 0 ? entry.slice(i + 1) : entry;
    const svc = ctx.services.resolve(target);
    if (!svc) throw needsInput("link_not_found", `Link ${name}: no service "${target}". Deploy it first.`);
    const url = ctx.services.url(svc) ?? `http://127.0.0.1:${svc.port}`;
    env[`${name.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}_URL`] = url;
  }
  return env;
}

function appView(ctx: Ctx, app: AppRec): Record<string, unknown> {
  let svc: (ServiceRec & { url: string | null; uptime_secs: number | null }) | null = null;
  try {
    svc = app.service_id ? ctx.services.status(app.service_id) : null;
  } catch {
    svc = null;
  }
  const live = app.releases.find((r) => r.status === "live");
  return {
    id: app.id,
    name: app.name,
    title: svc?.title,
    deployment_id: app.service_id || null,
    url: svc?.url ?? null,
    links: svc?.links ?? [],
    status: svc?.status ?? (live ? "unknown" : "not_deployed"),
    workspace_id: app.workspace_id,
    server_id: app.server_id,
    live_release: live ? { id: live.id, digest: live.digest, stack: live.stack, created_at: live.created_at } : null,
    created_at: app.created_at,
    updated_at: app.updated_at,
  };
}

/** Run one build step on the server, logging under the app id (kind "build"). */
async function step(ctx: Ctx, server: ServerRec, appId: string, label: string, command: string, cwd: string, env: Record<string, string>, transcript: string[]): Promise<void> {
  const log = (stream: "stdout" | "stderr" | "system", line: string) => {
    ctx.logs.append(appId, "build", stream, line);
    transcript.push(line);
  };
  log("system", `$ ${command}`);
  const r = await ctx.driver(server.driver).exec(server, command, { cwd, env, timeoutSecs: BUILD_TIMEOUT });
  for (const l of r.stdout.split("\n")) if (l) log("stdout", l);
  for (const l of r.stderr.split("\n")) if (l) log("stderr", l);
  if (r.exit_code !== 0 || r.timed_out) {
    const out = lastLines(`${r.stdout}\n${r.stderr}`);
    const notFoundCmd = r.exit_code === 127 || /command not found|not found$/m.test(r.stderr);
    log("system", `${label} failed (${r.timed_out ? "timed out" : `exit ${r.exit_code ?? r.signal}`})`);
    throw deployFailure(`${label}_failed`, `The ${label} step \`${command}\` ${r.timed_out ? `timed out after ${BUILD_TIMEOUT}s` : `exited with ${r.exit_code ?? r.signal}`}.`, {
      owner: notFoundCmd ? "account" : "app",
      diagnosis: notFoundCmd
        ? `A program the ${label} step needs is not installed on server ${server.name} (template ${server.template}).`
        : `The app's ${label} command failed; the last lines of its output say why.`,
      evidence: out,
      change: notFoundCmd ? "Pick a runtime that has it (runtime: bun-1, node-22, python-3.12) or change the command." : `Fix the ${label} error, or pass ${label === "install" ? "install_command" : label === "build" ? "build_command" : "release_command"}.`,
      confidence: notFoundCmd ? "medium" : "high",
    });
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Deploy

export async function runDeploy(ctx: Ctx, raw: Record<string, unknown>): Promise<Record<string, unknown>> {
  const a = deployInput.parse(raw);
  const { ws, service, manifest } = resolveTarget(ctx, a);
  const multi = manifest && Object.keys(manifest.services).length > 1;
  const appName = slugify(a.name ?? (service && multi ? `${(ws as WsExtra).deploy_name ?? ws.name}-${service}` : ((ws as WsExtra).deploy_name ?? ws.name)));
  if (!NAME_RE.test(appName)) throw needsInput("invalid_name", `App name "${appName}" must be lowercase letters, digits and hyphens.`);

  const inflight = deploying.get(appName);
  if (inflight) throw needsInput("deploy_in_progress", `App ${appName} is already deploying; wait for that deploy (operation / execution_get).`);
  const p = doDeploy(ctx, a, ws, service, appName);
  deploying.set(appName, p);
  try {
    return await p;
  } finally {
    deploying.delete(appName);
  }
}

async function doDeploy(ctx: Ctx, a: DeployArgs, ws: WorkspaceRec, service: string | undefined, appName: string): Promise<Record<string, unknown>> {
  let app = ctx.store.find("apps", appName);
  const saved = (app?.options ?? {}) as DeployOptions;

  // Options: saved, then this call's.
  const opts: DeployOptions = { ...saved, env: { ...(saved.env ?? {}), ...parseKV(a.env) } };
  for (const k of OPTION_KEYS) if (a[k] !== undefined) (opts as Record<string, unknown>)[k] = a[k];
  if (a.private) opts.public = false;
  if (service) opts.service = service;

  // Detect (manifest + saved plan answers + this call's overrides).
  const plan = await detect(ws.dir, { answers: (ws as WsExtra).plan_answers });
  const ps = { ...pickService(plan, opts.service, opts.kind) };
  if (opts.start) ps.start = opts.start;
  if (opts.build_command !== undefined) ps.build = opts.build_command || undefined;
  if (opts.install_command !== undefined) ps.install = opts.install_command || undefined;
  if (opts.release_command) ps.release_command = opts.release_command;
  if (opts.kind) {
    ps.kind = opts.kind;
    if (opts.kind === "static" && !ps.static_root) ps.static_root = ps.build ? "dist" : ".";
  }
  if (opts.port) ps.port = opts.port;
  if (opts.health_path) ps.health_path = opts.health_path;
  if (opts.runtime) ps.template = opts.runtime;
  if (!opts.volume && ps.volume?.includes(":")) opts.volume = ps.volume;

  if (ps.kind !== "static" && !ps.start) {
    const qs = plan.questions.filter((q) => q.path.startsWith(`services.${ps.name}.`));
    throw new OutpostError("needs_input", "start_unknown", `Outpost can't tell how to start ${appName}${ps.stack === "dockerfile-unsupported" ? " (Dockerfile builds are not supported)" : ""}. Pass start (a command that listens on $PORT), or answer the plan's question.`, {
      resolution: "start",
      questions: qs,
      stack: ps.stack,
    });
  }

  const sub = ps.path && ps.path !== "." ? ps.path : "";
  const srcDir = sub ? safeJoin(ws.dir, sub) : ws.dir;
  if (!existsSync(srcDir)) throw needsInput("not_found", `Service path ${sub} does not exist in ${ws.name}.`);

  const kind: ServiceKind = ps.kind;
  const isPublic = opts.public ?? kind !== "worker";
  const normalized = sortObj({ service: { ...ps, evidence: undefined, env: undefined }, opts: { ...opts, public: isPublic } });
  const digest = digestDir(ws.dir, JSON.stringify(normalized));

  const live = app?.releases.find((r) => r.status === "live");
  if (app && live && live.digest === digest && !a.force && app.service_id) {
    let svc: (ServiceRec & { url: string | null }) | undefined;
    try {
      svc = ctx.services.status(app.service_id);
    } catch {
      svc = undefined;
    }
    if (svc && svc.desired === "running" && svc.status !== "crashed") {
      return { state: "live", deployment_id: app.service_id, app_id: app.id, url: svc.url, unchanged: true, release_id: live.id, digest };
    }
  }

  // Bindings (fail before building if they can't resolve).
  const dbs = bindDatabases(ctx, opts.database, appName);
  const links = resolveLinks(ctx, opts.link);
  const env = { ...opts.env, ...dbs.env, ...links };

  const server = await ensureServer(ctx, appName, ps.template, opts.volume, a.target_server, app);
  const now = ctx.now();
  if (!app) {
    app = ctx.store.put("apps", {
      id: newId("dep"),
      name: appName,
      workspace_id: ws.id,
      service_id: "",
      server_id: server.id,
      releases: [],
      options: {},
      databases: {},
      created_at: now,
      updated_at: now,
    });
  }
  const appId = app.id;

  const relId = newId("rel");
  const hostRel = join(paths(ctx.config).releases, appName, relId);
  const srvRel = serverReleaseDir(appName, relId);
  const release: ReleaseInfo = { id: relId, digest, dir: hostRel, created_at: now, stack: ps.stack, install: ps.install, build: ps.build, start: ps.start, status: "building" };
  app = ctx.store.patch("apps", appId, { workspace_id: ws.id, server_id: server.id, releases: [release, ...app.releases], options: opts as Record<string, unknown>, databases: dbs.map });

  const setRelease = (p: Partial<ReleaseInfo>) => {
    const cur = ctx.store.get("apps", appId)!;
    ctx.store.patch("apps", appId, { releases: cur.releases.map((r) => (r.id === relId ? { ...r, ...p } : r)) });
  };

  const transcript: string[] = [];
  ctx.logs.append(appId, "build", "system", `deploy ${appName} release ${relId} (${ps.stack}) on ${server.name}`);
  try {
    // Source: kept at <home>/releases/<app>/<rel>/src, then copied into the server at /srv/releases/<app>/<rel>.
    copyTree(ws.dir, join(hostRel, "src"));
    const drv = ctx.driver(server.driver);
    const inServer = drv.hostPath(server, srvRel);
    rmSync(inServer, { recursive: true, force: true });
    copyTree(join(hostRel, "src"), inServer);
    const cwd = sub ? posix.join(srvRel, sub) : srvRel;
    const buildEnv = { ...env, CI: "1" };
    if (ps.install) await step(ctx, server, appId, "install", ps.install, cwd, buildEnv, transcript);
    if (ps.build) await step(ctx, server, appId, "build", ps.build, cwd, buildEnv, transcript);
    if (ps.release_command) await step(ctx, server, appId, "release", ps.release_command, cwd, buildEnv, transcript);

    let svc: ServiceRec;
    try {
      svc = await ctx.services.start({
        server_id: server.id,
        name: appName,
        dir: cwd,
        command: kind === "static" ? "" : ps.start!,
        env,
        kind,
        port: ps.port ?? null,
        public: isPublic,
        health_path: ps.health_path ?? "/",
        wait_secs: a.wait_secs ?? opts.health_timeout_secs ?? 60,
        app_id: appId,
        release_id: relId,
        ...(kind === "static" ? { static_root: posix.join(cwd, ps.static_root ?? ".") } : {}),
      });
    } catch (e) {
      const existing = ctx.services.resolve(appName);
      const tail = existing ? ctx.logs.tail(existing.id, { kind: "runtime", tail: 40 }).map((l) => l.line) : [];
      const msg = e instanceof Error ? e.message : String(e);
      throw deployFailure(e instanceof OutpostError ? e.code : "start_failed", `${appName} did not become healthy: ${msg}`, {
        owner: "app",
        diagnosis: kind === "web" ? `The process must listen on $PORT (0.0.0.0) and answer ${ps.health_path ?? "/"} with a status below 500.` : "The process exited during start.",
        evidence: tail.length ? tail : lastLines(transcript.join("\n"), 20),
        change: "Read evidence (the app's log tail), fix the start command or code, and deploy again.",
        extra: { previous_release_kept: !!live, ...(e instanceof OutpostError && e.details ? { cause: e.details } : {}) },
      });
    }

    const cur = ctx.store.get("apps", appId)!;
    const releases = cur.releases.map((r) => (r.id === relId ? { ...r, status: "live" as const } : r.status === "live" ? { ...r, status: "superseded" as const } : r));
    // Keep the newest KEEP_RELEASES on disk (never the live one).
    const keep = releases.slice(0, KEEP_RELEASES);
    for (const r of releases.slice(KEEP_RELEASES)) {
      if (r.status === "live") {
        keep.push(r);
        continue;
      }
      rmSync(r.dir, { recursive: true, force: true });
      try {
        rmSync(drv.hostPath(server, serverReleaseDir(appName, r.id)), { recursive: true, force: true });
      } catch {
        /* server gone */
      }
    }
    ctx.store.patch("apps", appId, { service_id: svc.id, releases: keep });
    return { state: "live", deployment_id: svc.id, app_id: appId, url: ctx.services.url(svc), unchanged: false, release_id: relId, digest, stack: ps.stack, server_id: server.id };
  } catch (e) {
    const env2 = toEnvelope(e);
    setRelease({ status: "failed", error: env2.error?.message });
    if (e instanceof OutpostError) {
      e.details = { ...(e.details ?? {}), release_id: relId, app_id: appId, deployment_id: ctx.store.get("apps", appId)?.service_id || null };
      throw e;
    }
    throw deployFailure("deploy_failed", env2.error?.message ?? "deploy failed", { owner: "platform", diagnosis: "Outpost hit an internal error while deploying.", evidence: lastLines(transcript.join("\n"), 20), extra: { release_id: relId, app_id: appId } });
  }
}

/** The Deployer for ctx.deployer. Never throws: answers an envelope ({status:"ok",...} or failed/needs_input). */
export function createDeployer(getCtx: () => Ctx): Deployer {
  return {
    async deploy(args) {
      try {
        return { status: "ok", ...(await runDeploy(getCtx(), args)) };
      } catch (e) {
        return toEnvelope(e);
      }
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Tools

function def<S extends z.ZodObject>(t: ToolDef<S>): ToolDef {
  return t as unknown as ToolDef;
}

function getApp(ctx: Ctx, ref: string): AppRec {
  const app = findApp(ctx, ref);
  if (!app) throw notFound("app", ref);
  return app;
}

export const tools: ToolDef[] = [
  def({
    name: "plan",
    description:
      "Inspect a workspace and say how it would be built and run (stack, install, build, start, kind). Open questions come with options and a default; answer with answers ['services.web.start=...']. write saves the plan as outpost.toml.",
    input: z.object({
      path: z.string().describe("Workspace id or name"),
      answers: z.array(z.string()).optional().describe("<question path>=<value>, e.g. services.web.start=bun run server.ts"),
      write: z.boolean().optional(),
    }),
    async run(a, ctx) {
      const ws = resolveWorkspace(ctx, a.path) as WsExtra;
      const answers = { ...(ws.plan_answers ?? {}), ...parseAnswers(a.answers) };
      const plan = await detect(ws.dir, { answers });
      if (a.answers?.length) ctx.store.patch("workspaces", ws.id, { plan_answers: answers } as Partial<WorkspaceRec>);
      let written: string | undefined;
      if (a.write) {
        const loaded = loadManifest(ws.dir);
        const file = loaded?.file ?? "outpost.toml";
        const m = (loaded?.manifest ?? { services: {} }) as unknown as Record<string, unknown>;
        const services = { ...((m.services as Record<string, Record<string, unknown>>) ?? {}) };
        for (const s of plan.services) {
          const prev = services[s.name] ?? {};
          services[s.name] = {
            ...(s.path !== "." ? { path: s.path } : {}),
            ...(s.install ? { install: s.install } : {}),
            ...(s.build ? { build: s.build } : {}),
            ...(s.start ? { start: s.start } : {}),
            ...(s.release_command ? { release_command: s.release_command } : {}),
            kind: s.kind,
            ...(s.static_root && s.kind === "static" ? { static_root: s.static_root } : {}),
            ...(s.port ? { port: s.port } : {}),
            ...prev,
          };
        }
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(m)) if (!(v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).length === 0)) out[k] = v;
        out.services = services;
        writeFileSync(join(ws.dir, file), `# Written by outpost plan. Secrets: KEY = { secret = true }; values go to deploy/up env.\n${stringifyToml(out)}`);
        written = file;
      }
      return { workspace_id: ws.id, ...plan, ...(written ? { written } : {}) };
    },
  }),
  def({
    name: "deploy",
    description:
      "Build and run a workspace as an app with a public URL. Content-addressed: same source and options answer unchanged (force rebuilds). Saved options (env, public, databases, links...) carry over to later deploys.",
    input: deployInput,
    async run(a, ctx) {
      return runDeploy(ctx, a as Record<string, unknown>);
    },
  }),
  def({
    name: "app_list",
    description: "List deployed apps with URL and status.",
    untracked: true,
    input: z.object({}),
    async run(_a, ctx) {
      return { apps: ctx.store.all("apps").map((app) => appView(ctx, app)) };
    },
  }),
  def({
    name: "app_get",
    description: "One app: URL, status, releases, saved options (env values hidden).",
    untracked: true,
    input: z.object({ id: z.string() }),
    async run(a, ctx) {
      const app = getApp(ctx, a.id);
      const o = { ...(app.options as DeployOptions) };
      const env_keys = Object.keys(o.env ?? {});
      delete o.env;
      return { ...appView(ctx, app), releases: app.releases.map(({ dir: _d, ...r }) => r), options: o, env_keys, databases: app.databases };
    },
  }),
  def({
    name: "app_delete",
    description: "Delete an app: stop and remove its service and its releases. Its workspace and server stay.",
    destructive: true,
    input: z.object({ id: z.string(), yes: z.boolean().optional() }),
    async run(a, ctx) {
      const app = getApp(ctx, a.id);
      if (app.service_id && ctx.store.get("services", app.service_id)) await ctx.services.remove(app.service_id);
      const server = ctx.store.get("servers", app.server_id);
      for (const r of app.releases) {
        rmSync(r.dir, { recursive: true, force: true });
        if (server && server.state !== "destroyed") {
          try {
            rmSync(ctx.driver(server.driver).hostPath(server, serverReleaseDir(app.name, r.id)), { recursive: true, force: true });
          } catch {
            /* ignore */
          }
        }
      }
      rmSync(join(paths(ctx.config).releases, app.name), { recursive: true, force: true });
      ctx.store.delete("apps", app.id);
      return { deleted: app.id, name: app.name };
    },
  }),
  def({
    name: "app_rename",
    description: "Give an app a title people recognise and/or a link (extra hostname <link>.<domain>); the last three links keep working.",
    input: z.object({ id: z.string(), title: z.string().max(120).optional(), link: z.string().optional() }),
    async run(a, ctx) {
      const app = getApp(ctx, a.id);
      if (!app.service_id || !ctx.store.get("services", app.service_id)) throw needsInput("not_deployed", `${app.name} has no running service yet; deploy it first.`);
      const svc = ctx.store.get("services", app.service_id)!;
      const patch: Partial<ServiceRec> = {};
      if (a.title !== undefined) patch.title = a.title;
      if (a.link !== undefined) {
        const link = a.link.toLowerCase();
        if (!NAME_RE.test(link)) throw needsInput("invalid_link", "link must be lowercase letters, digits and hyphens.");
        const taken = ctx.store.all("services").find((s) => s.id !== svc.id && (s.name === link || (s.links ?? []).includes(link)));
        if (taken) throw needsInput("link_taken", `${link} is already used by another service.`);
        patch.links = [link, ...(svc.links ?? []).filter((l) => l !== link)].slice(0, 3);
      }
      const next = ctx.store.patch("services", svc.id, patch);
      return { id: app.id, name: app.name, title: next.title, links: next.links, url: ctx.services.url(next) };
    },
  }),
  def({
    name: "logs",
    description: "Log lines of an app or service: kind build (deploy output) or runtime (the process).",
    untracked: true,
    input: z.object({
      deployment_id: z.string().describe("App or service id, or name"),
      kind: z.enum(["build", "runtime", "job", "system", "all"]).optional(),
      tail: z.number().int().min(1).max(5000).optional(),
    }),
    async run(a, ctx) {
      const tail = a.tail ?? 200;
      const app = findApp(ctx, a.deployment_id);
      const svc = app?.service_id ? ctx.store.get("services", app.service_id) : ctx.services.resolve(a.deployment_id);
      if (!app && !svc) throw notFound("app or service", a.deployment_id);
      const kind = a.kind === "all" ? undefined : a.kind;
      let lines = [
        ...(app && (!kind || kind === "build") ? ctx.logs.tail(app.id, { kind: "build", tail }) : []),
        ...(svc ? ctx.logs.tail(svc.id, { ...(kind ? { kind } : {}), tail }) : []),
      ];
      lines = lines.sort((x, y) => x.ts.localeCompare(y.ts)).slice(-tail);
      return { deployment_id: svc?.id ?? app?.id, lines, text: lines.map((l) => `${l.ts} ${l.kind}/${l.stream} ${l.line}`).join("\n") };
    },
  }),
  def({
    name: "operation",
    description: "Wait for a long call started earlier (same as execution_get).",
    untracked: true,
    input: z.object({ id: z.string(), wait_secs: z.number().min(0).max(45).optional() }),
    async run(a, ctx) {
      const env = await awaitExecution(ctx, a.id, a.wait_secs ?? 30);
      if (env.status === "ok") {
        const { status: _s, ...rest } = env;
        return rest;
      }
      return { ...env, operation_status: env.status };
    },
  }),
  def({
    name: "file_put",
    description: "Put a file from a download URL into an app (redeploying it), a workspace or a bucket.",
    input: z.object({
      app: z.string().optional(),
      workspace_id: z.string().optional(),
      bucket: z.string().optional(),
      file: z.object({ download_url: z.string(), name: z.string().optional() }),
      path: z.string().optional().describe("Path in the workspace or key in the bucket; default the file's name"),
      deploy: z.boolean().optional(),
    }),
    async run(a, ctx) {
      const targets = [a.app, a.workspace_id, a.bucket].filter(Boolean).length;
      if (targets !== 1) throw needsInput("invalid_arguments", "Give exactly one of app, workspace_id or bucket.");
      const fallbackName = a.file.name ?? decodeURIComponent(new URL(a.file.download_url).pathname.split("/").pop() || "file");
      const path = a.path ?? fallbackName;
      const data = await fetchCapped(a.file.download_url, MAX_DOWNLOAD, ctx.config.apiBase);
      if (a.bucket) {
        if (getTool("bucket_put")) {
          const r = await callTool(ctx, "bucket_put", { id: a.bucket, key: path.replace(/^\/+/, ""), data_base64: Buffer.from(data).toString("base64") });
          return { bucket: a.bucket, key: path, bytes: data.byteLength, ...r };
        }
        const b = ctx.store.find("buckets", a.bucket);
        if (!b) throw notFound("bucket", a.bucket);
        const full = safeJoin(b.dir, path);
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, data);
        return { bucket: b.id, key: path, bytes: data.byteLength };
      }
      let ws: WorkspaceRec;
      let deploy = a.deploy ?? false;
      let deployName: string | undefined;
      if (a.app) {
        const app = getApp(ctx, a.app);
        const w = ctx.store.get("workspaces", app.workspace_id);
        if (w) ws = w;
        else {
          // Workspace gone: recreate it from the live release.
          ws = createWorkspace(ctx, app.name, { from_app: app.id, deploy_name: app.name });
          const src = liveSourceDir(app);
          if (src && existsSync(src)) copyTree(src, ws.dir, () => false);
          ctx.store.patch("apps", app.id, { workspace_id: ws.id });
        }
        deploy = a.deploy ?? true;
        deployName = app.name;
      } else ws = getWorkspace(ctx, a.workspace_id!);
      const full = safeJoin(ws.dir, path);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, data);
      ctx.store.patch("workspaces", ws.id, {});
      const out: Record<string, unknown> = { workspace_id: ws.id, path, bytes: data.byteLength };
      if (deploy) out.deploy = await ctx.deployer.deploy({ path: ws.id, ...(deployName ? { name: deployName } : {}) });
      return out;
    },
  }),
];
