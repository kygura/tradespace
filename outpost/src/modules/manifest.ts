import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { paths } from "../core/config.ts";
import type { Ctx, ToolDef } from "../core/context.ts";
import { NAME_RE } from "../core/ids.ts";
import { needsInput, OutpostError, toEnvelope } from "../core/result.ts";
import { callTool, getTool } from "./registry.ts";
import { findApp, resolveWorkspace } from "./workspaces.ts";

// ---------------------------------------------------------------------------------------------------------------
// Types

export type EnvValue = string | number | boolean | { secret: true } | { database: string } | { link: string };

export interface ManifestService {
  /** Subdirectory holding this service (monorepos). Default the root. */
  path?: string;
  install?: string;
  build?: string;
  start?: string;
  release_command?: string;
  kind?: "web" | "worker" | "static";
  port?: number;
  public?: boolean;
  health_path?: string;
  static_root?: string;
  runtime?: string;
  /** "name:/mount" or a volume name declared under [volumes]. */
  volume?: string;
  env?: Record<string, EnvValue>;
}

export interface Manifest {
  name?: string;
  services: Record<string, ManifestService>;
  databases: Record<string, { engine?: string; size?: string }>;
  volumes: Record<string, { mount: string; service?: string }>;
  buckets: Record<string, { service?: string; public?: boolean; quota_mb?: number }>;
  jobs: Record<
    string,
    { service: string; schedule?: string; every?: string; timezone?: string; command?: string; request?: string; retries?: number; timeout?: string | number }
  >;
}

export const MANIFEST_FILES = ["outpost.toml", "ample.toml"] as const;

// ---------------------------------------------------------------------------------------------------------------
// TOML

/** Parse TOML with Bun's built-in parser, or the small fallback below for runtimes without it. */
export function parseToml(src: string): Record<string, unknown> {
  const B = (globalThis as { Bun?: { TOML?: { parse(s: string): unknown } } }).Bun;
  if (B?.TOML?.parse) return B.TOML.parse(src) as Record<string, unknown>;
  return miniToml(src);
}

