// prompts/routine.md and the files it opens (prompts/routine/): what they tell the routine to send is what code accepts.
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { AGENT_KEY_PATHS } from "../src/agent/api.ts";
import { ConjectureSchema } from "../src/desk/conjecture.ts";
import { checkMarkdown } from "../src/desk/frames.ts";
import { ReadSchema } from "../src/desk/inbox.ts";
import { parseRevisionInput } from "../src/thesis/contract.ts";
import { parseAck } from "../src/verdicts/ack.ts";
import { ASK_KINDS, cleanSources } from "../src/ask/service.ts";
import { DESK_KINDS } from "../src/watch/queue.ts";

const root = new URL("../", import.meta.url);
const read = (f: string) => readFileSync(new URL(f, root), "utf8");
const main = read("prompts/routine.md");
const refs = readdirSync(new URL("prompts/routine/", root)).map((f) => `prompts/routine/${f}`);
const file = (name: string) => read(`prompts/routine/${name}.md`);
/** The JSON example under a heading (or after a line that holds `after`). */
const example = (text: string, after: string) => {
  const at = text.indexOf(after);
  expect(at).toBeGreaterThan(-1);
  return JSON.parse(/```json\n([\s\S]*?)\n```/.exec(text.slice(at))![1]!) as Record<string, unknown>;
};

describe("the routine's prompt", () => {
  test("names every reference file, and only files that exist", () => {
    for (const f of refs) expect(main).toContain(f);
    for (const t of [main, ...refs.map(read)]) for (const [f] of t.matchAll(/(?:prompts|docs)\/[\w/-]+\.md/g)) expect([f, existsSync(new URL(f, root))]).toEqual([f, true]);
  });

  test("covers every desk event the queue can carry", () => {
    const events = file("events");
    expect(DESK_KINDS.filter((k) => !events.includes(`\`${k}\``) && !events.includes(`## ${k}`))).toEqual([]);
  });

  test("what already rang on the phone is read, not announced again; what did not is", () => {
    const summary = main.slice(main.indexOf("## Summary"));
    expect(summary).toContain("An item with `rang`");
    expect(summary).toContain("don't announce it again");
    expect(summary).toContain("An item without `rang` reached nobody yet");
    expect(main).not.toContain("only notice");
  });

  test("every agent route it names is one AGENT_KEY may reach", () => {
    const routes = [main, ...refs.map(read)].flatMap((t) => [...t.matchAll(/\/api\/v1\/[a-z][\w/<>. -]*/g)].map((m) => m[0].replace(/<[^>]*>/g, "x").trim()));
    expect(routes.length).toBeGreaterThan(20);
    expect(routes.filter((r) => !AGENT_KEY_PATHS.test(r))).toEqual([]);
  });

  test("its example bodies pass the server's own schemas", () => {
    const filled = (x: unknown) => JSON.parse(JSON.stringify(x).replaceAll(/<(live )?id>/g, "id1").replaceAll("<one line>", "one line of why").replaceAll("<ISO time of the source>", "2026-12-01T00:00:00Z")) as unknown;
    // "<id>" and "<one line>" stand for the routine's own text: an id's characters, a why of 10 or more.
    expect(parseAck(filled(example(file("api"), "## Ack and verdicts")) as Record<string, unknown>).ids).toEqual(["id1"]);
    expect(parseRevisionInput(filled(example(file("api"), "## Thesis")), "agent").addClaims[0]!.kind).toBe("invalidation");
    expect(ReadSchema.safeParse({ id: "S1", ...example(file("setups"), "/read` replaces") }).error).toBeUndefined();
    expect(ConjectureSchema.safeParse(filled(example(file("setups"), "3. `POST /api/v1/conjectures`"))).error).toBeUndefined();
  });

  test("the frame it describes is one the desk stores", () => {
    const header = /`(\| Level \|[^`]*)`/.exec(file("api"))![1]!;
    expect(checkMarkdown(`## Bias\nBTC: BIAS flat\n\n## Levels\n${header}\n|---|---|---|---|\n| range high | 100 | 10 | sweep |\n`)).toBeNull();
  });
});

describe("a question from the desk", () => {
  const ask = file("ask");
  test("the text the server fires is the one the prompt names, and its answer example fits", () => {
    expect(main).toContain("`ask <id> <kind>`");
    for (const k of ASK_KINDS) expect(ask).toContain(`\`${k}\``);
    expect(cleanSources(example(ask, "6. Answer with").sources)).toHaveLength(1);
  });
  test("no orders, and no trading setting by way of a pull request", () => {
    for (const w of ["orders", "guard", "limits", "account modes", "ample.toml", "workflows"]) expect(ask.slice(ask.indexOf("Never by this way"))).toContain(w);
  });
});
