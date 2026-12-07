import type { Ctx, Proc, Services, StartServiceInput } from "../core/context.ts";
import { newId, newSecret, NAME_RE } from "../core/ids.ts";
import { fail, needsInput, notFound } from "../core/result.ts";
import type { ServerRec, ServiceRec } from "../core/types.ts";

/**
 * The supervisor. Each running service has one Runner (its process). Unexpected exits restart with backoff
 * 1 s → 2 s → … → 60 s, reset after 60 s of uptime. Web services are healthy once GET <health_path> answers < 500;
 * workers once alive for 2 s; static services have no process (the proxy serves static_root, a host path).
 *
 * Blue/green: start() with a release_id different from the running one starts the new process on a fresh port,
 * health-checks it, then switches the record (port, release_id) and stops the old process. The proxy reads the port
 * from the record, so the switch is atomic. On failure the candidate is killed and the old process keeps serving.
 */

const BACKOFF_MIN = 1000;
const BACKOFF_MAX = 60_000;
const HEALTHY_RESET_MS = 60_000;
const WORKER_READY_MS = 2000;
const STOP_GRACE_MS = 10_000;
const DEFAULT_WAIT_SECS = 60;

interface Runner {
  proc: Proc;
  port: number | null;
  startedAt: number;
  /** Set before an intentional stop so the exit is not treated as a crash. */
  stopping: boolean;
  exited: boolean;
}

export interface ServicesOptions {
  backoffMinMs?: number;
  backoffMaxMs?: number;
  stopGraceMs?: number;
}

export function parseEnvList(list: string[] | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const kv of list ?? []) {
    const i = kv.indexOf("=");
    if (i <= 0) throw needsInput("invalid_env", `env entry "${kv}" must look like KEY=value.`);
    out[kv.slice(0, i)] = kv.slice(i + 1);
  }
  return out;
}

/** True if nothing listens on the port (tries to bind it). */
export function portFree(port: number): boolean {
  for (const hostname of ["0.0.0.0", "127.0.0.1"]) {
    try {
      const l = Bun.listen({ hostname, port, socket: { data() {} } });
      l.stop(true);
    } catch {
      return false;
    }
  }
  return true;
}

const sameEnv = (a: Record<string, string>, b: Record<string, string>) => {
  const ka = Object.keys(a);
  return ka.length === Object.keys(b).length && ka.every((k) => a[k] === b[k]);
};

