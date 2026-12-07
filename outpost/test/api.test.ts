import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";
import { createApi, tokenMatches } from "../src/api.ts";
import { exitCode, parseFlags } from "../src/cli.ts";
import { OutpostClient } from "../src/client.ts";
import { loadConfig } from "../src/core/config.ts";
import type { ToolDef } from "../src/core/context.ts";
import { authMode } from "../src/daemon.ts";
import { createRuntime, type Runtime } from "../src/runtime.ts";

const TOKEN = "test-token-123";
let home: string;
let rt: Runtime;
let server: ReturnType<typeof Bun.serve>;
let base: string;
let counter = 0;

const countInput = z.object({ label: z.string().default("x") });
const slowInput = z.object({ ms: z.number().default(800) });
const extraTools = [
  {
    name: "test_count",
    description: "Counts calls.",
    input: countInput,
    async run(args: z.infer<typeof countInput>) {
      counter += 1;
      return { n: counter, label: args.label };
    },
  },
  {
    name: "test_slow",
    description: "Sleeps.",
    input: slowInput,
    async run(args: z.infer<typeof slowInput>) {
      await Bun.sleep(args.ms);
      return { slept: args.ms };
    },
  },
] as unknown as ToolDef[];

const auth = { authorization: `Bearer ${TOKEN}` };
const post = (name: string, body: unknown, headers: Record<string, string> = auth) =>
  fetch(`${base}/v1/tools/${name}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "outpost-api-"));
  const config = loadConfig({ OUTPOST_HOME: home, OUTPOST_TOKEN: TOKEN, OUTPOST_SOFT_TIMEOUT_SECS: "0.3", OUTPOST_PROXY_PORT: "0" });
  rt = createRuntime(config, { extraTools });
  const api = createApi(rt);
  server = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 0, fetch: (req) => api.fetch(req) });
  base = `http://127.0.0.1:${server.port}`;
});

afterAll(async () => {
  server?.stop(true);
  rt?.scheduler.stop();
  await rt?.ctx.services.shutdown().catch(() => {});
  rmSync(home, { recursive: true, force: true });
});

describe("auth", () => {
  test("healthz is open", async () => {
    const r = await fetch(`${base}/healthz`);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ ok: true });
  });
  test("missing and wrong tokens are refused", async () => {
    expect((await fetch(`${base}/v1/tools`)).status).toBe(401);
    expect((await fetch(`${base}/v1/tools`, { headers: { authorization: "Bearer nope" } })).status).toBe(401);
    expect((await post("info", {}, {})).status).toBe(401);
    expect((await fetch(`${base}/mcp`, { method: "POST", body: "{}" })).status).toBe(401);
  });
  test("token compare", () => {
    expect(tokenMatches(TOKEN, ["a", TOKEN])).toBe(true);
    expect(tokenMatches("", [TOKEN])).toBe(false);
    expect(tokenMatches(TOKEN.slice(0, -1), [TOKEN])).toBe(false);
  });
  test("daemon refuses to start without a token unless loopback + insecure flag", () => {
    const none = loadConfig({ OUTPOST_HOME: home });
    expect(() => authMode(none, {})).toThrow();
    expect(authMode(none, { OUTPOST_INSECURE_NO_AUTH: "1" })).toEqual({ noAuth: true });
    const wide = loadConfig({ OUTPOST_HOME: home, OUTPOST_API_HOST: "0.0.0.0" });
    expect(() => authMode(wide, { OUTPOST_INSECURE_NO_AUTH: "1" })).toThrow();
  });
});

