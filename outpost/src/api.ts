import { createHash, timingSafeEqual } from "node:crypto";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import { common, dispatch } from "./core/dispatch.ts";
import type { ToolDef } from "./core/context.ts";
import type { Envelope, Status } from "./core/result.ts";
import { buildMcpServer } from "./mcp.ts";
import type { Runtime } from "./runtime.ts";
import { handleUpload } from "./modules/uploads.ts";
import { handleS3 } from "./modules/buckets.ts";
import { handleEmailApi } from "./modules/email.ts";

export interface ApiOpts {
  /** Accept requests without a token. Only for a loopback-bound daemon (OUTPOST_INSECURE_NO_AUTH=1). */
  noAuth?: boolean;
}

export interface ToolInfo {
  name: string;
  base_name: string;
  description: string;
  destructive: boolean;
  input_schema: Record<string, unknown>;
}

const STATUS_HTTP: Record<Status, number> = { ok: 200, running: 200, needs_input: 422, needs_person: 402, failed: 500 };

export function httpStatus(env: Envelope): number {
  return STATUS_HTTP[env.status] ?? 500;
}

const digest = (s: string) => createHash("sha256").update(s).digest();

/** Constant-time check of a presented token against every configured one (hashes make lengths equal). */
export function tokenMatches(presented: string, tokens: string[]): boolean {
  if (!presented) return false;
  const p = digest(presented);
  let ok = false;
  for (const t of tokens) if (timingSafeEqual(p, digest(t))) ok = true;
  return ok;
}

export function toolSchema(tool: ToolDef): Record<string, unknown> {
  try {
    return z.toJSONSchema(tool.input.extend(common), { io: "input", unrepresentable: "any" }) as Record<string, unknown>;
  } catch {
    return { type: "object" };
  }
}

export function listTools(rt: Runtime): ToolInfo[] {
  const prefix = rt.ctx.config.toolPrefix;
  return [...rt.tools.values()].map((t) => ({
    name: `${prefix}_${t.name}`,
    base_name: t.name,
    description: t.description,
    destructive: Boolean(t.destructive),
    input_schema: toolSchema(t),
  }));
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body, null, 2), { status, headers: { "content-type": "application/json", ...headers } });

const errorJson = (status: number, code: string, message: string) =>
  json({ status: status === 401 ? "needs_person" : "needs_input", error: { code, message } }, status);

/** REST + MCP control plane. */
export function createApi(rt: Runtime, opts: ApiOpts = {}) {
  const { ctx } = rt;
  let toolCache: ToolInfo[] | null = null;
  const tools = () => (toolCache ??= listTools(rt));

  function authorized(req: Request): boolean {
    if (opts.noAuth) return true;
    const h = req.headers.get("authorization") ?? "";
    const m = /^Bearer\s+(.+)$/i.exec(h.trim());
    return m ? tokenMatches(m[1]!.trim(), ctx.config.tokens) : false;
  }

  async function callTool(name: string, req: Request): Promise<Response> {
    let args: unknown = {};
    const text = await req.text();
    if (text.trim()) {
      try {
        args = JSON.parse(text);
      } catch {
        return errorJson(400, "invalid_json", "Body must be a JSON object of tool arguments.");
      }
    }
    if (args === null || typeof args !== "object" || Array.isArray(args)) {
      return errorJson(400, "invalid_json", "Body must be a JSON object of tool arguments.");
    }
    const env = await dispatch(ctx, rt.tools, name, args);
    if (env.status === "needs_input" && env.error?.code === "unknown_tool") return json(env, 404);
    return json(env, httpStatus(env));
  }

  function logStream(ref: string, req: Request, url: URL): Response {
    const svc = ctx.services.resolve(ref);
    if (!svc) return errorJson(404, "not_found", `No service named or with id "${ref}".`);
    const kind = url.searchParams.get("kind") || undefined;
    const tail = Math.max(0, Math.min(1000, Number(url.searchParams.get("tail") ?? 100) || 0));
    const enc = new TextEncoder();
    let unsub: (() => void) | null = null;
    let ping: ReturnType<typeof setInterval> | null = null;
    const cleanup = () => {
      unsub?.();
      unsub = null;
      if (ping) clearInterval(ping);
      ping = null;
    };
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const send = (s: string) => {
          try {
            controller.enqueue(enc.encode(s));
          } catch {
            cleanup();
          }
        };
        if (tail > 0) for (const e of ctx.logs.tail(svc.id, { kind, tail })) send(`data: ${JSON.stringify(e)}\n\n`);
        unsub = ctx.logs.subscribe(svc.id, (e) => {
          if (!kind || e.kind === kind) send(`data: ${JSON.stringify(e)}\n\n`);
        });
        ping = setInterval(() => send(`: ping\n\n`), 15_000);
        req.signal.addEventListener("abort", () => {
          cleanup();
          try {
            controller.close();
          } catch {}
        });
      },
      cancel() {
        cleanup();
      },
    });
    return new Response(stream, {
      headers: { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" },
    });
  }

  async function mcp(req: Request): Promise<Response> {
    // Stateless: a fresh server + transport per request; every tool call is self-contained.
    const server = buildMcpServer(rt);
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    try {
      return await transport.handleRequest(req);
    } finally {
      // JSON responses are complete once returned; release the per-request server.
      void server.close().catch(() => {});
    }
  }

  /** Caddy on-demand TLS check: only names under the configured domain get certificates. */
  function tlsAsk(url: URL): Response {
    const host = (url.searchParams.get("domain") ?? "").toLowerCase().replace(/\.$/, "");
    const d = ctx.config.domain.toLowerCase();
    const ok = Boolean(d) && (host === d || (host.endsWith(`.${d}`) && /^[a-z0-9.-]+$/.test(host)));
    return new Response(ok ? "ok" : "no", { status: ok ? 200 : 403 });
  }

  async function fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;
    try {
      if (path === "/healthz" && req.method === "GET") return json({ ok: true });
      if (path === "/tls-ask" && req.method === "GET") return tlsAsk(url);

      // Routes that carry their own auth.
      if (path.startsWith("/u/")) {
        const token = decodeURIComponent(path.slice(3).split("/")[0] ?? "");
        if (!token) return errorJson(404, "not_found", "No upload token in the URL.");
        return await handleUpload(ctx, req, token);
      }
      if (path === "/s3" || path.startsWith("/s3/")) return await handleS3(ctx, req);
      if (path === "/v1/email/send") return await handleEmailApi(ctx, req);

      if (!authorized(req)) {
        return json({ status: "needs_input", error: { code: "unauthorized", message: "Send Authorization: Bearer <OUTPOST_TOKEN>." } }, 401, {
          "www-authenticate": 'Bearer realm="outpost"',
        });
      }

      if (path === "/mcp") return await mcp(req);

      if (path === "/v1/tools" && req.method === "GET") return json({ prefix: ctx.config.toolPrefix, tools: tools() });

      const toolMatch = /^\/v1\/tools\/([A-Za-z0-9_-]+)$/.exec(path);
      if (toolMatch) {
        if (req.method !== "POST") return errorJson(405, "method_not_allowed", "POST tool arguments as JSON.");
        return await callTool(toolMatch[1]!.replace(/-/g, "_"), req);
      }

      const logMatch = /^\/v1\/logs\/([^/]+)\/stream$/.exec(path);
      if (logMatch && req.method === "GET") return logStream(decodeURIComponent(logMatch[1]!), req, url);

      return errorJson(404, "not_found", `No route ${req.method} ${path}.`);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      return json({ status: "failed", error: { code: "internal", message } }, 500);
    }
  }

  return { fetch };
}
