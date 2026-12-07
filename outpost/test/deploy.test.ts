import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/core/config.ts";
import type { Ctx, Driver, ExecResult, LogEntry, Logs, Services, StartServiceInput, ToolDef } from "../src/core/context.ts";
import { dispatch } from "../src/core/dispatch.ts";
import { newId, newSecret } from "../src/core/ids.ts";
import { notFound } from "../src/core/result.ts";
import { Store } from "../src/core/store.ts";
import type { ServerRec, ServiceRec } from "../src/core/types.ts";
import { createDeployer, tools as deployTools } from "../src/modules/deploy.ts";
import { detect } from "../src/modules/detect.ts";
import { miniToml, parseManifest, tools as manifestTools } from "../src/modules/manifest.ts";
import { setRegistry } from "../src/modules/registry.ts";
import { handleUpload, tools as uploadTools } from "../src/modules/uploads.ts";
import { tools as wsTools } from "../src/modules/workspaces.ts";

let home: string;
let ctx: Ctx;
let toolMap: Map<string, ToolDef>;
const starts: StartServiceInput[] = [];

function fakeDriver(): Driver {
  const hostPath = (s: ServerRec, p: string) => join(s.root, p);
  return {
    kind: "local",
    async create(s) {
      mkdirSync(s.root, { recursive: true });
    },
    async destroy(s) {
      rmSync(s.root, { recursive: true, force: true });
    },
    hostPath,
    async exec(s, command, opts = {}): Promise<ExecResult> {
      const t0 = Date.now();
      const p = Bun.spawn(typeof command === "string" ? ["sh", "-c", command] : command, {
        cwd: hostPath(s, opts.cwd ?? "/"),
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...(opts.env ?? {}) },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
      return { exit_code: code, signal: null, stdout, stderr, timed_out: false, duration_ms: Date.now() - t0 };
    },
    spawn() {
      throw new Error("not used");
    },
  };
}

function fakeLogs(): Logs {
  const m = new Map<string, LogEntry[]>();
  return {
    append(id, kind, stream, line) {
      const a = m.get(id) ?? [];
      a.push({ ts: new Date().toISOString(), kind, stream, line });
      m.set(id, a);
    },
    tail(id, o = {}) {
      return (m.get(id) ?? []).filter((e) => !o.kind || e.kind === o.kind).slice(-(o.tail ?? 100));
    },
    subscribe() {
      return () => {};
    },
  };
}

function fakeServices(getCtx: () => Ctx): Services {
  const url = (s: ServiceRec) => (s.public ? `http://localhost:8080/s/${s.name}/` : null);
  const resolve = (ref: string) => getCtx().store.all("services").find((s) => s.id === ref || s.name === ref || s.links.includes(ref));
  return {
    async start(input) {
      starts.push(input);
      const c = getCtx();
      if (input.command.includes("CRASH")) throw new Error("exited with code 1");
      const prior = c.store.all("services").find((s) => s.server_id === input.server_id && s.name === input.name);
      const now = c.now();
      const rec: ServiceRec = {
        id: prior?.id ?? newId("dep"),
        name: input.name,
        links: prior?.links ?? [],
        server_id: input.server_id,
        kind: input.kind ?? "web",
        dir: input.dir,
        command: input.command,
        env: input.env ?? {},
        port: input.port ?? 20000,
        public: input.public ?? false,
        health_path: input.health_path ?? "/",
        desired: "running",
        status: "running",
        pid: 1,
        restarts: 0,
        last_exit: null,
        started_at: now,
        app_id: input.app_id,
        release_id: input.release_id,
        static_root: input.static_root,
        job_token: prior?.job_token ?? newSecret(),
        created_at: prior?.created_at ?? now,
        updated_at: now,
      };
      c.store.put("services", rec);
      return rec;
    },
    async restart(id) {
      return getCtx().store.get("services", id)!;
    },
    async stop(id) {
      return getCtx().store.patch("services", id, { desired: "stopped", status: "stopped" });
    },
    async remove(id) {
      getCtx().store.delete("services", id);
    },
    status(id) {
      const s = getCtx().store.get("services", id);
      if (!s) throw notFound("service", id);
      return { ...s, url: url(s), uptime_secs: 1 };
    },
    async restoreAll() {},
    url,
    envFor: (s) => s.env,
    resolve,
    allocatePort: () => 20000,
    async shutdown() {},
  };
}

async function call(name: string, args: Record<string, unknown>) {
  return dispatch(ctx, toolMap, name, args) as Promise<Record<string, any>>;
}

function mkWsFiles(dir: string, files: Record<string, string>) {
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(join(dir, p, ".."), { recursive: true });
    writeFileSync(join(dir, p), c);
  }
}

