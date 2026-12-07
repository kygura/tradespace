import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/core/config.ts";
import type { Ctx, ToolDef } from "../src/core/context.ts";
import { notFound, OutpostError } from "../src/core/result.ts";
import { Store } from "../src/core/store.ts";
import type { ServerRec } from "../src/core/types.ts";
import {
  createDrivers,
  dockerExecArgs,
  dockerHostPath,
  dockerImageFor,
  dockerKillArgs,
  dockerRunArgs,
  localizeCommand,
} from "../src/modules/drivers.ts";
import { createLogs } from "../src/modules/logs.ts";
import { createProxy } from "../src/modules/proxy.ts";
import { tools } from "../src/modules/servers.ts";
import { createServices } from "../src/modules/services.ts";

const home = mkdtempSync(join(tmpdir(), "outpost-rt-"));
const config = loadConfig({ OUTPOST_HOME: home, OUTPOST_PORT_RANGE_START: String(31000 + Math.floor(Math.random() * 2000)) });
const store = new Store(null);
const drivers = createDrivers(config);
const logs = createLogs(config);
let ctx: Ctx;
const services = createServices(() => ctx, { backoffMinMs: 300, stopGraceMs: 3000 });
ctx = {
  config,
  store,
  driver: (k) => drivers[k ?? config.driver],
  logs,
  services,
  deployer: { deploy: async () => ({}) },
  server(ref) {
    const s = store.find("servers", ref);
    if (!s) throw notFound("server", ref);
    return s;
  },
  now: () => new Date().toISOString(),
};
const proxy = createProxy(ctx);
const tool = (n: string) => tools.find((t) => t.name === n) as ToolDef;
const run = (n: string, args: Record<string, unknown>) => tool(n).run(args as never, ctx);

const APP = `
const release = process.env.RELEASE ?? "?";
if (process.env.BROKEN) { console.error("broken release"); process.exit(3); }
const server = Bun.serve({
  hostname: process.env.HOST, port: Number(process.env.PORT),
  fetch(req) {
    const u = new URL(req.url);
    if (u.pathname === "/crash") { setTimeout(() => process.exit(1), 10); return new Response("bye"); }
    if (u.pathname === "/health") return new Response("ok");
    return Response.json({ release, path: u.pathname, prefix: req.headers.get("x-forwarded-prefix"), pid: process.pid, method: req.method, body: req.method === "POST" ? "" : undefined });
  },
});
console.log("listening on " + server.port);
`;

let srv: ServerRec;

beforeAll(async () => {
  await run("server_create", { name: "box", volume: "data:/srv/data" });
  srv = ctx.server("box");
  mkdirSync(drivers.local.hostPath(srv, "/srv/app"), { recursive: true });
  writeFileSync(join(drivers.local.hostPath(srv, "/srv/app"), "app.ts"), APP);
});

afterAll(async () => {
  await services.shutdown();
  rmSync(home, { recursive: true, force: true });
});

