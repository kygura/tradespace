// The one shared principle (src/principle.ts): word for word at the top of every live agent prompt and tool description,
// and the tool schemas an agent is told to use match what code accepts.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { PRINCIPLE } from "../src/principle.ts";
import { TOOLS, toolByName } from "../src/agent/tools.ts";
import { handleMcp, toolListing } from "../src/agent/mcp.ts";
import { SCREENER_SYSTEM, systemPrompt } from "../src/desk/prompt.ts";
import { dutyBlock } from "../src/desk/duties.ts";
import { VerdictSchema } from "../src/verdicts/record.ts";
import type { KeyView } from "../src/core/auth.ts";

const prompt = (f: string) => readFileSync(new URL(`../prompts/${f}`, import.meta.url), "utf8");

describe("flat is the default", () => {
  test("it says so in a few lines, for both sides, and never excuses an unmanaged position", () => {
    expect(PRINCIPLE.split(/\s+/).length).toBeLessThanOrEqual(60);
    for (const x of [/flat is the default/i, /noise/, /long or short alike/, /argue its way in/, /Doing nothing is a complete answer/, /already open is still managed/]) expect(PRINCIPLE).toMatch(x);
  });

  test("the prompt files open with it (after their title), exactly once", () => {
    for (const f of ["routine.md", "setup-decider.md", "brief.md"]) {
      const text = prompt(f);
      expect(text.replace(/^# .*\n+/, "").startsWith(`${PRINCIPLE}\n\n`)).toBe(true);
      expect(text.split(PRINCIPLE).length).toBe(2);
    }
  });

  test("the API decider and its screener open with it", () => {
    expect(systemPrompt([]).startsWith(PRINCIPLE)).toBe(true);
    expect(SCREENER_SYSTEM.startsWith(PRINCIPLE)).toBe(true);
  });

  test("every agent tool and the MCP instructions open with it", async () => {
    expect(TOOLS.length).toBeGreaterThan(30);
    for (const t of TOOLS) {
      expect(toolListing(t).description.startsWith(PRINCIPLE)).toBe(true);
      expect(t.description.split(PRINCIPLE).length).toBe(2);
    }
    const req = new Request("https://x/api/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) });
    const r = (await (await handleMcp(req, { scopes: [] } as unknown as KeyView, async () => ({ ok: true, status: 200, body: {} }))).json()) as { result: { instructions: string } };
    expect(r.result.instructions.startsWith(PRINCIPLE)).toBe(true);
  });

  test("nothing pulls the other way: no planned trade gets a pass, a big move asks for an answer and not a trade", () => {
    const d = prompt("setup-decider.md");
    expect(d).not.toMatch(/do not demand perfection/i);
    expect(d).not.toMatch(/take the setups he planned/i);
    expect(d).toContain("Shorts are as valid as longs.");
    expect(prompt("routine.md")).not.toContain("R:R of 3 or more");
    const duty = dutyBlock([{ coin: "BTC", dir: "up", reason: "+6%" }]);
    expect(duty).toContain("not a trade");
    expect(duty.indexOf("decline_required")).toBeLessThan(duty.indexOf("propose an entry"));
  });
});

describe("signals_ack tells an agent every field a verdict takes", () => {
  test("the listed verdict properties are the schema's own", () => {
    const props = (toolByName("signals_ack")!.inputSchema as { properties: { verdicts: { additionalProperties: { properties: Record<string, unknown> } } } }).properties.verdicts.additionalProperties.properties;
    expect(Object.keys(props).sort()).toEqual(Object.keys(VerdictSchema.shape).sort());
  });
});
