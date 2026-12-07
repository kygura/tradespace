import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { paths } from "../core/config.ts";
import type { Ctx, ToolDef } from "../core/context.ts";
import { NAME_RE, newId, newSecret } from "../core/ids.ts";
import { fail, needsInput, notFound } from "../core/result.ts";
import type { DatabaseRec, Engine } from "../core/types.ts";

/**
 * Databases. "sqlite" (Outpost addition) is a file at <home>/databases/<name>/db.sqlite. postgres, mysql, redis and
 * mongodb each run as one docker container (`outpost-db-<name>`, restart unless-stopped) publishing its port on
 * 127.0.0.1 only, data bind-mounted from <home>/databases/<name>. The docker CLI runs on the host (databases are not
 * inside a server), through `dockerDeps`, which tests replace.
 */

export const ENGINES = ["sqlite", "postgres", "mysql", "redis", "mongodb"] as const;

export interface DockerEngineSpec {
  image: string;
  port: number;
  dataPath: string;
  env(name: string, password: string): Record<string, string>;
  cmd(password: string): string[];
  url(name: string, password: string, hostPort: number): string;
}

const USER = "outpost";

export const DOCKER_ENGINES: Record<Exclude<Engine, "sqlite">, DockerEngineSpec> = {
  postgres: {
    image: "postgres:16-alpine",
    port: 5432,
    dataPath: "/var/lib/postgresql/data",
    env: (name, pw) => ({ POSTGRES_USER: USER, POSTGRES_PASSWORD: pw, POSTGRES_DB: dbIdent(name) }),
    cmd: () => [],
    url: (name, pw, p) => `postgres://${USER}:${pw}@127.0.0.1:${p}/${dbIdent(name)}`,
  },
  mysql: {
    image: "mysql:8.4",
    port: 3306,
    dataPath: "/var/lib/mysql",
    env: (name, pw) => ({ MYSQL_ROOT_PASSWORD: pw, MYSQL_DATABASE: dbIdent(name), MYSQL_USER: USER, MYSQL_PASSWORD: pw }),
    cmd: () => [],
    url: (name, pw, p) => `mysql://${USER}:${pw}@127.0.0.1:${p}/${dbIdent(name)}`,
  },
  redis: {
    image: "redis:7-alpine",
    port: 6379,
    dataPath: "/data",
    env: () => ({}),
    cmd: (pw) => ["redis-server", "--requirepass", pw, "--appendonly", "yes"],
    url: (_n, pw, p) => `redis://default:${pw}@127.0.0.1:${p}/0`,
  },
  mongodb: {
    image: "mongo:7",
    port: 27017,
    dataPath: "/data/db",
    env: (_n, pw) => ({ MONGO_INITDB_ROOT_USERNAME: USER, MONGO_INITDB_ROOT_PASSWORD: pw }),
    cmd: () => [],
    url: (name, pw, p) => `mongodb://${USER}:${pw}@127.0.0.1:${p}/${dbIdent(name)}?authSource=admin`,
  },
};

/** Database names allow hyphens; SQL identifiers are easier with underscores. */
function dbIdent(name: string): string {
  return name.replace(/-/g, "_");
}

export function containerName(name: string): string {
  return `outpost-db-${name}`;
}

/** Pure: the `docker run` argv for a database container. */
export function dockerRunArgv(o: { engine: Exclude<Engine, "sqlite">; name: string; password: string; hostPort: number; dataDir: string; memory?: string }): string[] {
  const spec = DOCKER_ENGINES[o.engine];
  const argv = ["docker", "run", "-d", "--name", containerName(o.name), "--restart", "unless-stopped", "-p", `127.0.0.1:${o.hostPort}:${spec.port}`, "-v", `${o.dataDir}:${spec.dataPath}`, "--label", "outpost.database=" + o.name];
  if (o.memory) argv.push("--memory", o.memory);
  for (const [k, v] of Object.entries(spec.env(o.name, o.password))) argv.push("-e", `${k}=${v}`);
  argv.push(spec.image, ...spec.cmd(o.password));
  return argv;
}