describe("local driver", () => {
  test("path mapping rejects escapes", () => {
    const root = drivers.local.hostPath(srv, "/");
    expect(drivers.local.hostPath(srv, "/srv/app")).toBe(join(root, "srv/app"));
    expect(drivers.local.hostPath(srv, "/a/../b")).toBe(join(root, "b"));
    expect(() => drivers.local.hostPath(srv, "/../etc/passwd")).toThrow(OutpostError);
    expect(() => drivers.local.hostPath(srv, "/srv/../../x")).toThrow(/climbs above/);
  });

  test("volumes are symlinked into the root and persist in <home>/volumes", async () => {
    const r = await drivers.local.exec(srv, "echo hi > /dev/null; echo kept > note.txt", { cwd: "/srv/data" });
    expect(r.exit_code).toBe(0);
    expect(readFileSync(join(home, "volumes", "data", "note.txt"), "utf8").trim()).toBe("kept");
  });

  test("exec: env, cwd, argv, stdin", async () => {
    const r = await drivers.local.exec(srv, "pwd; echo $FOO; echo $SERVER_ROOT", { cwd: "/srv/app", env: { FOO: "bar" } });
    const [pwd, foo, root] = r.stdout.trim().split("\n");
    expect(pwd).toBe(drivers.local.hostPath(srv, "/srv/app"));
    expect(foo).toBe("bar");
    expect(root).toBe(drivers.local.hostPath(srv, "/"));
    const a = await drivers.local.exec(srv, ["printf", "%s|", "a b", "c"]);
    expect(a.stdout).toBe("a b|c|");
    const s = await drivers.local.exec(srv, "cat", { stdin: "from stdin" });
    expect(s.stdout).toBe("from stdin");
    const f = await drivers.local.exec(srv, "echo oops >&2; exit 7");
    expect(f.exit_code).toBe(7);
    expect(f.stderr.trim()).toBe("oops");
  });

  test("exec timeout kills the whole process group", async () => {
    const t0 = Date.now();
    const r = await drivers.local.exec(srv, "sleep 30 & echo $! > child.pid; wait", { cwd: "/srv/app", timeoutSecs: 1 });
    expect(r.timed_out).toBe(true);
    expect(r.exit_code).toBeNull();
    expect(r.signal).toBe("SIGTERM");
    expect(Date.now() - t0).toBeLessThan(4000);
    const child = Number(readFileSync(join(drivers.local.hostPath(srv, "/srv/app"), "child.pid"), "utf8"));
    await Bun.sleep(100);
    const stat = existsSync(`/proc/${child}/stat`) ? readFileSync(`/proc/${child}/stat`, "utf8") : "";
    // Gone, or a zombie waiting for a reaper: either way not running.
    expect(stat === "" || / Z /.test(stat)).toBe(true);
  });

  test("server_exec tool: sh -c, cd rewriting, truncation flag", async () => {
    const r = await run("server_exec", { id: "box", command: ["cd /srv/app && ls app.ts"] });
    expect(r.exit_code).toBe(0);
    expect(String(r.stdout).trim()).toBe("app.ts");
    const big = await run("server_exec", { id: "box", command: ["head -c 1100000 /dev/zero | tr '\\0' x"] });
    expect(big.stdout_truncated).toBe(true);
    expect(String(big.stdout).length).toBe(1024 * 1024);
  });

  test("localizeCommand", () => {
    const m = (p: string) => `/R${p}`;
    expect(localizeCommand("cd /srv/app && bun i; cd /tmp", m)).toBe("cd '/R/srv/app' && bun i; cd '/R/tmp'");
    expect(localizeCommand("/srv/app/run.sh --x /etc", m)).toBe("'/R/srv/app/run.sh' --x /etc");
    expect(localizeCommand("echo cd /x", m)).toBe("echo cd /x");
  });
});

describe("docker driver argv", () => {
  const dsrv: ServerRec = { ...srv!, id: "srv_x", name: "web1", template: "bun-1", driver: "docker", root: "outpost-web1", volumes: [{ name: "data", mount: "/data" }], state: "running", holds: [], size: "s", created_at: "", updated_at: "" };
  test("images and run", () => {
    expect(dockerImageFor("python-3.12")).toBe("python:3.12-slim");
    expect(dockerImageFor("empty")).toBe("ubuntu:24.04");
    expect(dockerRunArgs(config, dsrv)).toEqual([
      "docker", "run", "-d", "--name", "outpost-web1", "--network", "host", "--restart", "unless-stopped",
      "--label", "outpost.server=srv_x", "-v", `${join(home, "volumes", "data")}:/data`, "oven/bun:1", "sleep", "infinity",
    ]);
  });
  test("exec, kill, hostPath", () => {
    expect(dockerExecArgs(dsrv, "bun run start", { cwd: "/app", env: { A: "1" } }, "t1")).toEqual([
      "docker", "exec", "-w", "/app", "-e", "A=1", "outpost-web1", "sh", "-c", "echo $$ > /tmp/outpost-t1.pid; exec sh -c 'bun run start'",
    ]);
    expect(dockerExecArgs(dsrv, ["ls", "-la"], {}, "t2").slice(-6)).toEqual(["sh", "-c", 'echo $$ > /tmp/outpost-t2.pid; exec "$@"', "sh", "ls", "-la"]);
    expect(dockerKillArgs(dsrv, "t1", "SIGTERM").slice(0, 3)).toEqual(["docker", "exec", "outpost-web1"]);
    expect(dockerKillArgs(dsrv, "t1", "SIGTERM")[5]).toContain("kill -TERM");
    expect(dockerHostPath(config, dsrv, "/data/x/y")).toBe(join(home, "volumes", "data", "x", "y"));
    expect(() => dockerHostPath(config, dsrv, "/app")).toThrow(/server_exec/);
  });
});

