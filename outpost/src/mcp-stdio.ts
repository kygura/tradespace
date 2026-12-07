#!/usr/bin/env bun
/**
 * MCP over stdio.
 *   bun src/mcp-stdio.ts                      embedded: runs an Outpost runtime in this process (state in OUTPOST_HOME)
 *   bun src/mcp-stdio.ts --remote <apiBase>   proxy: tools of a remote daemon over its REST API (OUTPOST_TOKEN)
 * The remote form is how Claude Code on a laptop drives Outpost on a VPS.
 */
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { OutpostClient } from "./client.ts";
import { envelopeContent, instructions } from "./mcp.ts";
import { VERSION } from "./tools.ts";

export function remoteArg(argv: string[]): string | null {
  const i = argv.indexOf("--remote");
  if (i < 0) return null;
  const v = argv[i + 1];
  return v && !v.startsWith("--") ? v : process.env.OUTPOST_URL || "http://localhost:7070";
}

/** A low-level MCP server whose tool list and calls are forwarded to a remote daemon's REST API. */
export async function buildRemoteServer(client: OutpostClient): Promise<Server> {
  const { prefix, tools } = await client.toolsInfo();
  const server = new Server({ name: "outpost", version: VERSION }, { capabilities: { tools: {} }, instructions: instructions(prefix) });
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    // Re-read so a daemon upgrade shows without restarting the client; fall back to the boot list.
    const list = await client.tools().catch(() => tools);
    return {
      tools: list.map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: { type: "object" as const, ...t.input_schema },
        annotations: { destructiveHint: t.destructive },
      })),
    };
  });
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const env = await client.call(req.params.name, (req.params.arguments ?? {}) as Record<string, unknown>);
    return envelopeContent(env);
  });
  return server;
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  const remote = remoteArg(argv);
  const transport = new StdioServerTransport();
  if (remote) {
    const token = process.env.OUTPOST_TOKEN || "";
    if (!token) process.stderr.write("outpost mcp: OUTPOST_TOKEN is not set; the daemon will refuse calls.\n");
    const server = await buildRemoteServer(new OutpostClient({ baseUrl: remote, token }));
    await server.connect(transport);
    return;
  }
  const { loadConfig, paths } = await import("./core/config.ts");
  const { createRuntime } = await import("./runtime.ts");
  const { buildMcpServer } = await import("./mcp.ts");
  const config = loadConfig();
  const rt = createRuntime(config, { storeFile: paths(config).state });
  await rt.ctx.services.restoreAll();
  rt.scheduler.start();
  const server = buildMcpServer(rt);
  const stop = async () => {
    rt.scheduler.stop();
    await rt.ctx.services.shutdown().catch(() => {});
    rt.store.flush();
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  process.stdin.on("end", () => void stop());
  await server.connect(transport);
}

if (import.meta.main) {
  main().catch((e) => {
    process.stderr.write(`outpost mcp: ${e instanceof Error ? e.message : e}\n`);
    process.exit(1);
  });
}
