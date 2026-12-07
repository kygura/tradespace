import type { Envelope } from "./core/result.ts";

export interface ClientOpts {
  /** e.g. http://localhost:7070 or https://api.example.com */
  baseUrl: string;
  token?: string;
  /** Override fetch (tests). */
  fetch?: typeof fetch;
}

export interface RemoteTool {
  name: string;
  base_name: string;
  description: string;
  destructive: boolean;
  input_schema: Record<string, unknown>;
}

type Args = Record<string, unknown>;

/** Typed client for an Outpost daemon's REST API. Every call answers the tool envelope (never throws on status). */
export class OutpostClient {
  readonly baseUrl: string;
  private token: string;
  private f: typeof fetch;

  constructor(opts: ClientOpts) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.token = opts.token ?? "";
    this.f = opts.fetch ?? fetch;
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return { ...(this.token ? { authorization: `Bearer ${this.token}` } : {}), ...extra };
  }

  /** Call a tool by base or prefixed name. Transport errors come back as status failed. */
  async call(name: string, args: Args = {}): Promise<Envelope> {
    let res: Response;
    try {
      res = await this.f(`${this.baseUrl}/v1/tools/${encodeURIComponent(name)}`, {
        method: "POST",
        headers: this.headers({ "content-type": "application/json" }),
        body: JSON.stringify(args),
      });
    } catch (e) {
      return { status: "failed", error: { code: "unreachable", message: `Cannot reach ${this.baseUrl}: ${e instanceof Error ? e.message : e}` } };
    }
    const text = await res.text();
    try {
      const body = JSON.parse(text) as Envelope;
      if (body && typeof body.status === "string") return body;
    } catch {}
    return { status: "failed", error: { code: `http_${res.status}`, message: text.slice(0, 500) || res.statusText } };
  }

  async toolsInfo(): Promise<{ prefix: string; tools: RemoteTool[] }> {
    const res = await this.f(`${this.baseUrl}/v1/tools`, { headers: this.headers() });
    if (!res.ok) throw new Error(`GET /v1/tools: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
    return (await res.json()) as { prefix: string; tools: RemoteTool[] };
  }

  async tools(): Promise<RemoteTool[]> {
    return (await this.toolsInfo()).tools;
  }

  async health(): Promise<boolean> {
    try {
      return (await this.f(`${this.baseUrl}/healthz`)).ok;
    } catch {
      return false;
    }
  }

  /** Follow a call that answered running until it finishes (execution_get, 45 s at a time). */
  async settle(env: Envelope, maxSecs = 1800): Promise<Envelope> {
    const until = Date.now() + maxSecs * 1000;
    let cur = env;
    while (cur.status === "running" && cur.execution_id && Date.now() < until) {
      cur = await this.executionGet(cur.execution_id, 45);
    }
    return cur;
  }

  /** PUT bytes to an upload_url (the token in the URL is the auth). */
  async putUpload(uploadUrl: string, body: Uint8Array | Blob | string, contentType = "application/octet-stream"): Promise<Response> {
    return this.f(uploadUrl, { method: "PUT", headers: { "content-type": contentType }, body: body as BodyInit });
  }

  // Typed helpers for the common tools.
  info() {
    return this.call("info");
  }
  executionGet(id: string, wait_secs = 30) {
    return this.call("execution_get", { id, wait_secs });
  }
  serverCreate(a: { name: string; template?: string; size?: string; volume?: string; wait?: boolean } & Args) {
    return this.call("server_create", a);
  }
  serverExec(a: { id: string; command: string[]; timeout_secs?: number } & Args) {
    return this.call("server_exec", a);
  }
  serviceStart(
    a: { server: string; name: string; dir: string; command: string; env?: string[]; kind?: string; port?: number; public?: boolean; health_path?: string; wait_secs?: number } & Args,
  ) {
    return this.call("service_start", a);
  }
  serviceStatus(id: string) {
    return this.call("service_status", { id });
  }
  serviceRestart(id: string) {
    return this.call("service_restart", { id });
  }
  deploy(a: Args) {
    return this.call("deploy", a);
  }
  plan(a: { path: string; answers?: unknown[]; write?: boolean } & Args) {
    return this.call("plan", a);
  }
  logs(a: { deployment_id: string; kind?: string; tail?: number } & Args) {
    return this.call("logs", a);
  }
  uploadCreate(a: { archive?: boolean; name?: string; deploy?: boolean; workspace?: string; bucket?: string; path?: string } & Args) {
    return this.call("upload_create", a);
  }
  /** wait: seconds (0-50) to wait for the file to arrive and its deploy to finish. */
  uploadGet(id: string, wait = 45) {
    return this.call("upload_get", { id, wait });
  }
  up(a: Args) {
    return this.call("up", a);
  }
  jobCreate(a: Args) {
    return this.call("job_create", a);
  }
  jobRun(name: string, wait = true) {
    return this.call("job_run", { name, wait });
  }
  appList() {
    return this.call("app_list");
  }
}