function fixture(files: Record<string, string>): string {
  const d = mkdtempSync(join(home, "fx-"));
  mkWsFiles(d, files);
  return d;
}

async function tarGz(files: Record<string, string>, extra?: (dir: string) => void): Promise<Buffer> {
  const d = fixture(files);
  extra?.(d);
  const out = join(home, `a-${newSecret(6)}.tgz`);
  const p = Bun.spawn(["tar", "czf", out, "-C", d, "."]);
  await p.exited;
  return readFileSync(out);
}

/** A tar.gz with an entry named ../evil.txt (built with python's tarfile, which allows it). */
async function evilTar(kind: "dotdot" | "symlink"): Promise<Buffer> {
  const out = join(home, `evil-${kind}.tgz`);
  const py =
    kind === "dotdot"
      ? `import tarfile,io,sys\nt=tarfile.open(sys.argv[1],'w:gz')\nd=b'pwn'\ni=tarfile.TarInfo('../evil.txt');i.size=len(d);t.addfile(i,io.BytesIO(d))\nt.close()`
      : `import tarfile,sys\nt=tarfile.open(sys.argv[1],'w:gz')\ni=tarfile.TarInfo('link');i.type=tarfile.SYMTYPE;i.linkname='../../../../etc';t.addfile(i)\nt.close()`;
  const p = Bun.spawn(["python3", "-I", "-c", py, out]);
  await p.exited;
  return readFileSync(out);
}

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "outpost-deploy-"));
  const config = { ...loadConfig({ OUTPOST_HOME: home }), softTimeoutSecs: 120 };
  const store = new Store(null);
  const driver = fakeDriver();
  const c: Ctx = {
    config,
    store,
    driver: () => driver,
    logs: fakeLogs(),
    services: undefined as unknown as Services,
    deployer: undefined as unknown as Ctx["deployer"],
    server(ref) {
      const s = store.find("servers", ref);
      if (!s) throw notFound("server", ref);
      return s;
    },
    now: () => new Date().toISOString(),
  };
  c.services = fakeServices(() => c);
  c.deployer = createDeployer(() => c);
  ctx = c;
  const all = [...wsTools, ...deployTools, ...uploadTools, ...manifestTools];
  toolMap = new Map(all.map((t) => [t.name, t]));
  setRegistry(toolMap);
});

afterAll(() => {
  rmSync(home, { recursive: true, force: true });
});