/** Minimal TOML: tables, dotted/array tables, dotted keys, strings, numbers, bools, arrays, inline tables. */
export function miniToml(src: string): Record<string, unknown> {
  const root: Record<string, unknown> = {};
  let cur = root;
  let i = 0;
  const err = (m: string): never => {
    const line = src.slice(0, i).split("\n").length;
    throw new Error(`TOML line ${line}: ${m}`);
  };
  const ws = () => {
    for (;;) {
      while (i < src.length && (src[i] === " " || src[i] === "\t")) i++;
      if (src[i] === "#") while (i < src.length && src[i] !== "\n") i++;
      else return;
    }
  };
  const wsnl = () => {
    for (;;) {
      ws();
      if (src[i] === "\n" || src[i] === "\r") i++;
      else return;
    }
  };
  const key = (): string[] => {
    const parts: string[] = [];
    for (;;) {
      ws();
      if (src[i] === '"' || src[i] === "'") parts.push(str());
      else {
        const m = /^[A-Za-z0-9_-]+/.exec(src.slice(i));
        if (!m) err("expected a key");
        parts.push(m![0]);
        i += m![0].length;
      }
      ws();
      if (src[i] === ".") i++;
      else return parts;
    }
  };
  const str = (): string => {
    const q = src[i]!;
    const triple = src.startsWith(q.repeat(3), i);
    if (triple) {
      i += 3;
      if (src[i] === "\n") i++;
      const end = src.indexOf(q.repeat(3), i);
      if (end < 0) err("unterminated string");
      const raw = src.slice(i, end);
      i = end + 3;
      return q === '"' ? unescape(raw) : raw;
    }
    i++;
    let out = "";
    while (i < src.length && src[i] !== q) {
      if (src[i] === "\n") err("newline in string");
      if (q === '"' && src[i] === "\\") {
        out += src.slice(i, i + 2);
        i += 2;
        if (out.endsWith("\\u")) {
          out += src.slice(i, i + 4);
          i += 4;
        }
        continue;
      }
      out += src[i++];
    }
    i++;
    return q === '"' ? unescape(out) : out;
  };
  const unescape = (s: string) =>
    s.replace(/\\(u[0-9a-fA-F]{4}|.)/g, (_, c: string) =>
      c.length === 5 ? String.fromCharCode(parseInt(c.slice(1), 16)) : ({ n: "\n", t: "\t", r: "\r", '"': '"', "\\": "\\" } as Record<string, string>)[c] ?? c,
    );
  const value = (): unknown => {
    ws();
    const c = src[i];
    if (c === '"' || c === "'") return str();
    if (c === "[") {
      i++;
      const arr: unknown[] = [];
      for (;;) {
        wsnl();
        if (src[i] === "]") {
          i++;
          return arr;
        }
        arr.push(value());
        wsnl();
        if (src[i] === ",") i++;
      }
    }
    if (c === "{") {
      i++;
      const obj: Record<string, unknown> = {};
      ws();
      if (src[i] === "}") {
        i++;
        return obj;
      }
      for (;;) {
        const k = key();
        if (src[i] !== "=") err("expected =");
        i++;
        setPath(obj, k, value());
        ws();
        if (src[i] === ",") i++;
        else if (src[i] === "}") {
          i++;
          return obj;
        } else err("expected , or }");
      }
    }
    const m = /^[^\s,\]}#]+/.exec(src.slice(i));
    if (!m) err("expected a value");
    i += m![0].length;
    const t = m![0];
    if (t === "true") return true;
    if (t === "false") return false;
    const n = Number(t.replace(/_/g, ""));
    if (!Number.isNaN(n)) return n;
    return t; // dates and the like stay strings
  };
  const setPath = (obj: Record<string, unknown>, k: string[], v: unknown) => {
    let o = obj;
    for (const p of k.slice(0, -1)) {
      if (typeof o[p] !== "object" || o[p] === null) o[p] = {};
      o = o[p] as Record<string, unknown>;
    }
    o[k[k.length - 1]!] = v;
  };
  const table = (k: string[], isArray: boolean) => {
    let o = root;
    k.forEach((p, idx) => {
      const last = idx === k.length - 1;
      if (last && isArray) {
        if (!Array.isArray(o[p])) o[p] = [];
        const t = {};
        (o[p] as unknown[]).push(t);
        o = t;
        return;
      }
      let next = o[p];
      if (Array.isArray(next)) next = next[next.length - 1];
      if (typeof next !== "object" || next === null) {
        next = {};
        o[p] = next;
      }
      o = next as Record<string, unknown>;
    });
    cur = o;
  };
  while (i < src.length) {
    wsnl();
    if (i >= src.length) break;
    if (src[i] === "[") {
      const arr = src[i + 1] === "[";
      i += arr ? 2 : 1;
      const k = key();
      if (src[i] !== "]") err("expected ]");
      i += arr ? 2 : 1;
    table(k, arr);
    } else {
      const k = key();
      if (src[i] !== "=") err("expected =");
      i++;
      setPath(cur, k, value());
    }
    ws();
    if (i < src.length && src[i] !== "\n" && src[i] !== "\r") err("expected end of line");
  }
  return root;
}

const bare = (k: string) => (/^[A-Za-z0-9_-]+$/.test(k) ? k : JSON.stringify(k));
function tomlValue(v: unknown): string {
  if (typeof v === "string") return JSON.stringify(v);
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (Array.isArray(v)) return `[${v.map(tomlValue).join(", ")}]`;
  if (v && typeof v === "object") return `{ ${Object.entries(v).filter(([, x]) => x !== undefined).map(([k, x]) => `${bare(k)} = ${tomlValue(x)}`).join(", ")} }`;
  return '""';
}

/** Serialize: scalars first, then sub-tables. Objects under `env` are written inline. */
export function stringifyToml(obj: Record<string, unknown>, prefix: string[] = []): string {
  const lines: string[] = [];
  const tables: [string, Record<string, unknown>][] = [];
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    const inlineObj = prefix[prefix.length - 1] === "env";
    if (v && typeof v === "object" && !Array.isArray(v) && !inlineObj) tables.push([k, v as Record<string, unknown>]);
    else lines.push(`${bare(k)} = ${tomlValue(v)}`);
  }
  let out = "";
  if (lines.length) out += (prefix.length ? `[${prefix.map(bare).join(".")}]\n` : "") + lines.join("\n") + "\n\n";
  for (const [k, v] of tables) out += stringifyToml(v, [...prefix, k]);
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Loading

