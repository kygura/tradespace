import { join, resolve } from "node:path";

/** Daemon configuration, all from the environment so one binary serves any host. */
export interface Config {
  /** Root of all state: state.json, servers/, workspaces/, buckets/, releases/, logs/. */
  home: string;
  /** Control-plane listen address (REST API, MCP over HTTP, upload PUTs). */
  apiHost: string;
  apiPort: number;
  /** Public reverse-proxy listen port. Services are routed by Host header `<name>.<domain>` or path `/s/<name>/`. */
  proxyPort: number;
  /** Base domain for service URLs, e.g. apps.example.com → https://desk.apps.example.com. Empty: path routing only. */
  domain: string;
  /** Scheme + host the outside world uses to reach the proxy, e.g. https://apps.example.com. */
  publicBase: string;
  /** Scheme + host the outside world uses to reach the API (upload links). */
  apiBase: string;
  /** Bearer tokens accepted by the API and MCP. Empty list = refuse every request (never open by default). */
  tokens: string[];
  /** Tool name prefix: "outpost" (outpost_server_exec) or "ample" for drop-in compatibility with Ample prompts. */
  toolPrefix: string;
  /** Default server driver: "local" (directory sandbox) or "docker" (one container per server). */
  driver: "local" | "docker";
  /** First port handed out to services that don't ask for one. */
  portRangeStart: number;
  /** Seconds a tool call may run before it answers status "running" with an execution_id. */
  softTimeoutSecs: number;
  /** Optional Resend API key for real email sends; without it every send is captured as a test. */
  resendApiKey: string;
}

function num(v: string | undefined, d: number): number {
  const n = Number(v);
  return Number.isFinite(n) && v !== undefined && v !== "" ? n : d;
}

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const home = resolve(env.OUTPOST_HOME || join(process.cwd(), ".outpost"));
  const apiPort = num(env.OUTPOST_API_PORT, 7070);
  const proxyPort = num(env.OUTPOST_PROXY_PORT, 8080);
  const domain = (env.OUTPOST_DOMAIN || "").trim();
  return {
    home,
    apiHost: env.OUTPOST_API_HOST || "127.0.0.1",
    apiPort,
    proxyPort,
    domain,
    publicBase: (env.OUTPOST_PUBLIC_BASE || (domain ? `https://${domain}` : `http://localhost:${proxyPort}`)).replace(/\/$/, ""),
    apiBase: (env.OUTPOST_API_BASE || `http://localhost:${apiPort}`).replace(/\/$/, ""),
    tokens: (env.OUTPOST_TOKEN || "").split(",").map((t) => t.trim()).filter(Boolean),
    toolPrefix: env.OUTPOST_TOOL_PREFIX || "outpost",
    driver: env.OUTPOST_DRIVER === "docker" ? "docker" : "local",
    portRangeStart: num(env.OUTPOST_PORT_RANGE_START, 20000),
    softTimeoutSecs: num(env.OUTPOST_SOFT_TIMEOUT_SECS, 45),
    resendApiKey: env.RESEND_API_KEY || "",
  };
}

export const paths = (c: Config) => ({
  state: join(c.home, "state.json"),
  servers: join(c.home, "servers"),
  workspaces: join(c.home, "workspaces"),
  releases: join(c.home, "releases"),
  buckets: join(c.home, "buckets"),
  databases: join(c.home, "databases"),
  uploads: join(c.home, "uploads"),
  logs: join(c.home, "logs"),
  volumes: join(c.home, "volumes"),
});