describe("detect", () => {
  test("bun app", async () => {
    const d = fixture({ "package.json": JSON.stringify({ name: "x", scripts: { start: "bun run server.ts" } }), "bun.lock": "{}", "server.ts": "" });
    const p = await detect(d);
    expect(p.ready).toBe(true);
    expect(p.services[0]).toMatchObject({ name: "web", stack: "bun", install: "bun install --frozen-lockfile", start: "bun run start", kind: "web", template: "bun-1" });
  });

  test("bun via packageManager and main", async () => {
    const d = fixture({ "package.json": JSON.stringify({ packageManager: "bun@1.4.0", main: "src/main.ts" }), "src/main.ts": "" });
    const p = await detect(d);
    expect(p.services[0]).toMatchObject({ stack: "bun", install: "bun install", start: "bun run src/main.ts" });
  });

  test("static site", async () => {
    const d = fixture({ "index.html": "<h1>hi</h1>" });
    const p = await detect(d);
    expect(p.ready).toBe(true);
    expect(p.services[0]).toMatchObject({ stack: "static", kind: "static", static_root: "." });
  });

  test("node with build", async () => {
    const d = fixture({ "package.json": JSON.stringify({ scripts: { build: "tsc", start: "node dist/index.js" } }), "package-lock.json": "{}" });
    const p = await detect(d);
    expect(p.services[0]).toMatchObject({ stack: "node", install: "npm ci", build: "npm run build", start: "npm start", template: "node-22" });
  });

  test("vite builds to a static dist", async () => {
    const d = fixture({ "package.json": JSON.stringify({ scripts: { build: "vite build", dev: "vite" }, devDependencies: { vite: "^6" } }), "pnpm-lock.yaml": "" });
    const p = await detect(d);
    expect(p.services[0]).toMatchObject({ stack: "static", kind: "static", static_root: "dist", install: "pnpm install --frozen-lockfile", build: "pnpm run build" });
  });

  test("python without an entry asks", async () => {
    const d = fixture({ "requirements.txt": "requests\n" });
    const p = await detect(d);
    expect(p.ready).toBe(false);
    expect(p.questions[0]!.path).toBe("services.web.start");
    const p2 = await detect(d, { answers: { "services.web.start": "python run.py" } });
    expect(p2.ready).toBe(true);
    expect(p2.services[0]!.start).toBe("python run.py");
  });

  test("python fastapi + Procfile worker", async () => {
    const d = fixture({ "requirements.txt": "fastapi\nuvicorn\n", "main.py": "", Procfile: "worker: python worker.py\n" });
    const p = await detect(d);
    expect(p.services[0]!.start).toBe("uvicorn main:app --host 0.0.0.0 --port $PORT");
    expect(p.services[1]).toMatchObject({ name: "worker", kind: "worker", start: "python worker.py" });
  });

  test("manifest overrides detection; monorepo path", async () => {
    const d = fixture({
      "package.json": JSON.stringify({ scripts: { start: "node a.js" } }),
      "apps/api/package.json": JSON.stringify({ scripts: { start: "node api.js" } }),
      "apps/api/bun.lock": "",
      "outpost.toml": `[services.web]\nstart = "node custom.js"\nport = 3000\n[services.web.env]\nKEY = "v"\nSECRET = { secret = true }\n\n[services.api]\npath = "apps/api"\n`,
    });
    const p = await detect(d);
    expect(p.manifest).toBe("outpost.toml");
    const web = p.services.find((s) => s.name === "web")!;
    expect(web).toMatchObject({ start: "node custom.js", port: 3000, stack: "node" });
    expect(web.env).toEqual({ KEY: "v", SECRET: { secret: true } });
    expect(p.services.find((s) => s.name === "api")).toMatchObject({ path: "apps/api", stack: "bun", start: "bun run start" });
  });
});

describe("manifest", () => {
  const src = `name = "shop"
[services.web]
start = "bun run start" # comment
public = true
port = 8080
[services.web.env]
A = "x"
TOKEN = { secret = true }
DB = { database = "main" }
API = { link = "api" }
[databases.main]
engine = "sqlite"
[volumes.data]
mount = "/data"
[jobs.nightly]
service = "web"
schedule = "0 3 * * *"
command = "bun run report"
`;
  test("parses with Bun.TOML", () => {
    const m = parseManifest(src);
    expect(m.name).toBe("shop");
    expect(m.services.web!.env).toEqual({ A: "x", TOKEN: { secret: true }, DB: { database: "main" }, API: { link: "api" } });
    expect(m.databases.main!.engine).toBe("sqlite");
    expect(m.volumes.data!.mount).toBe("/data");
    expect(m.jobs.nightly!.schedule).toBe("0 3 * * *");
  });
  test("fallback parser agrees", () => {
    expect(miniToml(src)).toEqual(Bun.TOML.parse(src) as Record<string, unknown>);
    expect(miniToml(`a.b = [1, "two", { c = false }]\n[[x]]\ny = 'lit'\n[[x]]\ny = "e\\n"`)).toEqual({ a: { b: [1, "two", { c: false }] }, x: [{ y: "lit" }, { y: "e\n" }] });
  });
  test("invalid manifest is needs_input", () => {
    expect(() => parseManifest(`[services.web]\nkind = "spaceship"\n`)).toThrow(/kind/);
  });
});

