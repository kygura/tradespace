// The MCP server at /api/mcp: Streamable HTTP, stateless, JSON responses only (src/mcp/rpc.ts), which is all a
// serverless function can hold. Every request carries the bearer key. Lists and calls the same tools the REST routes use.
import type { KeyView } from "../core/auth.ts";
import { handleMcpRequest } from "../mcp/rpc.ts";
import { TOOLS, type Tool } from "./tools.ts";

export { SUPPORTED_VERSIONS } from "../mcp/rpc.ts";
const SERVER = { name: "tradespace", title: "Tradespace journal and Propr execution", version: "1.0.0" };
const INSTRUCTIONS =
  "Journal tools write and search his trading journal: search before adding, keep one idea per lesson, and pass the notes as raw (an edit pass cleans them). Propr tools read the prop account and place limit ladders under server-side risk limits; propr_place_ladder, propr_cancel and propr_close are dry runs unless dry_run is false.";

export type Invoke = (tool: Tool, args: Record<string, unknown>) => Promise<{ ok: boolean; status: number; body: unknown }>;

export const toolListing = (t: Tool) => ({
  name: t.name,
  title: t.title,
  description: `${t.description} (scope: ${t.scope})`,
  inputSchema: t.inputSchema,
  annotations: { title: t.title, readOnlyHint: t.readOnly, destructiveHint: !t.readOnly && t.scope === "trade:execute", openWorldHint: t.scope.startsWith("trade:") },
});

export function handleMcp(req: Request, key: KeyView, invoke: Invoke): Promise<Response> {
  const visible = () => TOOLS.filter((t) => key.scopes.includes(t.scope));
  return handleMcpRequest(req, {
    info: SERVER,
    instructions: INSTRUCTIONS,
    // Only the tools this key can call.
    list: () => visible().map(toolListing),
    call: async (name, args) => {
      // Any tool by name: the invoke checks the key's scope and answers a refusal as a tool error.
      const tool = TOOLS.find((t) => t.name === name);
      return tool ? invoke(tool, args) : null;
    },
  });
}
