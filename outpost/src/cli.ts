#!/usr/bin/env bun
/**
 * outpost daemon                      start the daemon (API + proxy)
 * outpost mcp [--remote <url>]        MCP over stdio (embedded, or proxied to a remote daemon)
 * outpost tools                       list tools
 * outpost up [dir] [--name n] [...]   upload a folder and deploy it (or apply its outpost.toml)
 * outpost <tool> [--flag value ...] [--json '{...}'] [-- argv...]
 * Env: OUTPOST_URL (default http://localhost:7070), OUTPOST_TOKEN.
 * Exit: 0 ok, 1 failed, 2 needs_input/needs_person, 3 running.
 */
import { existsSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { OutpostClient, type RemoteTool } from "./client.ts";
import type { Envelope } from "./core/result.ts";
import { slugify } from "./core/ids.ts";

type JsonSchema = { type?: string | string[]; anyOf?: JsonSchema[]; oneOf?: JsonSchema[]; items?: JsonSchema; properties?: Record<string, JsonSchema> };

export function exitCode(env: Pick<Envelope, "status">): number {
  switch (env.status) {
    case "ok":
      return 0;
    case "needs_input":
    case "needs_person":
      return 2;
    case "running":
      return 3;
    default:
      return 1;
  }
}

/** The JSON type of a schema property, looking through optional/nullable unions. */
export function schemaType(s: JsonSchema | undefined): string | undefined {
  if (!s) return undefined;
  if (typeof s.type === "string") return s.type;
  if (Array.isArray(s.type)) return s.type.find((t) => t !== "null");
  for (const alt of s.anyOf ?? s.oneOf ?? []) {
    const t = schemaType(alt);
    if (t && t !== "null") return t;
  }
  return undefined;
}

function itemsOf(s: JsonSchema | undefined): JsonSchema | undefined {
  if (!s) return undefined;
  if (s.items) return s.items;
  for (const alt of s.anyOf ?? s.oneOf ?? []) if (alt.items) return alt.items;
  return undefined;
}

const TRUE = new Set(["true", "1", "yes", "on"]);
const FALSE = new Set(["false", "0", "no", "off"]);

function coerce(v: string, type: string | undefined, sub?: JsonSchema): unknown {
  switch (type) {
    case "number":
    case "integer": {
      const n = Number(v);
      return Number.isFinite(n) ? n : v;
    }
    case "boolean":
      return TRUE.has(v.toLowerCase()) ? true : FALSE.has(v.toLowerCase()) ? false : v;
    case "object":
      try {
        return JSON.parse(v);
      } catch {
        return v;
      }
    case "array":
      if (v.trim().startsWith("[")) {
        try {
          return JSON.parse(v);
        } catch {}
      }
      return coerce(v, schemaType(sub));
    default:
      return v;
  }
}

/**
 * Turn `--kebab-flag value` pairs into snake_case tool arguments. `--flag=value` works too; a flag without a value
 * (or a boolean flag) is true; `--no-flag` is false; repeated flags and array-typed flags collect into arrays;
 * `--json '{...}'` supplies a base object; everything after `--` becomes `command` (argv). With the tool's JSON schema,
 * values are coerced to numbers, booleans and arrays.
 */
export function parseFlags(argv: string[], schema?: JsonSchema): { args: Record<string, unknown>; positionals: string[] } {
  const props = schema?.properties ?? {};
  const flags: Record<string, unknown> = {};
  const positionals: string[] = [];
  let base: Record<string, unknown> = {};
  /** Keys whose value is a list we built (as opposed to one value that happens to be an array). */
  const arrays = new Set<string>();
  const set = (key: string, value: unknown, explicitArray: boolean) => {
    if (key in flags) {
      const cur = flags[key];
      flags[key] = Array.isArray(cur) && arrays.has(key) ? [...cur, value] : [cur, value];
      arrays.add(key);
    } else {
      if (explicitArray) arrays.add(key);
      flags[key] = explicitArray ? [value] : value;
    }
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--") {
      flags.command = argv.slice(i + 1);
      break;
    }
    if (!a.startsWith("--") || a === "--") {
      positionals.push(a);
      continue;
    }
    let name = a.slice(2);
    let value: string | undefined;
    const eq = name.indexOf("=");
    if (eq >= 0) {
      value = name.slice(eq + 1);
      name = name.slice(0, eq);
    }
    const key = name.replace(/-/g, "_");
    if (key === "json") {
      const raw = value ?? argv[++i];
      if (raw === undefined) throw new Error("--json needs a JSON object");
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("--json must be a JSON object");
      base = { ...base, ...(parsed as Record<string, unknown>) };
      continue;
    }
    if (value === undefined && key.startsWith("no_") && !(key in props) && (key.slice(3) in props || !schema)) {
      flags[key.slice(3)] = false;
      continue;
    }
    const prop = props[key];
    const type = schemaType(prop);
    const isArray = type === "array" || key === "env";
    if (value === undefined) {
      const next = argv[i + 1];
      const nextIsValue = next !== undefined && !(next.startsWith("--") && next.length > 2);
      if (type === "boolean") {
        if (nextIsValue && (TRUE.has(next.toLowerCase()) || FALSE.has(next.toLowerCase()))) value = argv[++i];
        else {
          set(key, true, false);
          continue;
        }
      } else if (nextIsValue) value = argv[++i];
      else {
        set(key, true, isArray);
        continue;
      }
    }
    const v = value as string;
    const coerced = type === "array" ? coerce(v, "array", itemsOf(prop)) : coerce(v, type);
    if (type === "array" && Array.isArray(coerced)) {
      for (const item of coerced) set(key, item, true);
    } else set(key, coerced, isArray);
  }
  return { args: { ...base, ...flags }, positionals };
}

