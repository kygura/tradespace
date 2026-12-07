import { existsSync, realpathSync, statSync } from "node:fs";
import { extname, join, resolve as resolvePath, sep } from "node:path";
import type { Server, ServerWebSocket, WebSocketHandler } from "bun";
import type { Ctx } from "../core/context.ts";
import type { ServiceRec } from "../core/types.ts";

/**
 * Public reverse proxy.
 *
 * Routes: Host `<name or link>.<domain>`, or path `/s/<name>/...` (prefix stripped, X-Forwarded-Prefix set), or
 * `/b/<bucket>/<key>` for published buckets (files read from BucketRec.dir/<key>). Static services are served from
 * their static_root with an index.html fallback (SPA). Upstream port is read from the service record on every
 * request, so a blue/green switch is atomic.
 *
 * WebSockets: pass the Bun server and use `websocket` as Bun.serve's websocket handler:
 *   const p = createProxy(ctx);
 *   Bun.serve({ port, fetch: (req, srv) => p.fetch(req, srv), websocket: p.websocket });
 * Without the server argument an upgrade request is proxied as plain HTTP (which upstreams will usually refuse).
 */

const HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "http2-settings",
]);

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
  ".wasm": "application/wasm",
  ".woff2": "font/woff2",
  ".map": "application/json",
};

interface WsData {
  upstream: string;
  headers: Record<string, string>;
  protocols: string[];
  peer?: WebSocket;
  queue: (string | ArrayBuffer | Uint8Array)[];
}

const json = (status: number, code: string, message: string) =>
  Response.json({ error: { code, message } }, { status, headers: { "cache-control": "no-store" } });

function stripHop(h: Headers): Headers {
  const out = new Headers();
  const extra = new Set((h.get("connection") ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean));
  h.forEach((v, k) => {
    if (!HOP.has(k) && !extra.has(k)) out.append(k, v);
  });
  return out;
}

/** Join a URL path under root; null if it escapes (or contains NUL / encoded separators that resolve outside). */
export function safeJoin(root: string, urlPath: string): string | null {
  let p: string;
  try {
    p = decodeURIComponent(urlPath);
  } catch {
    return null;
  }
  if (p.includes("\0")) return null;
  const base = resolvePath(root);
  const full = resolvePath(base, `.${p.startsWith("/") ? "" : "/"}${p}`);
  if (full !== base && !full.startsWith(base + sep)) return null;
  return full;
}

function fileResponse(path: string, method: string): Response {
  const f = Bun.file(path);
  const type = MIME[extname(path).toLowerCase()] ?? f.type ?? "application/octet-stream";
  return new Response(method === "HEAD" ? null : f, { headers: { "content-type": type, "content-length": String(f.size) } });
}

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

/** Real path must also stay under root (symlinks). */
function inside(root: string, p: string): boolean {
  try {
    const r = realpathSync(root);
    const f = realpathSync(p);
    return f === r || f.startsWith(r + sep);
  } catch {
    return false;
  }
}

function serveStatic(root: string, path: string, req: Request): Response {
  if (req.method !== "GET" && req.method !== "HEAD") return json(405, "method_not_allowed", "Static sites answer GET and HEAD.");
  if (!existsSync(root)) return json(503, "service_unavailable", "Static root is missing.");
  const full = safeJoin(root, path);
  if (!full) return json(400, "bad_path", "Invalid path.");
  const cands = [full, join(full, "index.html")];
  for (const c of cands) if (isFile(c) && inside(root, c)) return fileResponse(c, req.method);
  // SPA fallback: extension-less paths (or HTML navigations) get index.html.
  const accept = req.headers.get("accept") ?? "";
  const spa = join(root, "index.html");
  if ((!extname(path) || accept.includes("text/html")) && isFile(spa)) return fileResponse(spa, req.method);
  return json(404, "not_found", `No file ${path}.`);
}

