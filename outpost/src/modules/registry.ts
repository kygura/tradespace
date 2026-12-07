import type { Ctx, ToolDef } from "../core/context.ts";

/**
 * Late-bound tool lookup so a module can call another module's tool (manifest `up` creates databases, buckets and
 * jobs through their tools) without importing that module. runtime.ts (builder D) calls setRegistry once.
 */
let registry = new Map<string, ToolDef>();

export function setRegistry(map: Map<string, ToolDef> | Record<string, ToolDef> | ToolDef[]): void {
  if (map instanceof Map) registry = map;
  else if (Array.isArray(map)) registry = new Map(map.map((t) => [t.name, t]));
  else registry = new Map(Object.entries(map));
}

export function getTool(name: string): ToolDef | undefined {
  return registry.get(name);
}

/** Validate args with the tool's schema (so defaults apply) and run it. Throws what the tool throws. */
export async function callTool(ctx: Ctx, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const tool = registry.get(name);
  if (!tool) throw new Error(`tool ${name} is not registered`);
  const parsed = tool.input.parse(args);
  return tool.run(parsed as never, ctx);
}