describe("workspaces", () => {
  test("edit requires each old text exactly once; all or none", async () => {
    const ws = await call("workspace_create", { name: "edits" });
    expect(ws.status).toBe("ok");
    await call("workspace_write", { id: ws.id, path: "f.txt", text: "alpha beta alpha\ngamma\n" });
    const dup = await call("workspace_edit", { id: ws.id, path: "f.txt", replace: [["alpha", "x"]] });
    expect(dup.status).toBe("needs_input");
    expect(dup.error.code).toBe("edit_not_unique");
    const partial = await call("workspace_edit", { id: ws.id, path: "f.txt", replace: [["gamma", "delta"], ["missing", "y"]] });
    expect(partial.status).toBe("needs_input");
    const read1 = await call("workspace_read", { id: ws.id, path: "f.txt" });
    expect(read1.text).toBe("alpha beta alpha\ngamma\n");
    const ok = await call("workspace_edit", { id: ws.id, path: "f.txt", replace: [["beta", "BETA"], ["gamma", "delta"]] });
    expect(ok.status).toBe("ok");
    const read2 = await call("workspace_read", { id: ws.id, path: "f.txt", start_line: 2, end_line: 2 });
    expect(read2.text).toBe("2: delta");
    const pat = await call("workspace_read", { id: ws.id, path: "f.txt", pattern: "BETA" });
    expect(pat.text).toBe("1: alpha BETA alpha");
  });

  test("path safety", async () => {
    const ws = await call("workspace_create", { name: "safe" });
    const r = await call("workspace_write", { id: ws.id, path: "../../escape.txt", text: "x" });
    expect(r.status).toBe("needs_input");
    expect(r.error.code).toBe("invalid_path");
    const bin = await call("workspace_write", { id: ws.id, path: "b.bin", data_base64: Buffer.from([0, 1, 2, 255]).toString("base64") });
    expect(bin.status).toBe("ok");
    const rb = await call("workspace_read", { id: ws.id, path: "b.bin" });
    expect(rb.type).toBe("binary");
    expect(rb.data_base64).toBe(Buffer.from([0, 1, 2, 255]).toString("base64"));
  });

  test("upload tar.gz replaces source and keeps the manifest", async () => {
    const ws = await call("workspace_create", { name: "tarred" });
    await call("workspace_write", { id: ws.id, path: "outpost.toml", text: `[services.web]\nstart = "x"\n` });
    await call("workspace_write", { id: ws.id, path: "old.txt", text: "old" });
    const data = await tarGz({ "index.html": "<p>new</p>", "sub/a.txt": "a" });
    const r = await call("workspace_upload", { id: ws.id, data_base64: data.toString("base64") });
    expect(r.status).toBe("ok");
    const dir = ctx.store.get("workspaces", ws.id)!.dir;
    expect(existsSync(join(dir, "old.txt"))).toBe(false);
    expect(readFileSync(join(dir, "sub/a.txt"), "utf8")).toBe("a");
    expect(existsSync(join(dir, "outpost.toml"))).toBe(true);
  });

  test("tar upload with path traversal or outside symlink is rejected", async () => {
    const ws = await call("workspace_create", { name: "evil" });
    await call("workspace_write", { id: ws.id, path: "keep.txt", text: "keep" });
    for (const kind of ["dotdot", "symlink"] as const) {
      const data = await evilTar(kind);
      const r = await call("workspace_upload", { id: ws.id, data_base64: data.toString("base64") });
      expect(r.status).toBe("needs_input");
      expect(r.error.code).toBe("unsafe_archive");
    }
    const dir = ctx.store.get("workspaces", ws.id)!.dir;
    expect(readFileSync(join(dir, "keep.txt"), "utf8")).toBe("keep");
    expect(existsSync(join(dir, "..", "evil.txt"))).toBe(false);
  });
});

