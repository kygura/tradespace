import { existsSync, lstatSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Config } from "../core/config.ts";
import { paths } from "../core/config.ts";
import type { Driver, ExecResult, Proc, SpawnOpts } from "../core/context.ts";
import { fail, needsInput } from "../core/result.ts";
import type { ServerRec } from "../core/types.ts";

/**
 * Server drivers.
 *
 * local: a server is a directory, <home>/servers/<id>/root. Absolute in-server paths map under it for cwd and
 *   hostPath, but there is NO chroot: commands see the real filesystem, and absolute paths written inside a
 *   *command* are not rewritten (only cwd is). Callers that take Ample-style commands ("cd /srv/app && ...") can use
 *   `localizeCommand` to rewrite `cd <abs>` and a leading absolute program path. Volumes keep their data in
 *   <home>/volumes/<name> and appear as a symlink at <root><mount>.
 * docker: one long-lived container per server (`outpost-<name>`, host network, volumes bind-mounted). Files outside
 *   volumes are only reachable through exec.
 */

/** Spawned processes also expose how they died, beyond the Proc contract. */
export type ProcExt = Proc & { readonly signal: string | null };

const KILL_GRACE_MS = 5000;
const MAX_CAPTURE = 4 * 1024 * 1024;
const HAS_SETSID = !!Bun.which("setsid");

export function shq(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** Normalize an absolute in-server path; throws needs_input on a `..` that climbs above "/". */
export function normalizeServerPath(p: string): string {
  if (p.includes("\0")) throw needsInput("invalid_path", "Path contains a NUL byte.");
  const out: string[] = [];
  for (const seg of p.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (!out.length) throw needsInput("path_escape", `Path ${p} climbs above the server root.`);
      out.pop();
    } else out.push(seg);
  }
  return `/${out.join("/")}`;
}

/** Root of a server on the host for the local driver; the container name for docker. */
export function serverRoot(config: Config, driver: "local" | "docker", id: string, name: string): string {
  return driver === "docker" ? containerName(name) : join(paths(config).servers, id, "root");
}

function localRoot(config: Config, server: ServerRec): string {
  return server.driver === "local" && server.root ? server.root : join(paths(config).servers, server.id, "root");
}

/** Map an absolute in-server path under a root (local driver). */
export function mapUnder(root: string, p: string): string {
  const n = normalizeServerPath(p);
  return n === "/" ? root : join(root, n);
}

/**
 * Rewrite absolute dirs in a shell command for the local driver: `cd /abs` (at the start or after `&&`, `||`, `;`)
 * and a leading absolute program path (`/srv/app/run.sh ...`). Other absolute paths are left alone.
 */