export function dockerRmArgv(name: string): string[] {
  return ["docker", "rm", "-f", containerName(name)];
}

/** Map an Ample size slug (s-1vcpu-1gb) to a docker memory limit; unknown sizes set none. */
export function sizeToMemory(size: string): string | undefined {
  const m = /-(\d+)gb$/.exec(size);
  return m ? `${m[1]}g` : undefined;
}

export interface DockerDeps {
  /** Path of the docker CLI, or null when it isn't installed. */
  which(): string | null;
  run(argv: string[]): Promise<{ code: number; stdout: string; stderr: string }>;
}

/** Replaceable in tests. */
export const dockerDeps: DockerDeps = {
  which: () => Bun.which("docker"),
  async run(argv) {
    const p = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { code, stdout, stderr };
  },
};

function view(db: DatabaseRec, ctx: Ctx) {
  const bound = boundBy(ctx, db);
  return {
    id: db.id,
    name: db.name,
    engine: db.engine,
    url: db.url,
    ...(db.engine === "sqlite" ? { file_url: `file:${db.location}`, path: db.location } : { container: db.location }),
    size: db.size,
    state: db.state,
    bound_to: bound,
    ...(db.error ? { error: db.error } : {}),
    created_at: db.created_at,
    updated_at: db.updated_at,
  };
}

/** Services (ids) that use a database: by apps' databases maps, by env values holding its url, or by bound_to. */
export function boundBy(ctx: Ctx, db: DatabaseRec): string[] {
  const out = new Set<string>();
  const urls = [db.url, db.engine === "sqlite" ? `file:${db.location}` : null, db.engine === "sqlite" ? db.location : null].filter(Boolean) as string[];
  for (const app of ctx.store.all("apps")) {
    if (Object.values(app.databases ?? {}).some((v) => v === db.id || v === db.name)) out.add(app.service_id || app.id);
  }
  for (const svc of ctx.store.all("services")) {
    if (Object.values(svc.env ?? {}).some((v) => typeof v === "string" && urls.some((u) => v.includes(u)))) out.add(svc.id);
  }
  for (const s of db.bound_to ?? []) if (ctx.store.get("services", s) || ctx.store.get("apps", s)) out.add(s);
  return [...out];
}

function mustDb(ctx: Ctx, ref: string): DatabaseRec {
  const d = ctx.store.find("databases", ref);
  if (!d) throw notFound("database", ref);
  return d;
}

const def = <S extends z.ZodObject>(t: ToolDef<S>): ToolDef => t as unknown as ToolDef;
const idArg = { id: z.string().min(1).describe("Database ID or name") };