export function createProxy(ctx: Ctx): {
  fetch(req: Request, server?: Server<WsData>, clientIp?: string): Promise<Response>;
  websocket: WebSocketHandler<WsData>;
} {
  function byLabel(label: string): ServiceRec | undefined {
    const all = ctx.store.all("services");
    return all.find((s) => s.name === label) ?? all.find((s) => s.links.includes(label));
  }

  function route(req: Request, url: URL): { svc?: ServiceRec; path: string; prefix: string } | Response {
    const host = (req.headers.get("x-forwarded-host") ?? req.headers.get("host") ?? url.host).split(",")[0]!.trim().toLowerCase().replace(/:\d+$/, "");
    const domain = ctx.config.domain.toLowerCase();
    if (domain && host.endsWith(`.${domain}`)) {
      const label = host.slice(0, -(domain.length + 1));
      if (!label.includes(".")) {
        const svc = byLabel(label);
        if (svc) return { svc, path: url.pathname, prefix: "" };
      }
    }
    const m = url.pathname.match(/^\/s\/([a-z0-9-]+)(\/.*)?$/);
    if (m) {
      const svc = byLabel(m[1]!);
      if (!svc) return json(404, "not_found", `No service ${m[1]}.`);
      if (m[2] === undefined) return Response.redirect(`${url.pathname}/${url.search}`, 308);
      return { svc, path: m[2], prefix: `/s/${m[1]}` };
    }
    return { path: url.pathname, prefix: "" };
  }

  function bucket(req: Request, url: URL): Response | null {
    const m = url.pathname.match(/^\/b\/([a-z0-9-]+)\/(.+)$/);
    if (!m) return null;
    const b = ctx.store.find("buckets", m[1]!);
    if (!b || !b.public) return json(404, "not_found", `No published bucket ${m[1]}.`);
    if (req.method !== "GET" && req.method !== "HEAD") return json(405, "method_not_allowed", "Buckets answer GET and HEAD here.");
    const full = safeJoin(b.dir, `/${m[2]}`);
    if (!full) return json(400, "bad_path", "Invalid key.");
    if (!isFile(full) || !inside(b.dir, full)) return json(404, "not_found", `No object ${m[2]}.`);
    return fileResponse(full, req.method);
  }

  function upstreamHeaders(req: Request, url: URL, prefix: string, clientIp?: string): Headers {
    const h = stripHop(req.headers);
    const origHost = req.headers.get("host") ?? url.host;
    h.delete("host");
    const prior = req.headers.get("x-forwarded-for");
    if (clientIp) h.set("x-forwarded-for", prior ? `${prior}, ${clientIp}` : clientIp);
    if (!h.has("x-forwarded-proto")) h.set("x-forwarded-proto", url.protocol.replace(":", ""));
    if (!h.has("x-forwarded-host")) h.set("x-forwarded-host", origHost);
    if (prefix) h.set("x-forwarded-prefix", prefix);
    return h;
  }

  async function handle(req: Request, server?: Server<WsData>, clientIp?: string): Promise<Response> {
    const url = new URL(req.url);
    const b = bucket(req, url);
    if (b) return b;
    const r = route(req, url);
    if (r instanceof Response) return r;
    const { svc, path, prefix } = r;
    if (!svc) return json(404, "not_found", "No service matches this host or path.");
    if (svc.kind === "static") {
      if (!svc.static_root || svc.desired !== "running") return json(503, "service_unavailable", `${svc.name} is not serving.`);
      return serveStatic(svc.static_root, path, req);
    }
    if (svc.port == null || svc.status === "stopped" || svc.desired !== "running") {
      return json(503, "service_unavailable", `${svc.name} is ${svc.status}.`);
    }
    const ip = clientIp ?? (server?.requestIP(req)?.address || undefined);
    const headers = upstreamHeaders(req, url, prefix, ip);
    const target = `http://127.0.0.1:${svc.port}${path}${url.search}`;

    if (server && (req.headers.get("upgrade") ?? "").toLowerCase() === "websocket") {
      const protocols = (req.headers.get("sec-websocket-protocol") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
      const fwd: Record<string, string> = {};
      headers.forEach((v, k) => {
        if (!k.startsWith("sec-websocket-")) fwd[k] = v;
      });
      const ok = server.upgrade(req, {
        data: { upstream: target.replace(/^http/, "ws"), headers: fwd, protocols, queue: [] } satisfies WsData,
        headers: protocols[0] ? { "sec-websocket-protocol": protocols[0] } : undefined,
      });
      return ok ? (undefined as unknown as Response) : json(400, "bad_upgrade", "WebSocket upgrade failed.");
    }

    try {
      // decompress:false passes compressed bodies through untouched (headers stay truthful); duplex for streaming.
      const init = {
        method: req.method,
        headers,
        body: req.method === "GET" || req.method === "HEAD" ? undefined : req.body,
        redirect: "manual",
        decompress: false,
        duplex: "half",
      };
      const res = await fetch(target, init as RequestInit);
      return new Response(res.body, { status: res.status, statusText: res.statusText, headers: stripHop(res.headers) });
    } catch (e) {
      return json(503, "service_unavailable", `${svc.name} did not answer: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  const websocket: WebSocketHandler<WsData> = {
    open(ws: ServerWebSocket<WsData>) {
      const d = ws.data;
      // Bun's WebSocket client accepts headers as a second-argument option.
      const peer = new WebSocket(d.upstream, { headers: d.headers, protocols: d.protocols } as unknown as string[]);
      peer.binaryType = "arraybuffer";
      d.peer = peer;
      peer.onopen = () => {
        for (const m of d.queue.splice(0)) peer.send(m);
      };
      peer.onmessage = (ev) => {
        ws.send(ev.data as string | ArrayBuffer);
      };
      peer.onclose = (ev) => ws.close(ev.code === 1005 || ev.code === 1006 ? 1000 : ev.code, ev.reason);
      peer.onerror = () => ws.close(1011, "upstream error");
    },
    message(ws, msg) {
      const p = ws.data.peer;
      if (p && p.readyState === WebSocket.OPEN) p.send(msg);
      else ws.data.queue.push(msg);
    },
    close(ws, code, reason) {
      const p = ws.data.peer;
      if (p && (p.readyState === WebSocket.OPEN || p.readyState === WebSocket.CONNECTING)) {
        try {
          p.close(code === 1005 || code === 1006 ? 1000 : code, reason);
        } catch {
          p.close();
        }
      }
    },
  };

  return { fetch: handle, websocket };
}