function client(): OutpostClient {
  return new OutpostClient({ baseUrl: process.env.OUTPOST_URL || "http://localhost:7070", token: process.env.OUTPOST_TOKEN || "" });
}

function print(env: unknown): void {
  process.stdout.write(`${JSON.stringify(env, null, 2)}\n`);
}

async function toolSchema(c: OutpostClient, name: string): Promise<RemoteTool | undefined> {
  try {
    const tools = await c.tools();
    const base = name.replace(/-/g, "_");
    return tools.find((t) => t.base_name === base || t.name === base);
  } catch {
    return undefined;
  }
}

/** Tar a folder (without node_modules, .git, env files), upload it, then deploy it or apply its manifest. */
export async function up(c: OutpostClient, argv: string[]): Promise<Envelope> {
  const { args, positionals } = parseFlags(argv);
  const dir = resolve(positionals[0] ?? ".");
  if (!existsSync(dir)) return { status: "needs_input", error: { code: "not_found", message: `No folder ${dir}` } };
  const manifest = ["outpost.toml", "ample.toml"].find((f) => existsSync(join(dir, f)));
  const name = typeof args.name === "string" ? args.name : slugify(basename(dir));
  delete args.name;

  const tar = Bun.spawn(
    ["tar", "-czf", "-", "--exclude=node_modules", "--exclude=.git", "--exclude=.env*", "--exclude=.outpost", "-C", dir, "."],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [bytes, err, code] = await Promise.all([new Response(tar.stdout).bytes(), new Response(tar.stderr).text(), tar.exited]);
  if (code !== 0) return { status: "failed", error: { code: "tar_failed", message: err.trim() || `tar exited ${code}` } };

  const created = await c.uploadCreate({ archive: true, name, deploy: !manifest, ...(manifest ? {} : args) });
  if (created.status !== "ok") return created;
  const uploadUrl = (created.upload_url ?? (created.upload as Record<string, unknown> | undefined)?.upload_url) as string | undefined;
  const uploadId = (created.id ?? created.upload_id ?? (created.upload as Record<string, unknown> | undefined)?.id) as string | undefined;
  if (!uploadUrl || !uploadId) return { status: "failed", error: { code: "bad_upload", message: "upload_create returned no upload_url/id", details: created } };

  const put = await c.putUpload(uploadUrl, bytes, "application/gzip");
  if (!put.ok) return { status: "failed", error: { code: "upload_failed", message: `PUT ${put.status}: ${(await put.text()).slice(0, 300)}` } };
  process.stderr.write(`uploaded ${bytes.length} bytes from ${dir}\n`);

  let got = await c.settle(await c.uploadGet(uploadId, 45));
  // upload_get with wait may still answer state waiting/received briefly while a deploy runs.
  for (let i = 0; i < 40 && got.status === "ok" && (got.state === "waiting" || (got.state === "received" && !manifest)); i++) {
    got = await c.settle(await c.uploadGet(uploadId, 45));
  }
  if (got.status !== "ok" || !manifest) return got;

  const result = (got.result ?? {}) as Record<string, unknown>;
  const target = (got.target ?? {}) as Record<string, unknown>;
  const workspace = (got.workspace_id ?? result.workspace_id ?? target.workspace_id ?? created.workspace_id) as string | undefined;
  if (!workspace) return { status: "failed", error: { code: "no_workspace", message: "The upload did not report a workspace to apply the manifest from.", details: got } };
  process.stderr.write(`applying ${manifest} from workspace ${workspace}\n`);
  return c.settle(await c.up({ path: workspace, ...args }));
}

const HELP = `outpost — self-hosted rented computer

  outpost daemon                       start the daemon
  outpost mcp [--remote <url>]         MCP over stdio
  outpost tools                        list tools
  outpost up [dir] [--name n]          upload a folder; deploy it or apply outpost.toml
  outpost <tool> [--flag v ...]        call a tool (kebab flags → snake args, repeat for arrays)
           [--json '{...}'] [-- argv]
Env: OUTPOST_URL (http://localhost:7070), OUTPOST_TOKEN
Exit: 0 ok · 1 failed · 2 needs input/person · 3 running`;

export async function main(argv = process.argv.slice(2)): Promise<number> {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") {
    process.stdout.write(`${HELP}\n`);
    return 0;
  }
  if (cmd === "version" || cmd === "--version") {
    const { VERSION } = await import("./tools.ts");
    process.stdout.write(`${VERSION}\n`);
    return 0;
  }
  if (cmd === "daemon") {
    const { main: daemon } = await import("./daemon.ts");
    await daemon();
    return -1; // keeps running
  }
  if (cmd === "mcp") {
    const { main: mcp } = await import("./mcp-stdio.ts");
    await mcp(rest);
    return -1;
  }
  const c = client();
  if (cmd === "tools") {
    const tools = await c.tools();
    if (rest.includes("--json")) print(tools);
    else for (const t of tools) process.stdout.write(`${t.name.padEnd(34)} ${(t.description.split(/(?<=\.)\s/)[0] ?? "").slice(0, 100)}\n`);
    return 0;
  }
  if (cmd === "up") {
    const env = await up(c, rest);
    print(env);
    return exitCode(env);
  }
  const tool = await toolSchema(c, cmd);
  const { args, positionals } = parseFlags(rest, tool?.input_schema as JsonSchema | undefined);
  if (positionals.length) {
    process.stderr.write(`outpost: unexpected argument(s) ${positionals.join(" ")}; pass values as --flag value\n`);
    return 2;
  }
  const env = await c.call(tool?.name ?? cmd.replace(/-/g, "_"), args);
  print(env);
  return exitCode(env);
}

if (import.meta.main) {
  main()
    .then((code) => {
      if (code >= 0) process.exit(code);
    })
    .catch((e) => {
      process.stderr.write(`outpost: ${e instanceof Error ? e.message : e}\n`);
      process.exit(1);
    });
}