describe("rest", () => {
  test("GET /v1/tools lists prefixed names with schemas", async () => {
    const r = await fetch(`${base}/v1/tools`, { headers: auth });
    expect(r.status).toBe(200);
    const body = (await r.json()) as { prefix: string; tools: { name: string; input_schema: { properties: Record<string, unknown> } }[] };
    expect(body.prefix).toBe("outpost");
    const names = body.tools.map((t) => t.name);
    expect(names).toContain("outpost_execution_get");
    expect(names).toContain("outpost_info");
    expect(names).toContain("outpost_test_count");
    for (const n of names) expect(n.startsWith("outpost_")).toBe(true);
    const count = body.tools.find((t) => t.name === "outpost_test_count")!;
    expect(Object.keys(count.input_schema.properties)).toContain("execution_key");
  });

  test("info answers ok without secrets", async () => {
    const r = await post("outpost_info", {});
    expect(r.status).toBe(200);
    const env = (await r.json()) as Record<string, unknown>;
    expect(env.status).toBe("ok");
    expect(JSON.stringify(env)).not.toContain(TOKEN);
  });

  test("unknown tool 404, bad args 422, bad json 400", async () => {
    expect((await post("outpost_nope", {})).status).toBe(404);
    const bad = await post("test_slow", { ms: "soon" });
    expect(bad.status).toBe(422);
    expect(((await bad.json()) as { status: string }).status).toBe("needs_input");
    const r = await fetch(`${base}/v1/tools/info`, { method: "POST", headers: auth, body: "{nope" });
    expect(r.status).toBe(400);
  });

  test("execution_key makes a call idempotent", async () => {
    const before = counter;
    const a = (await (await post("outpost_test_count", { execution_key: "idem-key-0001" })).json()) as Record<string, unknown>;
    const b = (await (await post("outpost_test_count", { execution_key: "idem-key-0001" })).json()) as Record<string, unknown>;
    expect(a.status).toBe("ok");
    expect(b.status).toBe("ok");
    expect(b.replayed).toBe(true);
    expect(b.n).toBe(a.n);
    expect(b.execution_id).toBe(a.execution_id);
    expect(counter).toBe(before + 1);
    // Same key on a different tool is refused.
    const c = await post("outpost_test_slow", { ms: 1, execution_key: "idem-key-0001" });
    expect(c.status).toBe(422);
  });

  test("soft timeout answers running, execution_get finishes it", async () => {
    const r = await post("outpost_test_slow", { ms: 1200 });
    expect(r.status).toBe(200);
    const env = (await r.json()) as { status: string; execution_id: string };
    expect(env.status).toBe("running");
    expect(env.execution_id).toMatch(/^exe_/);
    const c = new OutpostClient({ baseUrl: base, token: TOKEN });
    const done = await c.executionGet(env.execution_id, 10);
    expect(done.status).toBe("ok");
    expect(done.slept).toBe(1200);
    expect(done.execution_id).toBe(env.execution_id);
    const missing = await c.executionGet("exe_missing", 0);
    expect(missing.status).toBe("needs_input");
  });

  test("log stream of an unknown service is 404", async () => {
    expect((await fetch(`${base}/v1/logs/nope/stream`, { headers: auth })).status).toBe(404);
  });
});

describe("mcp over http", () => {
  test("initialize, tools/list, tools/call", async () => {
    const client = new Client({ name: "test", version: "0.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: auth } });
    await client.connect(transport);
    expect(client.getInstructions()).toContain("outpost_execution_get");
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    expect(names).toContain("outpost_test_count");
    expect(names).toContain("outpost_info");
    const res = await client.callTool({ name: "outpost_test_count", arguments: { label: "mcp" } });
    const content = res.content as { type: string; text: string }[];
    const env = JSON.parse(content[0]!.text) as Record<string, unknown>;
    expect(env.status).toBe("ok");
    expect(env.label).toBe("mcp");
    expect(res.isError).toBeFalsy();
    await client.close();
  });
});

describe("cli", () => {
  const schema = {
    type: "object",
    properties: {
      name: { type: "string" },
      port: { type: "number" },
      public: { type: "boolean" },
      env: { type: "array", items: { type: "string" } },
      command: { type: "array", items: { type: "string" } },
      timeout_secs: { anyOf: [{ type: "integer" }, { type: "null" }] },
    },
  };
  test("kebab flags, coercion, repeats, json, argv", () => {
    const { args, positionals } = parseFlags(
      ["--name", "desk", "--port", "3000", "--public", "--env", "A=1", "--env", "B=2", "--timeout-secs=30", "--json", '{"name":"x","extra":1}', "--", "bun", "run", "desk"],
      schema,
    );
    expect(positionals).toEqual([]);
    expect(args).toEqual({ name: "desk", port: 3000, public: true, env: ["A=1", "B=2"], timeout_secs: 30, extra: 1, command: ["bun", "run", "desk"] });
  });
  test("without a schema: strings, bare flags true, repeats become arrays, --no-x false", () => {
    const { args, positionals } = parseFlags(["dir", "--tag", "a", "--tag", "b", "--wait", "--no-public", "--env", "K=V"]);
    expect(positionals).toEqual(["dir"]);
    expect(args).toEqual({ tag: ["a", "b"], wait: true, public: false, env: ["K=V"] });
  });
  test("single array flag and boolean values", () => {
    expect(parseFlags(["--env", "K=V", "--public", "false"], schema).args).toEqual({ env: ["K=V"], public: false });
    expect(parseFlags(["--command", '["ls","-la"]'], schema).args).toEqual({ command: ["ls", "-la"] });
  });
  test("exit codes", () => {
    expect(exitCode({ status: "ok" })).toBe(0);
    expect(exitCode({ status: "failed" })).toBe(1);
    expect(exitCode({ status: "needs_input" })).toBe(2);
    expect(exitCode({ status: "needs_person" })).toBe(2);
    expect(exitCode({ status: "running" })).toBe(3);
  });
});
