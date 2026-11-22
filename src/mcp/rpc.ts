// The MCP wire protocol both servers in this repo speak (the desk's /api/mcp and the radar watch's /mcp): Streamable
// HTTP, stateless, JSON responses only (no SSE stream, no session id). Implements initialize, ping, tools/list and
// tools/call; each server brings its own tools and auth.

export const SUPPORTED_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

export type McpToolListing = { name: string; title?: string; description: string; inputSchema: Record<string, unknown>; annotations?: Record<string, unknown> };

export type McpServer = {
  info: { name: string; title?: string; version: string };
  instructions: string;
  list: () => McpToolListing[];
  /** null when there is no such tool (or this caller can't see it). */
  call: (name: string, args: Record<string, unknown>) => Promise<{ ok: boolean; body: unknown } | null>;
};

type Rpc = { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> };

const rpcResult = (id: Rpc["id"], result: unknown) => ({ jsonrpc: "2.0", id: id ?? null, result });
export const rpcError = (id: Rpc["id"], code: number, message: string) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });

async function one(msg: Rpc, server: McpServer): Promise<object | null> {
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") return rpcError(msg?.id, -32600, "Invalid Request");
  // Notifications (no id) get no answer.
  if (msg.id === undefined) return null;
  const p = msg.params ?? {};
  switch (msg.method) {
    case "initialize": {
      const asked = typeof p.protocolVersion === "string" ? p.protocolVersion : "";
      return rpcResult(msg.id, { protocolVersion: SUPPORTED_VERSIONS.includes(asked) ? asked : SUPPORTED_VERSIONS[0], capabilities: { tools: { listChanged: false } }, serverInfo: server.info, instructions: server.instructions });
    }
    case "ping":
      return rpcResult(msg.id, {});
    case "tools/list":
      return rpcResult(msg.id, { tools: server.list() });
    case "tools/call": {
      const args = p.arguments && typeof p.arguments === "object" && !Array.isArray(p.arguments) ? (p.arguments as Record<string, unknown>) : {};
      const r = await server.call(String(p.name), args);
      if (!r) return rpcError(msg.id, -32602, `Unknown tool: ${String(p.name)}`);
      const text = JSON.stringify(r.body, null, 2);
      return rpcResult(msg.id, { content: [{ type: "text", text }], ...(r.ok && r.body && typeof r.body === "object" && !Array.isArray(r.body) ? { structuredContent: r.body } : {}), isError: !r.ok });
    }
    default:
      return rpcError(msg.id, -32601, `Method not found: ${msg.method}`);
  }
}

export async function handleMcpRequest(req: Request, server: McpServer): Promise<Response> {
  const headers = { "content-type": "application/json", "cache-control": "no-store" };
  if (req.method === "GET" || req.method === "DELETE") return new Response(JSON.stringify(rpcError(null, -32000, "This server is stateless: POST JSON-RPC only, no SSE stream")), { status: 405, headers: { ...headers, allow: "POST" } });
  if (req.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return new Response(JSON.stringify(rpcError(null, -32700, "Parse error")), { status: 400, headers });
  }
  const msgs = Array.isArray(body) ? body : [body];
  // One after another, in the order sent: a call in a batch must see what the one before it changed.
  const out: object[] = [];
  for (const m of msgs) {
    const r = await one(m as Rpc, server);
    if (r != null) out.push(r);
  }
  if (!out.length) return new Response(null, { status: 202 });
  return new Response(JSON.stringify(Array.isArray(body) ? out : out[0]), { status: 200, headers });
}