const envValue = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.object({ secret: z.literal(true) }),
  z.object({ database: z.string() }),
  z.object({ link: z.string() }),
]);
const serviceSchema = z.looseObject({
  path: z.string().optional(),
  root: z.string().optional(),
  install: z.string().optional(),
  build: z.string().optional(),
  start: z.string().optional(),
  release_command: z.string().optional(),
  kind: z.enum(["web", "worker", "static"]).optional(),
  port: z.number().int().optional(),
  public: z.boolean().optional(),
  health_path: z.string().optional(),
  static_root: z.string().optional(),
  runtime: z.string().optional(),
  volume: z.string().optional(),
  env: z.record(z.string(), envValue).optional(),
});
const manifestSchema = z.looseObject({
  name: z.string().optional(),
  services: z.record(z.string(), serviceSchema).default({}),
  databases: z.record(z.string(), z.looseObject({ engine: z.string().optional(), size: z.string().optional() })).default({}),
  volumes: z.record(z.string(), z.looseObject({ mount: z.string(), service: z.string().optional() })).default({}),
  buckets: z.record(z.string(), z.looseObject({ service: z.string().optional(), public: z.boolean().optional(), quota_mb: z.number().optional() })).default({}),
  jobs: z
    .record(
      z.string(),
      z.looseObject({
        service: z.string(),
        schedule: z.string().optional(),
        every: z.string().optional(),
        timezone: z.string().optional(),
        command: z.string().optional(),
        request: z.string().optional(),
        retries: z.number().optional(),
        timeout: z.union([z.string(), z.number()]).optional(),
      }),
    )
    .default({}),
});

export function parseManifest(src: string, file = "outpost.toml"): Manifest {
  let raw: unknown;
  try {
    raw = parseToml(src);
  } catch (e) {
    throw needsInput("invalid_manifest", `${file}: ${(e as Error).message}`);
  }
  const r = manifestSchema.safeParse(raw);
  if (!r.success) throw needsInput("invalid_manifest", `${file}: ${z.prettifyError(r.error)}`);
  const m = r.data as unknown as Manifest;
  for (const [name, s] of Object.entries(m.services)) {
    const root = (s as { root?: string }).root;
    if (!s.path && root) s.path = root;
    if (s.path && (s.path.startsWith("/") || s.path.split("/").includes(".."))) throw needsInput("invalid_manifest", `${file}: services.${name}.path must stay inside the project.`);
  }
  return m;
}

/** Read outpost.toml (preferred) or ample.toml from dir. */
export function loadManifest(dir: string): { file: string; manifest: Manifest } | null {
  for (const f of MANIFEST_FILES) {
    const p = join(dir, f);
    if (existsSync(p)) return { file: f, manifest: parseManifest(readFileSync(p, "utf8"), f) };
  }
  return null;
}

// ---------------------------------------------------------------------------------------------------------------
// up

type Status = "created" | "unchanged" | "updated" | "failed" | "needs_input" | "skipped" | "would_create" | "would_apply";
interface ResourceResult {
  kind: "database" | "volume" | "service" | "bucket" | "job";
  name: string;
  status: Status;
  [k: string]: unknown;
}

/** Order services so link targets deploy first. */
export function serviceOrder(m: Manifest): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const visit = (n: string, stack: string[]) => {
    if (seen.has(n) || !m.services[n]) return;
    if (stack.includes(n)) throw needsInput("invalid_manifest", `Services link in a cycle: ${[...stack, n].join(" → ")}`);
    for (const v of Object.values(m.services[n]!.env ?? {})) if (v && typeof v === "object" && "link" in v) visit(v.link, [...stack, n]);
    seen.add(n);
    out.push(n);
  };
  for (const n of Object.keys(m.services)) visit(n, []);
  return out;
}

export function parseKV(list: string[] | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const e of list ?? []) {
    const i = e.indexOf("=");
    if (i <= 0) throw needsInput("invalid_env", `"${e}" is not KEY=value.`);
    out[e.slice(0, i)] = e.slice(i + 1);
  }
  return out;
}

