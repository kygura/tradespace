/** Persisted records. Every record has id, created_at and updated_at; names are lowercase-hyphen and unique per kind. */
interface Base {
  id: string;
  created_at: string;
  updated_at: string;
}

/** Runtime templates, same names as Ample's. The template picks the docker image; the local driver ignores it. */
export type Template =
  | "empty"
  | "bun-1"
  | "node-22"
  | "node-24"
  | "python-3.12"
  | "ubuntu-24.04"
  | (string & {});

/**
 * A "server": an isolated root where commands and services run. Local driver: a directory
 * (`<home>/servers/<id>/root`) whose absolute paths map under it (/srv/app → <root>/srv/app). Docker driver: one
 * long-lived container on the host network, volumes bind-mounted.
 */
export interface ServerRec extends Base {
  name: string;
  template: Template;
  size: string;
  driver: "local" | "docker";
  /** Host path of the server root (local) or the container name (docker). */
  root: string;
  /** name:/mount/path pairs; data lives in <home>/volumes/<name>. */
  volumes: { name: string; mount: string }[];
  state: "running" | "stopped" | "destroyed";
  /** Keep-awake holds. Outpost never pauses servers; holds are recorded for parity and shown in status. */
  holds: { reason: string; until: string }[];
}

export type ServiceKind = "web" | "worker" | "static";

/** A supervised process (Ample calls the id a deployment id: dep_...). Apps from `deploy` are services too. */
export interface ServiceRec extends Base {
  name: string;
  /** Human title (app rename --title). */
  title?: string;
  /** Extra hostnames: <link>.<domain>; the last 3 previous links keep working. */
  links: string[];
  server_id: string;
  kind: ServiceKind;
  /** Directory as the user named it (absolute inside the server). */
  dir: string;
  command: string;
  env: Record<string, string>;
  port: number | null;
  public: boolean;
  health_path: string;
  /** desired: what the supervisor aims for; status: what it observed. */
  desired: "running" | "stopped";
  status: "starting" | "running" | "crashed" | "stopped" | "backoff";
  pid: number | null;
  restarts: number;
  last_exit: { code: number | null; signal: string | null; at: string } | null;
  started_at: string | null;
  /** Set when created by deploy: the app record and current release. */
  app_id?: string;
  release_id?: string;
  /** Static sites: directory served by the proxy, no process. */
  static_root?: string;
  /** Secret injected as OUTPOST_JOB_TOKEN / AMPLE_JOB_TOKEN; HTTP jobs send it back in a header. */
  job_token: string;
}

/** A release: one content-addressed build of a workspace. */
export interface ReleaseInfo {
  id: string;
  digest: string;
  dir: string;
  created_at: string;
  stack: string;
  install?: string;
  build?: string;
  start?: string;
  status: "building" | "live" | "failed" | "superseded";
  error?: string;
}

/** A deployed app: workspace source → releases → one service. */
export interface AppRec extends Base {
  name: string;
  workspace_id: string;
  service_id: string;
  server_id: string;
  releases: ReleaseInfo[];
  /** Saved deploy options (env, public, kind, databases, links, port...), reused by later deploys. */
  options: Record<string, unknown>;
  databases: Record<string, string>;
}

/** Source tree on disk at <home>/workspaces/<id>/src. */
export interface WorkspaceRec extends Base {
  name: string;
  dir: string;
  from_app?: string;
  /** Name it deploys under (upload --archive --name). */
  deploy_name?: string;
}

export interface BucketRec extends Base {
  name: string;
  dir: string;
  quota_mb: number;
  public: boolean;
  access_key: string;
  secret_key: string;
  region: string;
}

export type Engine = "sqlite" | "postgres" | "mysql" | "redis" | "mongodb";

export interface DatabaseRec extends Base {
  name: string;
  engine: Engine;
  /** Connection string injected as DATABASE_URL (or the bound key). */
  url: string;
  /** sqlite: file path; docker engines: container name. */
  location: string;
  size: string;
  state: "ready" | "provisioning" | "failed";
  bound_to: string[];
  error?: string;
}

export interface JobRec extends Base {
  name: string;
  service_id: string;
  schedule?: string;
  timezone: string;
  every_secs?: number;
  command?: string;
  /** "POST /tasks/report" */
  request?: string;
  retries: number;
  timeout_secs: number;
  next_run_at: string | null;
  enabled: boolean;
}

export interface JobRunRec extends Base {
  job_id: string;
  trigger: "schedule" | "manual";
  status: "running" | "succeeded" | "failed";
  attempt: number;
  exit_code: number | null;
  http_status?: number;
  output: string;
  started_at: string;
  finished_at: string | null;
  error?: string;
}

export interface UploadRec extends Base {
  /** Secret part of upload_url / page_url. */
  token: string;
  target: { workspace_id?: string; bucket_id?: string; path?: string; archive?: boolean; name?: string; deploy?: boolean };
  expires_at: string;
  state: "waiting" | "received" | "deployed" | "failed";
  bytes?: number;
  result?: Record<string, unknown>;
}

export interface EmailRec extends Base {
  /** service id of the app it belongs to; the app-level config lives under kind "config". */
  app_id: string;
  kind: "config" | "message" | "template";
  data: Record<string, unknown>;
}

export interface ExecutionRec extends Base {
  key: string;
  tool: string;
  status: "running" | "done";
  result: Record<string, unknown> | null;
}