export const tools: ToolDef[] = [
  def({
    name: "database_create",
    description:
      "Create a database. engine sqlite (a file; the default when docker is missing), or postgres, mysql, redis, mongodb (one docker container each, on 127.0.0.1). Bind it with deploy's database[] (DATABASE_URL=<name>). Same name and engine again returns the existing one.",
    input: z.object({
      name: z.string().regex(NAME_RE).describe("Database name (lowercase letters, digits, hyphens)"),
      engine: z.enum(ENGINES).optional().describe("sqlite, postgres, mysql, redis or mongodb (default postgres with docker, sqlite without)"),
      size: z.string().default("s-1vcpu-1gb").describe("Instance size; for docker engines the GB part becomes a memory limit"),
      region: z.string().optional().describe("Accepted for Ample compatibility; ignored"),
    }),
    async run(a, ctx) {
      const hasDocker = !!dockerDeps.which();
      const engine: Engine = a.engine ?? (hasDocker ? "postgres" : "sqlite");
      const existing = ctx.store.all("databases").find((d) => d.name === a.name);
      if (existing) {
        if (existing.engine !== engine) throw needsInput("name_taken", `Database ${a.name} already exists with engine ${existing.engine}. Pick another name or delete it first.`);
        return { created: false, database: view(existing, ctx) };
      }
      const dir = join(paths(ctx.config).databases, a.name);
      const id = newId("db");
      const now = ctx.now();

      if (engine === "sqlite") {
        mkdirSync(dir, { recursive: true });
        const file = join(dir, "db.sqlite");
        const conn = new Database(file, { create: true });
        conn.exec("PRAGMA journal_mode = WAL;");
        conn.close();
        const rec: DatabaseRec = { id, name: a.name, engine, url: `sqlite://${file}`, location: file, size: a.size, state: "ready", bound_to: [], created_at: now, updated_at: now };
        ctx.store.put("databases", rec);
        return { created: true, database: view(rec, ctx), note: "SQLite file; DATABASE_URL is sqlite://<path>, and file:<path> works for libsql/drizzle clients." };
      }

      if (!hasDocker) {
        throw needsInput("docker_missing", `Engine ${engine} runs in docker, and docker isn't installed on this host. Use engine "sqlite", or install docker (https://docs.docker.com/engine/install/) and call again.`, {
          suggestions: ["engine: sqlite", "install docker"],
        });
      }
      mkdirSync(dir, { recursive: true });
      const password = newSecret(18).replace(/[^A-Za-z0-9]/g, "x");
      const hostPort = ctx.services.allocatePort(id);
      const spec = DOCKER_ENGINES[engine];
      const rec: DatabaseRec = { id, name: a.name, engine, url: spec.url(a.name, password, hostPort), location: containerName(a.name), size: a.size, state: "provisioning", bound_to: [], created_at: now, updated_at: now };
      ctx.store.put("databases", rec);
      // A stale container with the same name (from an earlier store) would block the run.
      await dockerDeps.run(dockerRmArgv(a.name)).catch(() => null);
      const r = await dockerDeps.run(dockerRunArgv({ engine, name: a.name, password, hostPort, dataDir: dir, memory: sizeToMemory(a.size) }));
      if (r.code !== 0) {
        const err = (r.stderr || r.stdout).trim().slice(-2000);
        ctx.store.patch("databases", id, { state: "failed", error: err });
        throw fail("docker_run_failed", `docker run for ${engine} failed: ${err}`, { database_id: id });
      }
      const done = ctx.store.patch("databases", id, { state: "ready" });
      return { created: true, database: view(done, ctx), note: `Container ${rec.location} listens on 127.0.0.1:${hostPort}; it may take a few seconds to accept connections on first start.` };
    },
  }),
  def({
    name: "database_get",
    description: "Get database details (url, engine, state, bound services)",
    input: z.object(idArg),
    untracked: true,
    async run(a, ctx) {
      return { database: view(mustDb(ctx, a.id), ctx) };
    },
  }),
  def({
    name: "database_list",
    description: "List databases",
    input: z.object({}),
    untracked: true,
    async run(_a, ctx) {
      return { databases: ctx.store.all("databases").map((d) => view(d, ctx)), docker_available: !!dockerDeps.which() };
    },
  }),
  def({
    name: "database_delete",
    description: "Delete a database and its data. Refused while a service or app binds it",
    destructive: true,
    input: z.object({ ...idArg, yes: z.boolean().default(false).describe("Confirm deleting the database and its data") }),
    async run(a, ctx) {
      const db = mustDb(ctx, a.id);
      const bound = boundBy(ctx, db);
      if (bound.length) {
        throw needsInput("database_bound", `Database ${db.name} is bound to ${bound.join(", ")}. Remove the binding (redeploy without it, or delete the app) first.`, { bound_to: bound });
      }
      if (!a.yes) throw needsInput("confirmation_required", `Deleting database ${db.name} destroys its data. Call again with yes: true.`);
      if (db.engine !== "sqlite" && dockerDeps.which()) {
        const r = await dockerDeps.run(dockerRmArgv(db.name));
        if (r.code !== 0 && !/No such container/i.test(r.stderr)) throw fail("docker_rm_failed", `docker rm failed: ${r.stderr.trim()}`);
      }
      const dir = join(paths(ctx.config).databases, db.name);
      if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
      ctx.store.delete("databases", db.id);
      return { deleted: true, id: db.id, name: db.name };
    },
  }),
];
