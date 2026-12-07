import { z } from "zod";
import type { Ctx, ToolDef } from "./context.ts";
import { newId } from "./ids.ts";
import { type Envelope, needsInput, toEnvelope } from "./result.ts";

/** Arguments every tool accepts, for Ample parity. workspace_id is accepted and ignored (one tenant per daemon). */
export const common = {
  execution_key: z.string().regex(/^[A-Za-z0-9_:-]{8,}$/).optional().describe("Unique 8+ chars (A-Za-z0-9-_:); a repeat returns the first call's execution instead of running again"),
  workspace_id: z.string().optional().describe("Accepted for Ample compatibility; ignored"),
};

const live = new Map<string, Promise<Envelope>>();

/** Run a tool by base name with execution tracking: idempotent per execution_key, "running" after the soft timeout. */
export async function dispatch(ctx: Ctx, tools: Map<string, ToolDef>, name: string, rawArgs: unknown): Promise<Envelope> {
  const base = stripPrefix(name, ctx.config.toolPrefix);
  const tool = tools.get(base);
  if (!tool) return toEnvelope(needsInput("unknown_tool", `No tool ${name}. List tools with GET /v1/tools.`));

  const schema = tool.input.extend(common);
  const parsed = schema.safeParse(rawArgs ?? {});
  if (!parsed.success) {
    return toEnvelope(needsInput("invalid_arguments", z.prettifyError(parsed.error), { issues: parsed.error.issues as unknown as Record<string, unknown> }));
  }
  const args = parsed.data as Record<string, unknown>;
  const key = args.execution_key as string | undefined;

  if (tool.untracked) return run(tool, args, ctx);

  if (key) {
    const prior = ctx.store.all("executions").find((e) => e.key === key);
    if (prior) {
      if (prior.tool !== base) {
        return toEnvelope(needsInput("execution_key_reused", `execution_key ${key} belongs to a ${prior.tool} call; use a new key.`));
      }
      if (prior.status === "done" && prior.result) return { ...(prior.result as Envelope), execution_id: prior.id, replayed: true };
      return { status: "running", execution_id: prior.id };
    }
  }

  const id = newId("exe");
  const now = ctx.now();
  ctx.store.put("executions", { id, key: key ?? id, tool: base, status: "running", result: null, created_at: now, updated_at: now });
  const p = run(tool, args, ctx).then((env) => {
    ctx.store.patch("executions", id, { status: "done", result: env });
    live.delete(id);
    return env;
  });
  live.set(id, p);

  const soft = ctx.config.softTimeoutSecs * 1000;
  const raced = await Promise.race([p, Bun.sleep(soft).then(() => null)]);
  if (raced === null) return { status: "running", execution_id: id };
  return { ...raced, execution_id: id };
}

async function run(tool: ToolDef, args: Record<string, unknown>, ctx: Ctx): Promise<Envelope> {
  try {
    const out = await tool.run(args as never, ctx);
    const { status, ...rest } = out;
    // A handler that returns a full envelope (deploy) passes through; any other `status` field (a service's
    // running/crashed, an email's captured) is the resource's state, never the call's, so it moves to `state`.
    if (status === "failed" || status === "needs_input" || status === "needs_person") return out as Envelope;
    return { status: "ok", ...(status !== undefined && status !== "ok" ? { state: status } : {}), ...rest } as Envelope;
  } catch (e) {
    return toEnvelope(e);
  }
}

/** Wait for an execution started earlier (execution_get). Never replays it. */
export async function awaitExecution(ctx: Ctx, id: string, waitSecs: number): Promise<Envelope> {
  const rec = ctx.store.get("executions", id) ?? ctx.store.all("executions").find((e) => e.key === id);
  if (!rec) throw needsInput("not_found", `No execution ${id}.`);
  if (rec.status === "done" && rec.result) return { ...(rec.result as Envelope), execution_id: rec.id };
  const p = live.get(rec.id);
  if (!p) {
    // Daemon restarted while it ran: the work is gone, say so instead of waiting forever.
    return { status: "failed", execution_id: rec.id, error: { code: "interrupted", message: "The daemon restarted while this ran. Check the resource's state, then run the call again with a new execution_key." } };
  }
  const r = await Promise.race([p, Bun.sleep(Math.min(45, Math.max(0, waitSecs)) * 1000).then(() => null)]);
  return r ? { ...r, execution_id: rec.id } : { status: "running", execution_id: rec.id };
}

export function stripPrefix(name: string, prefix: string): string {
  for (const p of [prefix, "outpost", "ample"]) if (name.startsWith(`${p}_`)) return name.slice(p.length + 1);
  return name;
}

/** Drop finished executions older than a week so state.json stays small. */
export function pruneExecutions(ctx: Ctx, maxAgeDays = 7): void {
  const cutoff = Date.now() - maxAgeDays * 86400_000;
  for (const e of ctx.store.all("executions")) {
    if (e.status === "done" && Date.parse(e.updated_at) < cutoff) ctx.store.delete("executions", e.id);
  }
}
