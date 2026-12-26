// The MCP server at /api/mcp: Streamable HTTP, stateless, JSON responses only (no SSE stream, no session id), which
// is all a serverless function can hold. Every request carries the bearer key. Implements initialize, ping, tools/list
// and tools/call over the same tool list the REST routes use.
import type { KeyView } from "../core/auth.ts";
import { PRINCIPLE } from "../principle.ts";
import { TOOLS, type Tool } from "./tools.ts";

export const SUPPORTED_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const SERVER = { name: "tradespace", title: "Tradespace journal, thesis ledger and Propr execution", version: "1.0.0" };
const INSTRUCTIONS =
  `${PRINCIPLE} ` +
  "Journal tools write and search his trading journal: search before adding, keep one idea per lesson, and pass the notes as raw (an edit pass cleans them). Thesis tools keep one living thesis per subject (docs/THESIS.md): thesis_read it before thesis_revise, submit at most one revision per subject per run, cite the URLs you read, and leave at least one invalidation claim whose check code can evaluate; closing is the operator's. Propr tools read the prop accounts and place limit ladders and single market or limit orders under server-side risk limits; name the account paper to practise at live prices with no real order (docs/algos.md). propr_place_ladder and propr_place_order fan out to every active account unless you name some in accounts, and total_risk_usd or risk_pct is a cap per account (a smaller account gets a smaller size). propr_place_ladder, propr_place_order, propr_cancel and propr_close are dry runs unless dry_run is false (propr_place_ladder defaults to a preview with the exact numbers per account), and an account that is not on auto (modes are per account, in the engine's mode store; dry is the default) only waits on the owner's desk (status \"proposed\") or sends nothing; you cannot approve it. Setup tools put his trade plans straight into the desk: setup_submit a plan (levels, stop, targets, accounts, trigger, expiry), setup_annotate it with narrative and data, setup_read the structured verdict the desk acts on at the trigger, and trade_fill, trade_close or trade_log to track trades. None of them sends an order: the desk loop decides at the trigger and routes by each account's mode (dry, approve, auto) behind its guards; desk_mode_set needs trade:execute.";

type Rpc = { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> };
export type Invoke = (tool: Tool, args: Record<string, unknown>) => Promise<{ ok: boolean; status: number; body: unknown }>;

const rpcResult = (id: Rpc["id"], result: unknown) => ({ jsonrpc: "2.0", id: id ?? null, result });
const rpcError = (id: Rpc["id"], code: number, message: string) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });

export const toolListing = (t: Tool) => ({
  name: t.name,
  title: t.title,
  description: `${t.description} (scope: ${t.scope})`,
  inputSchema: t.inputSchema,
  annotations: { title: t.title, readOnlyHint: t.readOnly, destructiveHint: !t.readOnly && t.scope === "trade:execute", openWorldHint: t.scope.startsWith("trade:") },
});

async function one(msg: Rpc, key: KeyView, invoke: Invoke): Promise<object | null> {
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") return rpcError(msg?.id, -32600, "Invalid Request");
  // Notifications (no id) get no answer.
  if (msg.id === undefined) return null;
  const p = msg.params ?? {};
  switch (msg.method) {
    case "initialize": {
      const asked = typeof p.protocolVersion === "string" ? p.protocolVersion : "";
      return rpcResult(msg.id, { protocolVersion: SUPPORTED_VERSIONS.includes(asked) ? asked : SUPPORTED_VERSIONS[0], capabilities: { tools: { listChanged: false } }, serverInfo: SERVER, instructions: (key.account ? `${INSTRUCTIONS} This key is tied to the account ${key.account}: every call acts there, a call that names no account uses it, and any other account is refused (paper is open).` : INSTRUCTIONS) + (key.limits ? ` The owner set limits on this key: ${JSON.stringify(key.limits)}. A call past them is refused.` : "") });
    }
    case "ping":
      return rpcResult(msg.id, {});
    case "tools/list":
      // Only the tools this key can call.
      return rpcResult(msg.id, { tools: TOOLS.filter((t) => key.scopes.includes(t.scope)).map(toolListing) });
    case "tools/call": {
      const tool = TOOLS.find((t) => t.name === p.name);
      if (!tool) return rpcError(msg.id, -32602, `Unknown tool: ${String(p.name)}`);
      const args = p.arguments && typeof p.arguments === "object" && !Array.isArray(p.arguments) ? (p.arguments as Record<string, unknown>) : {};
      const r = await invoke(tool, args);
      const text = JSON.stringify(r.body, null, 2);
      return rpcResult(msg.id, { content: [{ type: "text", text }], ...(r.ok && r.body && typeof r.body === "object" && !Array.isArray(r.body) ? { structuredContent: r.body } : {}), isError: !r.ok });
    }
    default:
      return rpcError(msg.id, -32601, `Method not found: ${msg.method}`);
  }
}

export async function handleMcp(req: Request, key: KeyView, invoke: Invoke): Promise<Response> {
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
  // One after another, in the order sent: calls in a batch that place or cancel orders must each see what the one
  // before it did to the account.
  const out: object[] = [];
  for (const m of msgs) {
    const r = await one(m as Rpc, key, invoke);
    if (r != null) out.push(r);
  }
  if (!out.length) return new Response(null, { status: 202 });
  return new Response(JSON.stringify(Array.isArray(body) ? out : out[0]), { status: 200, headers });
}