export function createServices(ctxGetter: () => Ctx, opts: ServicesOptions = {}): Services {
  const backoffMin = opts.backoffMinMs ?? BACKOFF_MIN;
  const backoffMax = opts.backoffMaxMs ?? BACKOFF_MAX;
  const stopGrace = opts.stopGraceMs ?? STOP_GRACE_MS;
  const runners = new Map<string, Runner>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const backoff = new Map<string, number>();
  const locks = new Map<string, Promise<unknown>>();
  let shuttingDown = false;

  const ctx = () => ctxGetter();
  const rec = (id: string) => ctx().store.get("services", id);
  const patch = (id: string, p: Partial<ServiceRec>) => (rec(id) ? ctx().store.patch("services", id, p) : undefined);
  const sys = (id: string, line: string) => ctx().logs.append(id, "runtime", "system", line);

  /** Serialize operations per service. */
  function locked<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = locks.get(key) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    const tail = next.catch(() => {});
    locks.set(key, tail);
    tail.then(() => {
      if (locks.get(key) === tail) locks.delete(key);
    });
    return next;
  }

  function lastLogs(id: string, n = 30): string[] {
    return ctx().logs.tail(id, { tail: n }).map((e) => `${e.stream === "stderr" ? "! " : ""}${e.line}`);
  }

  // ------------------------------------------------------------------ ports

  function findFreePort(exclude: Set<number>): number {
    const taken = new Set(Object.values(ctx().store.state.ports));
    for (let p = ctx().config.portRangeStart; p < 65535; p++) {
      if (taken.has(p) || exclude.has(p)) continue;
      if (portFree(p)) return p;
    }
    throw fail("no_free_port", "No free port left in the service range.");
  }

  function allocatePort(serviceId: string): number {
    const st = ctx().store;
    const have = st.state.ports[serviceId];
    const r = runners.get(serviceId);
    if (have !== undefined && ((r && !r.exited && r.port === have) || portFree(have))) return have;
    const p = findFreePort(new Set());
    st.state.ports[serviceId] = p;
    st.save();
    return p;
  }

  // ------------------------------------------------------------------ env, url, resolve

  function url(svc: ServiceRec): string | null {
    if (!svc.public) return null;
    const c = ctx().config;
    return c.domain ? `https://${svc.name}.${c.domain}` : `${c.publicBase}/s/${svc.name}/`;
  }

  function envFor(svc: ServiceRec): Record<string, string> {
    const c = ctx();
    const env: Record<string, string> = {};
    // Bound databases first so explicit env wins over them.
    const app = svc.app_id ? c.store.get("apps", svc.app_id) : undefined;
    for (const [key, dbId] of Object.entries(app?.databases ?? {})) {
      const db = c.store.get("databases", dbId) ?? c.store.find("databases", dbId);
      if (db?.url) env[key] = db.url;
    }
    Object.assign(env, svc.env);
    if (svc.port != null) env.PORT = String(svc.port);
    if (svc.kind === "web" && env.HOST === undefined) env.HOST = "0.0.0.0";
    env.OUTPOST_SERVICE = svc.name;
    env.OUTPOST_SERVICE_ID = svc.id;
    env.AMPLE_SERVICE = svc.name;
    env.AMPLE_DEPLOYMENT_ID = svc.id;
    env.OUTPOST_JOB_TOKEN = svc.job_token;
    env.AMPLE_JOB_TOKEN = svc.job_token;
    const u = url(svc);
    if (u) {
      if (svc.env.OUTPOST_PUBLIC_URL === undefined) env.OUTPOST_PUBLIC_URL = u;
      if (svc.env.PUBLIC_URL === undefined) env.PUBLIC_URL = u;
    }
    return env;
  }

  function resolve(ref: string): ServiceRec | undefined {
    const st = ctx().store;
    if (!ref) return undefined;
    const direct = st.find("services", ref);
    if (direct) return direct;
    const all = st.all("services");
    const byLink = all.find((s) => s.links.includes(ref));
    if (byLink) return byLink;
    if (/^[a-z]+:\/\//i.test(ref) || ref.includes("/") || ref.includes(".")) {
      try {
        const u = new URL(/^[a-z]+:\/\//i.test(ref) ? ref : `http://${ref}`);
        const m = u.pathname.match(/^\/s\/([^/]+)/);
        const cands = [m?.[1], u.hostname.split(".")[0]].filter(Boolean) as string[];
        for (const c of cands) {
          const hit = all.find((s) => s.name === c) ?? all.find((s) => s.links.includes(c));
          if (hit) return hit;
        }
      } catch {}
    }
    return undefined;
  }

  function mustGet(ref: string): ServiceRec {
    const s = resolve(ref);
    if (!s) throw notFound("service", ref);
    return s;
  }

  // ------------------------------------------------------------------ processes

  function serverFor(svc: { server_id: string }): ServerRec {
    return ctx().server(svc.server_id);
  }

  /** Spawn a process for svc (with the given overrides) and log its output. Not registered as current. */
  function launch(svc: ServiceRec): Runner {
    const c = ctx();
    const server = serverFor(svc);
    const proc = c.driver(server.driver).spawn(server, svc.command, { cwd: svc.dir, env: envFor(svc) });
    const r: Runner = { proc, port: svc.port, startedAt: Date.now(), stopping: false, exited: false };
    proc.onLine((stream, line) => c.logs.append(svc.id, "runtime", stream, line));
    sys(svc.id, `started pid ${proc.pid ?? "?"}${svc.port != null ? ` on port ${svc.port}` : ""}${svc.release_id ? ` (release ${svc.release_id})` : ""}`);
    proc.exited.then((code) => onExit(svc.id, r, code));
    return r;
  }

  function onExit(id: string, r: Runner, code: number | null) {
    r.exited = true;
    const signal = (r.proc as Proc & { signal?: string | null }).signal ?? null;
    sys(id, `exited ${code === null ? `by signal ${signal ?? "?"}` : `with code ${code}`}`);
    if (runners.get(id) !== r) return; // a candidate or a replaced process
    runners.delete(id);
    const cur = rec(id);
    if (!cur) return;
    const last_exit = { code, signal, at: new Date().toISOString() };
    if (r.stopping || shuttingDown || cur.desired !== "running") {
      patch(id, { pid: null, last_exit, status: "stopped" });
      return;
    }
    const uptime = Date.now() - r.startedAt;
    let delay = backoff.get(id) ?? backoffMin;
    if (uptime >= HEALTHY_RESET_MS) delay = backoffMin;
    backoff.set(id, Math.min(delay * 2, backoffMax));
    patch(id, { pid: null, last_exit, status: "backoff", restarts: cur.restarts + 1 });
    sys(id, `crashed; restarting in ${Math.round(delay / 100) / 10}s`);
    const t = setTimeout(() => {
      timers.delete(id);
      locked(`name:${cur.server_id}/${cur.name}`, async () => {
        const now = rec(id);
        if (!now || now.desired !== "running" || runners.has(id) || shuttingDown) return;
        const nr = launch(now);
        runners.set(id, nr);
        patch(id, { pid: nr.proc.pid, status: "starting", started_at: new Date().toISOString() });
        waitReady(nr, now, DEFAULT_WAIT_SECS)
          .then(() => {
            if (runners.get(id) === nr) patch(id, { status: "running" });
          })
          .catch(() => {});
      }).catch(() => {});
    }, delay);
    timers.set(id, t);
  }

  async function waitReady(r: Runner, svc: ServiceRec, waitSecs: number): Promise<void> {
    const deadline = Date.now() + Math.max(1, waitSecs) * 1000;
    if (svc.kind !== "web") {
      const until = Math.min(deadline, Date.now() + WORKER_READY_MS);
      while (Date.now() < until) {
        if (r.exited) throw new Error("process exited during startup");
        await Bun.sleep(50);
      }
      if (r.exited) throw new Error("process exited during startup");
      return;
    }
    const target = `http://127.0.0.1:${r.port}${svc.health_path.startsWith("/") ? "" : "/"}${svc.health_path}`;
    let last = "no answer yet";
    while (Date.now() < deadline) {
      if (r.exited) throw new Error(`process exited before answering ${svc.health_path} (${last})`);
      try {
        const res = await fetch(target, { redirect: "manual", signal: AbortSignal.timeout(2000) });
        await res.body?.cancel().catch(() => {});
        if (res.status < 500) return;
        last = `HTTP ${res.status}`;
      } catch (e) {
        last = e instanceof Error ? e.message : String(e);
      }
      await Bun.sleep(200);
    }
    throw new Error(`no healthy answer from ${svc.health_path} on port ${r.port} within ${waitSecs}s (${last})`);
  }

  async function killRunner(r: Runner): Promise<void> {
    r.stopping = true;
    if (r.exited) return;
    r.proc.kill("SIGTERM");
    const done = await Promise.race([r.proc.exited.then(() => true), Bun.sleep(stopGrace).then(() => false)]);
    if (!done) {
      r.proc.kill("SIGKILL");
      await Promise.race([r.proc.exited, Bun.sleep(2000)]);
    }
  }

  async function stopCurrent(id: string): Promise<void> {
    const t = timers.get(id);
    if (t) clearTimeout(t);
    timers.delete(id);
    const r = runners.get(id);
    if (!r) return;
    await killRunner(r);
    if (runners.get(id) === r) runners.delete(id);
  }

  /** Start (or restart) the current process and wait for it. Throws health_check_failed. */
  async function bringUp(id: string, waitSecs: number): Promise<ServiceRec> {
    let svc = rec(id);
    if (!svc) throw notFound("service", id);
    await stopCurrent(id);
    backoff.delete(id);
    if (svc.kind === "static") {
      return patch(id, { status: "running", desired: "running", pid: null, started_at: new Date().toISOString() })!;
    }
    if (svc.kind === "web" && svc.port == null) svc = patch(id, { port: allocatePort(id) })!;
    const r = launch(svc);
    runners.set(id, r);
    svc = patch(id, { desired: "running", status: "starting", pid: r.proc.pid, started_at: new Date().toISOString() })!;
    try {
      await waitReady(r, svc, waitSecs);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      // The supervisor keeps trying (backoff) if it exited; a process that is alive but unhealthy keeps running.
      throw fail("health_check_failed", `${svc.name} did not become ready: ${msg}`, { service_id: id, logs: lastLogs(id) });
    }
    if (runners.get(id) === r) return patch(id, { status: "running" })!;
    return rec(id)!;
  }

  /** Blue/green: candidate on a fresh port; switch on health, else kill it and keep the old one. */
  async function swap(id: string, next: ServiceRec, waitSecs: number): Promise<ServiceRec> {
    const old = runners.get(id)!;
    const oldPort = rec(id)!.port;
    const port = next.port != null && next.port !== oldPort ? next.port : findFreePort(new Set(oldPort != null ? [oldPort] : []));
    const cand: ServiceRec = { ...next, port };
    const r = launch(cand);
    try {
      await waitReady(r, cand, waitSecs);
    } catch (e) {
      await killRunner(r);
      const msg = e instanceof Error ? e.message : String(e);
      sys(id, `release ${next.release_id ?? "?"} failed its health check; still serving release ${rec(id)?.release_id ?? "?"}`);
      throw fail("health_check_failed", `New release of ${next.name} did not become healthy: ${msg}. The previous release keeps serving.`, {
        service_id: id,
        logs: lastLogs(id),
      });
    }
    // Switch: record first (proxy reads the port from it), then retire the old process.
    runners.set(id, r);
    backoff.delete(id);
    const st = ctx().store;
    st.state.ports[id] = port;
    const { id: _i, created_at: _c, job_token: _j, links: _l, ...rest } = cand;
    const out = st.patch("services", id, {
      ...rest,
      desired: "running",
      status: "running",
      pid: r.proc.pid,
      started_at: new Date(r.startedAt).toISOString(),
    });
    sys(id, `switched to release ${next.release_id ?? "?"} on port ${port}`);
    await killRunner(old);
    return out;
  }

  // ------------------------------------------------------------------ contract

  async function start(input: StartServiceInput): Promise<ServiceRec> {
    const c = ctx();
    const server = c.server(input.server_id);
    if (!NAME_RE.test(input.name)) throw needsInput("invalid_name", `Service name "${input.name}" must be lowercase letters, digits and hyphens.`);
    const kind = input.kind ?? "web";
    if (kind !== "static" && !input.command?.trim()) throw needsInput("missing_command", "A start command is required.");
    if (input.port != null && (input.port < 1 || input.port > 65535)) throw needsInput("invalid_port", "port must be 1-65535.");
    const dir = input.dir || "/";
    return locked(`name:${server.id}/${input.name}`, async () => {
      const existing = c.store.all("services").find((s) => s.server_id === server.id && s.name === input.name);
      const other = c.store.all("services").find((s) => s.name === input.name && s.server_id !== server.id);
      if (other) throw needsInput("name_taken", `A service named ${input.name} already runs on server ${other.server_id}.`);
      const waitSecs = input.wait_secs ?? DEFAULT_WAIT_SECS;
      let staticRoot = input.static_root;
      if (kind === "static" && !staticRoot) staticRoot = c.driver(server.driver).hostPath(server, dir);
      const now = c.now();
      const next: ServiceRec = {
        id: existing?.id ?? newId("dep"),
        created_at: existing?.created_at ?? now,
        updated_at: now,
        name: input.name,
        title: existing?.title,
        links: existing?.links ?? [],
        server_id: server.id,
        kind,
        dir,
        command: input.command ?? "",
        env: input.env ?? {},
        port: input.port ?? existing?.port ?? null,
        public: input.public ?? existing?.public ?? false,
        health_path: input.health_path ?? existing?.health_path ?? "/",
        desired: "running",
        status: existing?.status ?? "starting",
        pid: existing?.pid ?? null,
        restarts: existing?.restarts ?? 0,
        last_exit: existing?.last_exit ?? null,
        started_at: existing?.started_at ?? null,
        app_id: input.app_id ?? existing?.app_id,
        release_id: input.release_id ?? existing?.release_id,
        static_root: staticRoot,
        job_token: existing?.job_token ?? newSecret(),
      };
      if (kind !== "web" && input.port == null) next.port = existing?.kind === kind ? existing.port : null;

      if (!existing) {
        c.store.put("services", next);
        return bringUp(next.id, waitSecs);
      }
      const id = existing.id;
      const runner = runners.get(id);
      const alive = existing.kind === "static" ? existing.status === "running" : !!runner && !runner.exited;
      const sameProcess =
        existing.kind === next.kind &&
        existing.command === next.command &&
        existing.dir === next.dir &&
        sameEnv(existing.env, next.env) &&
        existing.release_id === next.release_id &&
        existing.static_root === next.static_root &&
        (input.port == null || input.port === existing.port) &&
        existing.public === next.public;
      if (alive && existing.status === "running" && sameProcess) {
        if (existing.health_path !== next.health_path || existing.app_id !== next.app_id) {
          return c.store.patch("services", id, { health_path: next.health_path, app_id: next.app_id });
        }
        return existing;
      }
      const releaseChanged = input.release_id !== undefined && input.release_id !== existing.release_id;
      if (alive && releaseChanged && kind === "web" && existing.kind === "web") return swap(id, next, waitSecs);

      // Plain update: stop old, write new args, start.
      await stopCurrent(id);
      const { id: _i, created_at: _c, ...rest } = next;
      c.store.patch("services", id, rest);
      return bringUp(id, waitSecs);
    });
  }

  const byIdLock = <T>(svc: ServiceRec, fn: () => Promise<T>) => locked(`name:${svc.server_id}/${svc.name}`, fn);

  return {
    start,
    restart(ref, waitSecs) {
      const svc = mustGet(ref);
      return byIdLock(svc, async () => {
        patch(svc.id, { desired: "running" });
        sys(svc.id, "restart requested");
        return bringUp(svc.id, waitSecs ?? DEFAULT_WAIT_SECS);
      });
    },
    stop(ref) {
      const svc = mustGet(ref);
      return byIdLock(svc, async () => {
        patch(svc.id, { desired: "stopped" });
        await stopCurrent(svc.id);
        backoff.delete(svc.id);
        sys(svc.id, "stopped");
        return patch(svc.id, { status: "stopped", pid: null })!;
      });
    },
    remove(ref) {
      const svc = mustGet(ref);
      return byIdLock(svc, async () => {
        patch(svc.id, { desired: "stopped" });
        await stopCurrent(svc.id);
        backoff.delete(svc.id);
        const st = ctx().store;
        delete st.state.ports[svc.id];
        st.delete("services", svc.id);
      });
    },
    status(ref) {
      const svc = mustGet(ref);
      const r = runners.get(svc.id);
      const uptime_secs =
        svc.kind === "static"
          ? svc.started_at && svc.status === "running"
            ? Math.floor((Date.now() - Date.parse(svc.started_at)) / 1000)
            : null
          : r && !r.exited
            ? Math.floor((Date.now() - r.startedAt) / 1000)
            : null;
      return { ...svc, url: url(svc), uptime_secs };
    },
    async restoreAll() {
      shuttingDown = false;
      const all = ctx().store.all("services").filter((s) => s.desired === "running");
      await Promise.allSettled(
        all.map((s) =>
          byIdLock(s, async () => {
            if (runners.has(s.id)) return;
            sys(s.id, "restoring after daemon start");
            return bringUp(s.id, DEFAULT_WAIT_SECS);
          }),
        ),
      );
    },
    url,
    envFor,
    resolve,
    allocatePort,
    async shutdown() {
      shuttingDown = true;
      for (const t of timers.values()) clearTimeout(t);
      timers.clear();
      const rs = [...runners.entries()];
      await Promise.all(
        rs.map(async ([id, r]) => {
          await killRunner(r);
          runners.delete(id);
          patch(id, { status: "stopped", pid: null });
        }),
      );
    },
  };
}