describe("uploads", () => {
  test("PUT to upload_url writes the workspace file", async () => {
    const ws = await call("workspace_create", { name: "up" });
    const u = await call("upload_create", { workspace: ws.id, path: "data/in.csv" });
    expect(u.status).toBe("ok");
    expect(u.upload_url).toContain("/u/");
    const token = u.upload_url.split("/u/")[1];
    const page = await handleUpload(ctx, new Request(u.page_url), token);
    expect(await page.text()).toContain('type="file"');
    const res = await handleUpload(ctx, new Request(u.upload_url, { method: "PUT", body: "a,b\n1,2\n" }), token);
    expect(res.status).toBe(200);
    const dir = ctx.store.get("workspaces", ws.id)!.dir;
    expect(readFileSync(join(dir, "data/in.csv"), "utf8")).toBe("a,b\n1,2\n");
    const g = await call("upload_get", { id: u.id, wait: 1 });
    expect(g.state).toBe("received");
    const again = await handleUpload(ctx, new Request(u.upload_url, { method: "PUT", body: "x" }), token);
    expect(again.status).toBe(409);
  });

  test("archive upload creates a workspace, drops env files, deploys", async () => {
    const u = await call("upload_create", { archive: true, name: "dropped", deploy: true });
    expect(u.command).toContain("curl");
    const data = await tarGz({ "index.html": "<p>site</p>", ".env": "SECRET=1", ".env.local": "X=1" });
    const token = u.upload_url.split("/u/")[1];
    const res = await handleUpload(ctx, new Request(u.upload_url, { method: "PUT", body: new Uint8Array(data) }), token);
    const body = (await res.json()) as Record<string, any>;
    expect(res.status).toBe(200);
    expect(body.dropped_env_files.sort()).toEqual([".env", ".env.local"]);
    const g = await call("upload_get", { id: u.id, wait: 10 });
    expect(g.state).toBe("deployed");
    expect(g.result.deploy.status).toBe("ok");
    expect(existsSync(join(ctx.store.get("workspaces", body.workspace_id)!.dir, ".env"))).toBe(false);
  });

  test("archive upload with traversal fails", async () => {
    const u = await call("upload_create", { archive: true, name: "evil2" });
    const token = u.upload_url.split("/u/")[1];
    const res = await handleUpload(ctx, new Request(u.upload_url, { method: "PUT", body: new Uint8Array(await evilTar("dotdot")) }), token);
    expect(res.status).toBe(400);
    expect((await call("upload_get", { id: u.id })).state).toBe("failed");
  });
});