export function localizeCommand(command: string, map: (p: string) => string): string {
  let out = command.replace(/(^|&&|\|\||;)(\s*)cd(\s+)(\/[^\s;&|'"]*)/g, (_m, sep, sp1, sp2, p) => `${sep}${sp1}cd${sp2}${shq(map(p))}`);
  out = out.replace(/^(\s*)(\/[^\s;&|'"]+)/, (_m, sp, p) => `${sp}${shq(map(p))}`);
  return out;
}

/** Read a byte stream fully (capped) as text. */
async function collect(stream: ReadableStream<Uint8Array> | null | undefined): Promise<string> {
  if (!stream) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const c of stream) {
    if (size < MAX_CAPTURE) {
      chunks.push(c);
      size += c.byteLength;
    }
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Call cb for each line of a stream (the last partial line too). */
async function lines(stream: ReadableStream<Uint8Array> | null | undefined, cb: (line: string) => void): Promise<void> {
  if (!stream) return;
  const dec = new TextDecoder();
  let buf = "";
  for await (const c of stream) {
    buf += dec.decode(c, { stream: true });
    let i: number;
    while ((i = buf.indexOf("\n")) >= 0) {
      cb(buf.slice(0, i).replace(/\r$/, ""));
      buf = buf.slice(i + 1);
    }
    if (buf.length > 64 * 1024) {
      cb(buf);
      buf = "";
    }
  }
  buf += dec.decode();
  if (buf) cb(buf);
}

function stdinOf(s: SpawnOpts["stdin"]) {
  return s === undefined ? ("ignore" as const) : new Response(s as BodyInit);
}

function sigName(s: number | string | null | undefined): string | null {
  if (s === null || s === undefined) return null;
  return typeof s === "number" ? `SIG${s}` : s;
}

/** A Proc over a Bun subprocess with line-buffered output. `killer` delivers signals (group kill, docker kill...). */
function makeProc(sub: Bun.Subprocess<"ignore" | Response, "pipe", "pipe">, killer: (sig: NodeJS.Signals) => void): ProcExt {
  const listeners: ((s: "stdout" | "stderr", l: string) => void)[] = [];
  const early: ["stdout" | "stderr", string][] = [];
  const emit = (s: "stdout" | "stderr", l: string) => {
    if (!listeners.length) {
      if (early.length < 5000) early.push([s, l]);
      return;
    }
    for (const cb of listeners) cb(s, l);
  };
  const out = lines(sub.stdout, (l) => emit("stdout", l));
  const err = lines(sub.stderr, (l) => emit("stderr", l));
  const exited = sub.exited.then(async () => {
    await Promise.race([Promise.allSettled([out, err]), Bun.sleep(1000)]);
    return sub.signalCode ? null : sub.exitCode;
  });
  return {
    pid: sub.pid,
    exited,
    get signal() {
      return sigName(sub.signalCode);
    },
    kill: (sig: NodeJS.Signals = "SIGTERM") => killer(sig),
    onLine(cb) {
      listeners.push(cb);
      if (listeners.length === 1) for (const [s, l] of early.splice(0)) cb(s, l);
    },
  };
}

function killGroup(sub: { pid: number; exitCode: number | null; signalCode: unknown }, sig: NodeJS.Signals) {
  if (sub.exitCode !== null || sub.signalCode !== null) {
    // Leader is gone; children may still hold the group.
    if (HAS_SETSID) try { process.kill(-sub.pid, sig); } catch {}
    return;
  }
  try {
    if (HAS_SETSID) process.kill(-sub.pid, sig);
    else process.kill(sub.pid, sig);
  } catch {
    try { process.kill(sub.pid, sig); } catch {}
  }
}

/** Wait for exit with a SIGTERM → 5 s → SIGKILL timeout, collecting output. */
async function runToEnd(
  sub: Bun.Subprocess<"ignore" | Response, "pipe", "pipe">,
  killer: (sig: NodeJS.Signals) => void,
  timeoutSecs: number | undefined,
  t0: number,
): Promise<ExecResult> {
  let timed_out = false;
  const timers: ReturnType<typeof setTimeout>[] = [];
  if (timeoutSecs && timeoutSecs > 0) {
    timers.push(
      setTimeout(() => {
        timed_out = true;
        killer("SIGTERM");
        timers.push(setTimeout(() => killer("SIGKILL"), KILL_GRACE_MS));
      }, timeoutSecs * 1000),
    );
  }
  const [stdout, stderr] = await Promise.all([collect(sub.stdout), collect(sub.stderr), sub.exited]);
  await sub.exited;
  for (const t of timers) clearTimeout(t);
  return {
    exit_code: sub.signalCode ? null : sub.exitCode,
    signal: sigName(sub.signalCode),
    stdout,
    stderr,
    timed_out,
    duration_ms: Date.now() - t0,
  };
}

/**
 * Rewrite absolute paths under the given roots (as whole tokens: after start, whitespace, =, :, or an opening quote)
 * to host paths. Paths already under the server root are left alone, so the rewrite is idempotent.
 */
export function localizeServerPaths(command: string, roots: string[], map: (p: string) => string): string {
  const uniq = [...new Set(roots.filter((r) => r.startsWith("/") && r.length > 1).map((r) => r.replace(/\/+$/, "")))];
  if (!uniq.length) return command;
  const alt = uniq.map((r) => r.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  const re = new RegExp(`(^|[\\s=:'"(])((?:${alt})(?:/[^\\s;&|'"()]*)?)(?=$|[\\s;&|'")])`, "g");
  const root = map("/").replace(/\/+$/, "");
  return command.replace(re, (m, pre: string, p: string) => (p === root || p.startsWith(`${root}/`) ? m : `${pre}${map(p)}`));
}

/** Folders a server's commands conventionally use; on the local driver they live under the server root. */
export const SERVER_DIRS = ["/srv", "/data", "/app", "/workspace"];

export function createLocalDriver(config: Config): Driver {
  const volDir = (name: string) => join(paths(config).volumes, name);

  const hostPath = (server: ServerRec, p: string) => mapUnder(localRoot(config, server), p);

  function envFor(server: ServerRec, env?: Record<string, string>): Record<string, string> {
    const root = localRoot(config, server);
    return { PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin", HOME: root, ...(env ?? {}), SERVER_ROOT: root };
  }

  /**
   * No chroot locally, so every command, from exec, services, jobs and builds alike, is rewritten: `cd /abs`, a
   * leading absolute program, and any path under the server folders (/srv, /data, /app, volume mounts) in the
   * `sh -c` script and in env values now point into the server root. Without this, `mkdir -p /data/desk` would
   * write to the host's /data.
   */
  function localize(server: ServerRec, argv: string[], env?: Record<string, string>) {
    const map = (p: string) => hostPath(server, p);
    const roots = [...SERVER_DIRS, ...server.volumes.map((v) => v.mount)];
    const fix = (c: string) => localizeServerPaths(localizeCommand(c, map), roots, map);
    const outArgv = argv.length >= 3 && /^(\/bin\/|\/usr\/bin\/)?(ba)?sh$/.test(argv[0]!) && argv[1] === "-c" ? [argv[0]!, "-c", fix(argv[2]!), ...argv.slice(3)] : argv;
    const outEnv = env ? Object.fromEntries(Object.entries(env).map(([k, v]) => [k, localizeServerPaths(v, roots, map)])) : env;
    return { argv: outArgv, env: outEnv };
  }

  function start(server: ServerRec, rawArgv: string[], rawOpts: SpawnOpts) {
    const { argv, env } = localize(server, rawArgv, rawOpts.env);
    const opts = { ...rawOpts, env };
    const cwd = hostPath(server, opts.cwd ?? "/");
    if (!existsSync(cwd)) throw needsInput("dir_not_found", `Directory ${opts.cwd ?? "/"} does not exist on server ${server.name}.`);
    const sub = Bun.spawn(HAS_SETSID ? ["setsid", ...argv] : argv, {
      cwd,
      env: envFor(server, opts.env),
      stdin: stdinOf(opts.stdin),
      stdout: "pipe",
      stderr: "pipe",
    });
    return { sub, killer: (sig: NodeJS.Signals) => killGroup(sub, sig) };
  }

  return {
    kind: "local",
    async create(server) {
      const root = localRoot(config, server);
      mkdirSync(root, { recursive: true });
      for (const v of server.volumes) {
        const data = volDir(v.name);
        mkdirSync(data, { recursive: true });
        const link = mapUnder(root, v.mount);
        if (link === root) throw needsInput("invalid_volume", "A volume cannot be mounted at /.");
        mkdirSync(dirname(link), { recursive: true });
        let present = false;
        try {
          lstatSync(link);
          present = true;
        } catch {}
        if (!present) symlinkSync(data, link, "dir");
      }
    },
    async destroy(server) {
      // Only the server's own directory; volume data in <home>/volumes survives.
      rmSync(join(paths(config).servers, server.id), { recursive: true, force: true });
    },
    hostPath,
    async exec(server, command, opts = {}) {
      const t0 = Date.now();
      const argv = typeof command === "string" ? ["sh", "-c", command] : command;
      if (!argv.length) throw needsInput("invalid_command", "Empty command.");
      const { sub, killer } = start(server, argv, opts);
      return runToEnd(sub, killer, opts.timeoutSecs, t0);
    },
    spawn(server, command, opts = {}) {
      const { sub, killer } = start(server, ["sh", "-c", command], opts);
      let timer: ReturnType<typeof setTimeout> | undefined;
      if (opts.timeoutSecs) {
        timer = setTimeout(() => {
          killer("SIGTERM");
          setTimeout(() => killer("SIGKILL"), KILL_GRACE_MS).unref?.();
        }, opts.timeoutSecs * 1000);
        sub.exited.then(() => clearTimeout(timer));
      }
      return makeProc(sub, killer);
    },
  };
}

// ---------------------------------------------------------------- docker

const IMAGES: Record<string, string> = {
  "bun-1": "oven/bun:1",
  "node-22": "node:22",
  "node-24": "node:24",
  "python-3.12": "python:3.12-slim",
  "ubuntu-24.04": "ubuntu:24.04",
  empty: "ubuntu:24.04",
};

export function dockerImageFor(template: string): string {
  return IMAGES[template] ?? (template.includes(":") || template.includes("/") ? template : "ubuntu:24.04");
}

export function containerName(serverName: string): string {
  return `outpost-${serverName}`;
}

export function dockerRunArgs(config: Config, server: ServerRec): string[] {
  const args = ["docker", "run", "-d", "--name", containerName(server.name), "--network", "host", "--restart", "unless-stopped"];
  args.push("--label", `outpost.server=${server.id}`);
  for (const v of server.volumes) args.push("-v", `${join(paths(config).volumes, v.name)}:${normalizeServerPath(v.mount)}`);
  args.push(dockerImageFor(server.template), "sleep", "infinity");
  return args;
}

function envArgs(env?: Record<string, string>): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(env ?? {})) out.push("-e", `${k}=${v}`);
  return out;
}

/**
 * `docker exec` argv that records the in-container pid in /tmp/outpost-<tag>.pid, so the process can be signalled
 * later (killing the local docker client would not stop it).
 */
export function dockerExecArgs(server: ServerRec, command: string | string[], opts: SpawnOpts, tag: string): string[] {
  const pidfile = `/tmp/outpost-${tag}.pid`;
  const args = ["docker", "exec"];
  if (opts.stdin !== undefined) args.push("-i");
  args.push("-w", normalizeServerPath(opts.cwd ?? "/"), ...envArgs(opts.env), containerName(server.name));
  if (typeof command === "string") args.push("sh", "-c", `echo $$ > ${pidfile}; exec sh -c ${shq(command)}`);
  else args.push("sh", "-c", `echo $$ > ${pidfile}; exec "$@"`, "sh", ...command);
  return args;
}

export function dockerKillArgs(server: ServerRec, tag: string, sig: NodeJS.Signals): string[] {
  const s = sig.replace(/^SIG/, "");
  const f = `/tmp/outpost-${tag}.pid`;
  return ["docker", "exec", containerName(server.name), "sh", "-c", `kill -${s} -- -$(cat ${f}) 2>/dev/null || kill -${s} $(cat ${f})`];
}

/** Host path for an in-container path: only inside a volume mount; otherwise use exec. */
export function dockerHostPath(config: Config, server: ServerRec, p: string): string {
  const n = normalizeServerPath(p);
  for (const v of server.volumes) {
    const m = normalizeServerPath(v.mount);
    if (n === m || n.startsWith(`${m}/`)) return join(paths(config).volumes, v.name, n.slice(m.length));
  }
  throw needsInput("use_exec", `${p} is inside the container of server ${server.name}, not on a volume; read or write it with server_exec.`);
}

let tagSeq = 0;
const newTag = () => `${process.pid}-${Date.now().toString(36)}-${(tagSeq++).toString(36)}`;

export function createDockerDriver(config: Config): Driver {
  async function docker(args: string[]): Promise<ExecResult> {
    const t0 = Date.now();
    const sub = Bun.spawn(args, { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    return runToEnd(sub, (s) => sub.kill(s), 300, t0);
  }

  function start(server: ServerRec, command: string | string[], opts: SpawnOpts) {
    const tag = newTag();
    const sub = Bun.spawn(dockerExecArgs(server, command, opts, tag), {
      stdin: stdinOf(opts.stdin),
      stdout: "pipe",
      stderr: "pipe",
    });
    const killer = (sig: NodeJS.Signals) => {
      Bun.spawn(dockerKillArgs(server, tag, sig), { stdout: "ignore", stderr: "ignore" });
      if (sig === "SIGKILL") setTimeout(() => sub.kill("SIGKILL"), 1000);
    };
    return { sub, killer };
  }

  return {
    kind: "docker",
    async create(server) {
      for (const v of server.volumes) mkdirSync(join(paths(config).volumes, v.name), { recursive: true });
      const name = containerName(server.name);
      const inspect = await docker(["docker", "inspect", "-f", "{{.State.Running}}", name]);
      if (inspect.exit_code === 0) {
        if (inspect.stdout.trim() !== "true") await docker(["docker", "start", name]);
        return;
      }
      const r = await docker(dockerRunArgs(config, server));
      if (r.exit_code !== 0) throw fail("docker_failed", `docker run failed: ${r.stderr.trim() || r.stdout.trim()}`);
    },
    async destroy(server) {
      await docker(["docker", "rm", "-f", containerName(server.name)]);
    },
    hostPath: (server, p) => dockerHostPath(config, server, p),
    async exec(server, command, opts = {}) {
      const t0 = Date.now();
      const { sub, killer } = start(server, command, opts);
      return runToEnd(sub, killer, opts.timeoutSecs, t0);
    },
    spawn(server, command, opts = {}) {
      const { sub, killer } = start(server, command, opts);
      if (opts.timeoutSecs) {
        const timer = setTimeout(() => {
          killer("SIGTERM");
          setTimeout(() => killer("SIGKILL"), KILL_GRACE_MS);
        }, opts.timeoutSecs * 1000);
        sub.exited.then(() => clearTimeout(timer));
      }
      return makeProc(sub, killer);
    },
  };
}

export function createDrivers(config: Config): { local: Driver; docker: Driver } {
  return { local: createLocalDriver(config), docker: createDockerDriver(config) };
}