/** App name for a manifest service: the project name for a lone service, <project>-<service> otherwise. */
export function appNameFor(project: string, m: Manifest, svc: string): string {
  return Object.keys(m.services).length <= 1 ? project : `${project}-${svc}`.slice(0, 63);
}

function def<S extends z.ZodObject>(t: ToolDef<S>): ToolDef {
  return t as unknown as ToolDef;
}

export const tools: ToolDef[] = [
  def({
    name: "up",
    description:
      "Apply a project's outpost.toml / ample.toml: databases, volumes, services (deployed, link targets first), buckets, jobs. Idempotent and never destructive. Secrets come from env (KEY=value).",
    input: z.object({
      path: z.string().describe("Workspace id or name, or an absolute directory on the daemon's host"),
      env: z.array(z.string()).optional().describe("KEY=value for secrets the manifest declares"),
      dry_run: z.boolean().optional(),
      force: z.boolean().optional(),
    }),
    async run(a, ctx) {
      const ws = resolveWorkspace(ctx, a.path);
      const loaded = loadManifest(ws.dir);
      if (!loaded) throw needsInput("no_manifest", `No outpost.toml or ample.toml in ${ws.name}. Run plan with write to create one.`);
      const m = loaded.manifest;
      const project = (m.name && NAME_RE.test(m.name) ? m.name : null) ?? ws.deploy_name ?? ws.name;
      const given = parseKV(a.env);
      const order = serviceOrder(m);
      const appNames = Object.fromEntries(order.map((s) => [s, appNameFor(project, m, s)]));

      // Secrets: from env[], or kept from the app's previous deploy.
      const missing: string[] = [];
      for (const s of order) {
        const saved = (findApp(ctx, appNames[s]!)?.options.env ?? {}) as Record<string, string>;
        for (const [k, v] of Object.entries(m.services[s]!.env ?? {})) {
          if (v && typeof v === "object" && "secret" in v && given[k] === undefined && saved[k] === undefined) missing.push(`${s}.${k}`);
        }
      }
      if (missing.length && !a.dry_run) {
        throw needsInput("missing_secrets", `Pass these secrets with env (KEY=value): ${[...new Set(missing.map((x) => x.split(".")[1]))].join(", ")}.`, {
          needs_input: missing,
          resolution: "env",
        });
      }

      const results: ResourceResult[] = [];
      const record = (r: ResourceResult) => results.push(r);
      const tryStep = async (r: { kind: ResourceResult["kind"]; name: string; [k: string]: unknown }, fn: () => Promise<Status | { status: Status; [k: string]: unknown }>) => {
        try {
          const out = await fn();
          record(typeof out === "string" ? { ...r, status: out } : { ...r, ...out });
        } catch (e) {
          const env = toEnvelope(e);
          record({ ...r, status: e instanceof OutpostError && e.status === "needs_input" ? "needs_input" : "failed", error: env.error });
        }
      };

      // 1. databases
      for (const [name, d] of Object.entries(m.databases)) {
        await tryStep({ kind: "database", name }, async () => {
          if (ctx.store.find("databases", name)) return "unchanged";
          if (a.dry_run) return "would_create";
          if (!getTool("database_create")) throw new Error("database_create is not available");
          await callTool(ctx, "database_create", { name, ...(d.engine ? { engine: d.engine } : {}), ...(d.size ? { size: d.size } : {}) });
          return "created";
        });
      }
      // 2. volumes (data dirs under <home>/volumes; mounted when their service's server is created)
      for (const [name, v] of Object.entries(m.volumes)) {
        await tryStep({ kind: "volume", name, mount: v.mount }, async () => {
          const dir = join(paths(ctx.config).volumes, name);
          if (existsSync(dir)) return "unchanged";
          if (a.dry_run) return "would_create";
          mkdirSync(dir, { recursive: true });
          return "created";
        });
      }
      // 3. services
      const failedSvcs = new Set<string>();
      for (const s of order) {
        const ms = m.services[s]!;
        const appName = appNames[s]!;
        await tryStep({ kind: "service", name: s, app: appName }, async () => {
          const env: Record<string, string> = {};
          const database: string[] = [];
          for (const [k, v] of Object.entries(ms.env ?? {})) {
            if (typeof v !== "object") env[k] = String(v);
            else if ("secret" in v) {
              if (given[k] !== undefined) env[k] = given[k]!;
            } else if ("database" in v) database.push(`${k}=${v.database}`);
            else if ("link" in v) {
              if (failedSvcs.has(v.link)) throw needsInput("link_failed", `Its link target ${v.link} did not deploy.`);
              if (!a.dry_run) {
                const target = appNames[v.link] ?? v.link;
                const svc = ctx.services.resolve(target);
                const url = svc ? ctx.services.url(svc) : null;
                if (!url) throw needsInput("link_unresolved", `Link ${k} → ${v.link}: no public URL for ${target}.`);
                env[k] = url;
              }
            }
          }
          let volume = ms.volume;
          if (volume && !volume.includes(":") && m.volumes[volume]) volume = `${volume}:${m.volumes[volume]!.mount}`;
          if (!volume) {
            const vols = Object.entries(m.volumes).filter(([, v]) => v.service === s || (!v.service && order.length === 1));
            if (vols[0]) volume = `${vols[0][0]}:${vols[0][1].mount}`;
          }
          const existed = !!findApp(ctx, appName);
          if (a.dry_run) return existed ? "would_apply" : "would_create";
          const r = await ctx.deployer.deploy({
            path: ws.id,
            service_or_path: s,
            name: appName,
            env: Object.entries(env).map(([k, v]) => `${k}=${v}`),
            ...(database.length ? { database } : {}),
            ...(volume ? { volume } : {}),
            ...(a.force ? { force: true } : {}),
          });
          if (r.status !== "ok") {
            failedSvcs.add(s);
            return { status: r.status === "needs_input" ? "needs_input" : "failed", error: r.error };
          }
          return { status: r.unchanged ? "unchanged" : existed ? "updated" : "created", deployment_id: r.deployment_id, url: r.url };
        });
      }
      // 4. buckets
      for (const [name, b] of Object.entries(m.buckets)) {
        await tryStep({ kind: "bucket", name }, async () => {
          if (ctx.store.find("buckets", name)) return "unchanged";
          if (a.dry_run) return "would_create";
          if (!getTool("bucket_create")) throw new Error("bucket_create is not available");
          await callTool(ctx, "bucket_create", { name, ...(b.quota_mb ? { quota_mb: b.quota_mb } : {}) });
          return "created";
        });
      }
      // 5. jobs
      for (const [name, j] of Object.entries(m.jobs)) {
        await tryStep({ kind: "job", name }, async () => {
          if (failedSvcs.has(j.service)) throw needsInput("service_failed", `Its service ${j.service} did not deploy.`);
          const service = appNames[j.service] ?? j.service;
          const prior = ctx.store.find("jobs", name);
          if (a.dry_run) return prior ? "would_apply" : "would_create";
          if (!getTool("job_create")) throw new Error("job_create is not available");
          const before = prior ? JSON.stringify({ ...prior, updated_at: "", next_run_at: "" }) : null;
          const args: Record<string, unknown> = { name, service };
          for (const k of ["schedule", "every", "timezone", "command", "request", "retries", "timeout"] as const) if (j[k] !== undefined) args[k] = j[k];
          await callTool(ctx, "job_create", args);
          const after = ctx.store.find("jobs", name);
          if (!prior) return "created";
          return after && JSON.stringify({ ...after, updated_at: "", next_run_at: "" }) === before ? "unchanged" : "updated";
        });
      }

      const anyFailed = results.some((r) => r.status === "failed");
      const anyInput = results.some((r) => r.status === "needs_input");
      const summary = { workspace_id: ws.id, manifest: loaded.file, dry_run: !!a.dry_run, resources: results, ...(missing.length ? { needs_input: missing } : {}) };
      if (anyFailed) throw new OutpostError("failed", "up_failed", `Some resources failed: ${results.filter((r) => r.status === "failed").map((r) => `${r.kind} ${r.name}`).join(", ")}.`, summary);
      if (anyInput) throw needsInput("up_needs_input", "Some resources need input; see details.resources.", summary);
      return summary;
    },
  }),
];