describe("deploy", () => {
  test("content-addressed: second deploy unchanged, force rebuilds", async () => {
    const ws = await call("workspace_create", { name: "shop" });
    await call("workspace_write", { id: ws.id, path: "outpost.toml", text: `[services.web]\nbuild = "echo built >> build-count.txt"\nstart = "sh serve.sh"\n` });
    await call("workspace_write", { id: ws.id, path: "serve.sh", text: "echo serving\n", executable: true });
    await call("workspace_write", { id: ws.id, path: "node_modules/junk.js", text: "ignored" });

    const d1 = await call("deploy", { path: ws.id, env: ["A=1"] });
    expect(d1.status).toBe("ok");
    expect(d1.unchanged).toBe(false);
    expect(d1.url).toBe("http://localhost:8080/s/shop/");
    const app = ctx.store.find("apps", "shop")!;
    const server = ctx.store.get("servers", app.server_id)!;
    const relDir = join(server.root, "srv/releases/shop", d1.release_id);
    expect(readFileSync(join(relDir, "build-count.txt"), "utf8")).toBe("built\n");
    expect(existsSync(join(relDir, "node_modules"))).toBe(false);
    expect(existsSync(join(app.releases[0]!.dir, "src/serve.sh"))).toBe(true);
    expect(starts.at(-1)).toMatchObject({ name: "shop", dir: `/srv/releases/shop/${d1.release_id}`, command: "sh serve.sh", public: true, env: { A: "1" } });

    const d2 = await call("deploy", { path: ws.id });
    expect(d2.status).toBe("ok");
    expect(d2.unchanged).toBe(true);
    expect(d2.deployment_id).toBe(d1.deployment_id);

    const d3 = await call("deploy", { path: ws.id, force: true });
    expect(d3.unchanged).toBe(false);
    expect(d3.release_id).not.toBe(d1.release_id);
    const rels = ctx.store.find("apps", "shop")!.releases;
    expect(rels[0]!.status).toBe("live");
    expect(rels[1]!.status).toBe("superseded");

    // An option change is a change.
    const d4 = await call("deploy", { path: ws.id, env: ["A=2"] });
    expect(d4.unchanged).toBe(false);
    expect(starts.at(-1)!.env).toEqual({ A: "2" });

    // logs: build output under the app
    const logs = await call("logs", { deployment_id: "shop", kind: "build" });
    expect(logs.text).toContain("echo built");

    // from_app workspace holds the live source
    const ws2 = await call("workspace_create", { from_app: "shop" });
    expect(ws2.files).toBeGreaterThan(0);
    expect(ctx.store.get("workspaces", ws2.id)!.deploy_name).toBe("shop");

    const rn = await call("app_rename", { id: "shop", title: "Shop", link: "store" });
    expect(rn.links).toEqual(["store"]);
  });

  test("build failure reports owner and evidence; start unknown is needs_input", async () => {
    const ws = await call("workspace_create", { name: "broken" });
    await call("workspace_write", { id: ws.id, path: "Procfile", text: "web: sh run.sh\n" });
    const r = await call("deploy", { path: ws.id, build_command: "echo boom-line >&2; exit 3" });
    expect(r.status).toBe("failed");
    expect(r.error.code).toBe("build_failed");
    expect(r.error.details.owner).toBe("app");
    expect(r.error.details.evidence).toContain("boom-line");
    expect(ctx.store.find("apps", "broken")!.releases[0]!.status).toBe("failed");

    const ws3 = await call("workspace_create", { name: "empty-src" });
    await call("workspace_write", { id: ws3.id, path: "README.md", text: "hi" });
    const q = await call("deploy", { path: ws3.id });
    expect(q.status).toBe("needs_input");
    expect(q.error.details.resolution).toBe("start");
    const plan = await call("plan", { path: ws3.id, answers: ["services.web.start=sh go.sh"], write: true });
    expect(plan.ready).toBe(true);
    expect(plan.written).toBe("outpost.toml");
    const ok = await call("deploy", { path: ws3.id });
    expect(ok.status).toBe("ok");
  });

  test("up: missing secrets need input, then applies", async () => {
    const ws = await call("workspace_create", { name: "proj" });
    await call("workspace_write", {
      id: ws.id,
      path: "outpost.toml",
      text: `[services.api]\nstart = "sh api.sh"\n[services.api.env]\nTOKEN = { secret = true }\n[services.web]\nstart = "sh web.sh"\n[services.web.env]\nAPI_URL = { link = "api" }\n[volumes.data]\nmount = "/data"\nservice = "api"\n`,
    });
    const r1 = await call("up", { path: ws.id });
    expect(r1.status).toBe("needs_input");
    expect(r1.error.details.needs_input).toEqual(["api.TOKEN"]);
    const r2 = await call("up", { path: ws.id, env: ["TOKEN=t"] });
    expect(r2.status).toBe("ok");
    const byName = Object.fromEntries(r2.resources.map((x: any) => [`${x.kind}:${x.name}`, x.status]));
    expect(byName).toEqual({ "volume:data": "created", "service:api": "created", "service:web": "created" });
    expect(starts.at(-1)!.env!.API_URL).toBe("http://localhost:8080/s/proj-api/");
    const r3 = await call("up", { path: ws.id });
    expect(r3.resources.every((x: any) => x.status === "unchanged")).toBe(true);
  });
});
