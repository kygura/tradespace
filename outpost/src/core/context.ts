import type { z } from "zod";
import type { Config } from "./config.ts";
import type { Store } from "./store.ts";
import type { ServerRec, ServiceRec } from "./types.ts";

/**
 * Contracts between modules. Each module implements one piece and reaches the others only through Ctx, so the
 * pieces can be built and tested on their own.
 */

export interface SpawnOpts {
  /** Absolute path inside the server (mapped by the driver). Default "/". */
  cwd?: string;
  env?: Record<string, string>;
  /** Kill after this many seconds (SIGTERM, then SIGKILL 5 s later). */
  timeoutSecs?: number;
  stdin?: string | Uint8Array;
}

export interface ExecResult {
  exit_code: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  timed_out: boolean;
  duration_ms: number;
}

/** A running child the supervisor watches. */
export interface Proc {
  pid: number | null;
  /** Resolves with the exit code (null if killed by signal). */
  exited: Promise<number | null>;
  kill(signal?: NodeJS.Signals): void;
  /** Line-buffered output; each line once. */
  onLine(cb: (stream: "stdout" | "stderr", line: string) => void): void;
}

/** How a server runs things. "local": a directory on this host. "docker": a container. */
export interface Driver {
  readonly kind: "local" | "docker";
  create(server: ServerRec): Promise<void>;
  destroy(server: ServerRec): Promise<void>;
  /** Host path for an absolute path inside the server (to read/write files directly). */
  hostPath(server: ServerRec, p: string): string;
  /** One shell command line (`sh -c`) or argv; waits for exit. */
  exec(server: ServerRec, command: string | string[], opts?: SpawnOpts): Promise<ExecResult>;
  /** Long-running process for the supervisor. */
  spawn(server: ServerRec, command: string, opts?: SpawnOpts): Proc;
}

export interface LogEntry {
  ts: string;
  /** "build" | "runtime" | "job" | "system" */
  kind: string;
  stream: "stdout" | "stderr" | "system";
  line: string;
}

/** Per-service logs: an in-memory ring plus an append-only file at <home>/logs/<service_id>.log (JSON lines). */
export interface Logs {
  append(serviceId: string, kind: string, stream: LogEntry["stream"], line: string): void;
  tail(serviceId: string, opts?: { kind?: string; tail?: number }): LogEntry[];
  subscribe(serviceId: string, cb: (e: LogEntry) => void): () => void;
}

export interface StartServiceInput {
  server_id: string;
  name: string;
  dir: string;
  command: string;
  env?: Record<string, string>;
  kind?: "web" | "worker" | "static";
  port?: number | null;
  public?: boolean;
  health_path?: string;
  wait_secs?: number;
  app_id?: string;
  release_id?: string;
  static_root?: string;
}

/** The supervisor. Implemented in modules/services.ts. */
export interface Services {
  /** Create or update (by server+name) and start; resolves once healthy (web) or running (worker), or throws. */
  start(input: StartServiceInput): Promise<ServiceRec>;
  restart(id: string, waitSecs?: number): Promise<ServiceRec>;
  stop(id: string): Promise<ServiceRec>;
  /** Stop and remove the record (files stay). */
  remove(id: string): Promise<void>;
  status(id: string): ServiceRec & { url: string | null; uptime_secs: number | null };
  /** Every service with desired=running is started again (daemon boot). */
  restoreAll(): Promise<void>;
  /** Public URL for a service, or null if private. */
  url(svc: ServiceRec): string | null;
  /** Environment a service's process gets (its env + PORT + OUTPOST_* + bound databases). Jobs reuse it. */
  envFor(svc: ServiceRec): Record<string, string>;
  /** Resolve id, name, link or URL to a service. */
  resolve(ref: string): ServiceRec | undefined;
  allocatePort(serviceId: string): number;
  shutdown(): Promise<void>;
}

/** Deploy pipeline. Implemented in modules/deploy.ts; used by uploads and file_put to redeploy. */
export interface Deployer {
  deploy(args: Record<string, unknown>): Promise<Record<string, unknown>>;
}

export interface Ctx {
  config: Config;
  store: Store;
  driver(kind?: "local" | "docker"): Driver;
  logs: Logs;
  services: Services;
  deployer: Deployer;
  /** Look up a server by id or name, or throw needs_input not_found. */
  server(ref: string): ServerRec;
  now(): string;
}

/** One tool, exposed identically over MCP, REST (POST /v1/tools/<name>) and the CLI. */
export interface ToolDef<S extends z.ZodObject = z.ZodObject> {
  /** Without prefix: "server_exec" → outpost_server_exec / ample_server_exec. */
  name: string;
  description: string;
  input: S;
  /** Destructive tools are marked so MCP clients can confirm. */
  destructive?: boolean;
  /** Tools that never need execution tracking (reads, execution_get). */
  untracked?: boolean;
  run(args: z.infer<S>, ctx: Ctx): Promise<Record<string, unknown>>;
}