describe("services + proxy", () => {
  const start = (extra: Record<string, unknown> = {}) =>
    services.start({
      server_id: srv.id,
      name: "web",
      dir: "/srv/app",
      command: "bun run app.ts",
      env: { RELEASE: "r1" },
      public: true,
      health_path: "/health",
      wait_secs: 20,
      release_id: "r1",
      ...extra,
    } as never);

  test("start → health → proxy round trip", async () => {
    const svc = await start();
    expect(svc.status).toBe("running");
    expect(svc.port).toBeGreaterThanOrEqual(config.portRangeStart);
    expect(store.state.ports[svc.id]).toBe(svc.port!);
    expect(services.url(svc)).toBe(`${config.publicBase}/s/web/`);
    const env = services.envFor(svc);
    expect(env.PORT).toBe(String(svc.port));
    expect(env.AMPLE_JOB_TOKEN).toBe(svc.job_token);
    expect(env.PUBLIC_URL).toBe(`${config.publicBase}/s/web/`);

    const res = await proxy.fetch(new Request("http://localhost/s/web/hello?x=1"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ release: "r1", path: "/hello", prefix: "/s/web" });

    const redirect = await proxy.fetch(new Request("http://localhost/s/web"));
    expect(redirect.status).toBe(308);
    expect((await proxy.fetch(new Request("http://localhost/s/nope/"))).status).toBe(404);
    expect(services.resolve("http://localhost:8080/s/web/x")?.id).toBe(svc.id);
    expect(logs.tail(svc.id).some((e) => e.line.includes("listening on"))).toBe(true);
  }, 30_000);

  test("same args while running is a no-op", async () => {
    const before = services.status("web");
    const again = await start();
    expect(again.pid).toBe(before.pid);
    expect(again.restarts).toBe(before.restarts);
  }, 30_000);

  test("crash → supervised restart", async () => {
    const before = services.status("web");
    await proxy.fetch(new Request("http://localhost/s/web/crash"));
    const deadline = Date.now() + 15_000;
    let now = services.status("web");
    while (Date.now() < deadline) {
      now = services.status("web");
      if (now.status === "running" && now.pid !== before.pid) break;
      await Bun.sleep(100);
    }
    expect(now.status).toBe("running");
    expect(now.pid).not.toBe(before.pid);
    expect(now.restarts).toBe(before.restarts + 1);
    expect(now.last_exit?.code).toBe(1);
    const res = await proxy.fetch(new Request("http://localhost/s/web/"));
    expect(res.status).toBe(200);
  }, 30_000);

  test("blue/green: failed release keeps the old process serving", async () => {
    const before = services.status("web");
    let err: unknown;
    try {
      await start({ release_id: "r2", env: { RELEASE: "r2", BROKEN: "1" }, wait_secs: 5 });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(OutpostError);
    expect((err as OutpostError).code).toBe("health_check_failed");
    expect(((err as OutpostError).details?.logs as string[]).some((l) => l.includes("broken release"))).toBe(true);
    const now = services.status("web");
    expect(now.release_id).toBe("r1");
    expect(now.port).toBe(before.port);
    expect(now.pid).toBe(before.pid);
    const body = (await (await proxy.fetch(new Request("http://localhost/s/web/"))).json()) as { release: string };
    expect(body.release).toBe("r1");
  }, 30_000);

  test("blue/green: healthy release switches port and retires the old process", async () => {
    const before = services.status("web");
    const svc = await start({ release_id: "r3", env: { RELEASE: "r3" } });
    expect(svc.release_id).toBe("r3");
    expect(svc.port).not.toBe(before.port);
    const body = (await (await proxy.fetch(new Request("http://localhost/s/web/"))).json()) as { release: string };
    expect(body.release).toBe("r3");
    await Bun.sleep(200);
    expect(() => process.kill(before.pid!, 0)).toThrow();
  }, 30_000);

  test("POST bodies stream through; down service answers 503", async () => {
    const res = await proxy.fetch(new Request("http://localhost/s/web/p", { method: "POST", body: "abc" }));
    expect(((await res.json()) as { method: string }).method).toBe("POST");
    await services.stop("web");
    const down = await proxy.fetch(new Request("http://localhost/s/web/"));
    expect(down.status).toBe(503);
    expect(((await down.json()) as { error: { code: string } }).error.code).toBe("service_unavailable");
  }, 30_000);

  test("static services and published buckets", async () => {
    const site = drivers.local.hostPath(srv, "/srv/site");
    mkdirSync(join(site, "assets"), { recursive: true });
    writeFileSync(join(site, "index.html"), "<h1>spa</h1>");
    writeFileSync(join(site, "assets", "a.css"), "body{}");
    await services.start({ server_id: srv.id, name: "site", dir: "/srv/site", command: "", kind: "static", public: true });
    expect((await (await proxy.fetch(new Request("http://localhost/s/site/assets/a.css"))).text())).toBe("body{}");
    expect((await (await proxy.fetch(new Request("http://localhost/s/site/some/route"))).text())).toBe("<h1>spa</h1>");
    expect((await proxy.fetch(new Request("http://localhost/s/site/missing.js"))).status).toBe(404);
    expect((await proxy.fetch(new Request("http://localhost/s/site/..%2f..%2fetc/passwd"))).status).not.toBe(200);

    const bdir = join(home, "buckets", "pub");
    mkdirSync(bdir, { recursive: true });
    writeFileSync(join(bdir, "k.txt"), "obj");
    const now = ctx.now();
    store.put("buckets", { id: "bkt_1", name: "pub", dir: bdir, quota_mb: 1, public: true, access_key: "", secret_key: "", region: "x", created_at: now, updated_at: now });
    expect(await (await proxy.fetch(new Request("http://localhost/b/pub/k.txt"))).text()).toBe("obj");
    expect((await proxy.fetch(new Request("http://localhost/b/pub/..%2f..%2fstate.json"))).status).not.toBe(200);
  });

  test("logs fall back to the file after a restart", () => {
    const svc = services.resolve("web")!;
    const fresh = createLogs(config);
    expect(fresh.tail(svc.id, { tail: 5 }).length).toBe(5);
  });

  test("server_destroy refuses while services live", async () => {
    let err: unknown;
    try {
      await run("server_destroy", { id: "box" });
    } catch (e) {
      err = e;
    }
    expect((err as OutpostError).code).toBe("live_deployments");
  });
});

test("proxy passes WebSockets through", async () => {
  const up = Bun.serve({
    port: 0,
    fetch: (req, s) => (s.upgrade(req, { data: req.headers.get("x-forwarded-prefix") }) ? undefined : new Response("no")),
    websocket: {
      data: "" as string | null,
      message(ws, m) {
        ws.send(`echo:${m}:${ws.data}`);
      },
    },
  });
  const now = ctx.now();
  store.put("services", {
    id: "dep_ws", name: "wsapp", links: [], server_id: srv.id, kind: "web", dir: "/", command: "", env: {}, port: up.port ?? null,
    public: true, health_path: "/", desired: "running", status: "running", pid: null, restarts: 0, last_exit: null,
    started_at: now, job_token: "t", created_at: now, updated_at: now,
  });
  const front = Bun.serve({ port: 0, fetch: (r, s) => proxy.fetch(r, s as never), websocket: proxy.websocket as never });
  try {
    const ws = new WebSocket(`ws://127.0.0.1:${front.port}/s/wsapp/sock`);
    const got = await new Promise<string>((res, rej) => {
      ws.onopen = () => ws.send("hi");
      ws.onmessage = (e) => res(String(e.data));
      ws.onerror = () => rej(new Error("ws error"));
      setTimeout(() => rej(new Error("timeout")), 3000);
    });
    expect(got).toBe("echo:hi:/s/wsapp");
    ws.close();
  } finally {
    front.stop(true);
    up.stop(true);
    store.delete("services", "dep_ws");
  }
});

describe("local exec path rewriting", () => {
  test("paths under server folders map into the root, others stay", async () => {
    const { localizeServerPaths } = await import("../src/modules/servers.ts");
    const map = (p: string) => `/R${p === "/" ? "" : p}`;
    expect(localizeServerPaths("mkdir -p /app && cp x /data/desk/a", ["/app", "/data"], map)).toBe("mkdir -p /R/app && cp x /R/data/desk/a");
    expect(localizeServerPaths("echo /srvx /etc/hosts", ["/srv"], map)).toBe("echo /srvx /etc/hosts");
    expect(localizeServerPaths("X=/data/y bun run", ["/data"], map)).toBe("X=/R/data/y bun run");
  });
});
