import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { common, dispatch } from "./core/dispatch.ts";
import type { Envelope } from "./core/result.ts";
import type { Runtime } from "./runtime.ts";
import { VERSION } from "./tools.ts";

/** Server instructions, modeled on Ample's so a model that learned one platform drives the other. */
export function instructions(prefix: string): string {
  const t = (n: string) => `${prefix}_${n}`;
  return [
    `Outpost tools run on a self-hosted Outpost daemon (an always-on Linux box the person owns). Everything you create lives on that box.`,
    `Two ways to run code. Managed: put source in a workspace (${t("workspace_create")}, ${t("workspace_write")}, or ${t("upload_create")} with archive for a local folder), then ${t("plan")}, resolve its questions with answers, and ${t("deploy")} (Outpost detects the stack, builds, keeps releases, switches traffic only after the new release is healthy).`,
    `Hands-on: ${t("server_create")} with a template such as bun-1, node-22 or python-3.12, ${t("server_exec")} to fetch and build, then ${t("service_start")} with the directory, start command and public true for a supervised process with a public URL; ${t("service_restart")} after changing its files.`,
    `A repo with outpost.toml (or ample.toml) is brought up in one call with ${t("up")} on its workspace.`,
    `Deploy is synchronous and content-addressed: call once and read the result, never poll by redeploying.`,
    `A call still working after about 45 seconds answers status running with an execution_id: the work goes on. Call ${t("execution_get")} with it (again while running) and never start the same call again. Pass an execution_key (8+ chars) on calls that change things: after a disconnect, the same execution_key returns the existing execution without repeating it.`,
    `Status needs_input: fix the arguments or manifest, or answer the plan's questions. Status needs_person: a limit only the person can lift; show them error.details.plan_limit.tell_person as written. Never delete, shrink or move their resources to get around a limit unless they ask.`,
    `Failures name the cause; ${t("logs")} has the rest.`,
    `For anything on a schedule, ${t("job_create")} on a deployed service (cron with timezone, or every 5m/1h; command or request "POST /path"), then ${t("job_run")} with wait to test it.`,
    `Outpost never sleeps or pauses anything: services, workers and background loops keep running with or without traffic, so no keep-awake is needed (${t("server_keep_awake")} only records a hold).`,
    `For app email: ${t("email_enable")}, ${t("email_status")}, ${t("email_preview")}; sends are captured as tests unless the daemon has a real provider key. Send only when asked; never retry with a new idempotency key.`,
    `${t("info")} shows the daemon's version, configuration and counts.`,
  ].join(" ");
}

export function envelopeContent(env: Envelope) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(env, null, 2) }],
    ...(env.status === "failed" ? { isError: true } : {}),
  };
}

/** One MCP server exposing every tool as `${prefix}_${name}`; calls go through dispatch (idempotency, soft timeout). */
export function buildMcpServer(rt: Runtime): McpServer {
  const prefix = rt.ctx.config.toolPrefix;
  const server = new McpServer({ name: "outpost", version: VERSION }, { instructions: instructions(prefix) });
  for (const tool of rt.tools.values()) {
    const name = `${prefix}_${tool.name}`;
    server.registerTool(
      name,
      {
        description: tool.description,
        inputSchema: tool.input.extend(common),
        annotations: { destructiveHint: Boolean(tool.destructive) },
      },
      async (args: unknown) => envelopeContent(await dispatch(rt.ctx, rt.tools, tool.name, args)),
    );
  }
  return server;
}
