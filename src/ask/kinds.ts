// The nine things the desk asks the Claude routine, each as what it reads and what its answer does. The prompts,
// schemas and checks are the ones the API path uses (src/research, src/intel, src/goals, src/branches, src/journal/vision.ts, src/say/agent.ts,
// src/core/editor.ts): only who answers differs. The one check that can't carry over is "this URL really came back from the
// search": the routine lists the pages it used and only their form is checked.
import { SIM_SYSTEM, SIM_TOOL, runSimTool, toMessages as simMessages, type ChatTurn, type SimDeps, type SimRun } from "../branches/chat.ts";
import { AgentJournal, type LaterEdit } from "../core/journal.ts";
import { EDIT_SCHEMA, STYLE_RULES, lintStyle, userTurn } from "../core/editor.ts";
import { GOAL_SYSTEM, REVISE_TOOL, goalAsk } from "../goals/chat.ts";
import { GoalNotFound, type GoalService } from "../goals/service.ts";
import { THESIS_SCHEMA, THESIS_SYSTEM } from "../intel/core/prompt.ts";
import type { Evidence, RegimeThesis } from "../intel/core/types.ts";
import { gatherThesis, keepThesis, type IntelDeps } from "../intel/run.ts";
import { IntelStore } from "../intel/store.ts";
import { newId } from "../journal/util.ts";
import { FIELDS_SCHEMA, VISION_PROMPT, cleanFields } from "../journal/vision.ts";
import type { MacroGate } from "../macro.ts";
import { gatherContext, type DeskContext } from "../research/context.ts";
import { NOTE_SCHEMA, NOTE_SYSTEM, buildNote } from "../research/note.ts";
import { PLAN_SCHEMA, PLAN_SYSTEM, buildPlanResearch, claimPlan, finishPlan, gatherPlanContext, type PlanContext } from "../research/plan.ts";
import { REVIEW_SCHEMA, REVIEW_SYSTEM, buildReview, reviewInput, type ReviewInput } from "../research/review.ts";
import type { ResearchDeps } from "../research/run.ts";
import { ResearchStore } from "../research/store.ts";
import { DESK_ONE_TOOL, DESK_SYSTEM, DESK_TOOL_NAME, deskDefs, deskHands, deskMessages, saidIn, type DeskDeps, type Step } from "../say/agent.ts";
import { AskClosed, ROUTINE_MODEL, type Ask, type AskHandler } from "./service.ts";

export type KindDeps = {
  /** The desk's data for research, and its stand-ins in tests. */
  research: ResearchDeps;
  collectFn?: IntelDeps["collectFn"];
  goals: GoalService;
  gate: () => Promise<MacroGate | null>;
  sim: SimDeps;
  desk: DeskDeps;
  now: () => number;
};

export type DeskInput = { turns: { role: "user" | "assistant"; text: string }[]; account: string };

/** The plan can't be researched now (already running, done, or tried twice). */
export class PlanBlocked extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409) {
    super(message);
  }
}

const schema = (s: unknown) => s as Record<string, unknown>;
const REPLY = { type: "object", additionalProperties: false, required: ["reply"], properties: { reply: { type: "string", description: "What you say to him, as he reads it on the page." } } };
const USAGE = { input_tokens: 0, output_tokens: 0, web_searches: 0 };
const reply = (answer: unknown): string => {
  const r = (answer as { reply?: unknown } | null)?.reply;
  if (typeof r !== "string" || !r.trim()) throw new Error("answer.reply is empty.");
  if (r.length > 12_000) throw new Error("answer.reply is over 12,000 characters.");
  return r.trim();
};
const inputOf = <T>(a: Ask) => a.brief!.input as T;

export function askKinds(d: KindDeps) {
  const { journal } = d.research;
  const kv = journal.kv;
  const iso = () => new Date(d.now()).toISOString();

  const note: AskHandler<null> = {
    async build() {
      const { ctx } = await gatherContext({ journal, env: d.research.env, now: d.now(), hlContextsFn: d.research.hlContextsFn, readRegimeFn: d.research.readRegimeFn });
      return { brief: { instructions: NOTE_SYSTEM, input: ctx, schema: schema(NOTE_SCHEMA), web: true } };
    },
    async apply(a, x) {
      const n = { id: newId(), created: iso(), model: ROUTINE_MODEL, ...buildNote(x.answer, x.sources, inputOf<DeskContext>(a)), usage: USAGE };
      await new ResearchStore(kv).saveNote(n);
      return { id: n.id };
    },
  };

  const review: AskHandler<null> = {
    build: async () => ({ brief: { instructions: REVIEW_SYSTEM, input: await reviewInput(journal, d.now()), schema: schema(REVIEW_SCHEMA) } }),
    async apply(a, x) {
      const r = { id: newId(), created: iso(), model: ROUTINE_MODEL, numbers: inputOf<ReviewInput>(a).numbers, ...buildReview(x.answer), usage: { input_tokens: 0, output_tokens: 0 } };
      await new ResearchStore(kv).saveReview(r);
      return { id: r.id };
    },
  };

  const plan: AskHandler<string> = {
    async build(id, ask) {
      const c = await claimPlan(id, journal, d.now(), ask.until);
      if (c.kind === "missing") throw new PlanBlocked("No such plan", 404);
      if (c.kind === "blocked") throw new PlanBlocked(c.error, c.status);
      try {
        const ctx = await gatherPlanContext(c.plan, d.research, d.now());
        return { brief: { instructions: PLAN_SYSTEM, input: ctx, schema: schema(PLAN_SCHEMA), web: true }, keep: { started: c.plan.research_started } };
      } catch (e) {
        await finishPlan(id, c.plan.research_started, journal, { error: "The desk’s data for this plan couldn’t be read." });
        throw e;
      }
    },
    async apply(a, x) {
      const research = { created: iso(), model: ROUTINE_MODEL, ...buildPlanResearch(x.answer, x.sources, inputOf<PlanContext>(a)), usage: USAGE };
      if (!(await finishPlan(a.subject!, (a.keep as { started: string }).started, journal, { research }))) throw new AskClosed("The plan was deleted meanwhile.");
      return null;
    },
    async failed(a, error, began) {
      const started = (a.keep as { started?: string } | null)?.started;
      if (started) await finishPlan(a.subject!, started, journal, { error, uncounted: !began });
    },
  };

  type ThesisKeep = { now: number; read: Evidence[]; previous: RegimeThesis | null };
  const thesis: AskHandler<null> = {
    async build() {
      const now = d.now();
      const g = await gatherThesis({ ...d.research, ...(d.collectFn ? { collectFn: d.collectFn } : {}) }, now);
      return { brief: { instructions: THESIS_SYSTEM, input: g.user, schema: schema(THESIS_SCHEMA), web: true }, keep: { now, read: g.read, previous: g.previous } satisfies ThesisKeep };
    },
    async apply(a, x) {
      const k = a.keep as ThesisKeep;
      const t = await keepThesis(x.answer, { ...k, now: d.now(), model: ROUTINE_MODEL, found: x.sources, usage: USAGE }, new IntelStore(kv));
      return { version: t.version };
    },
  };

  const changesOf = (a: Ask) => (Array.isArray(a.log) ? (a.log as string[]) : []);
  const goal: AskHandler<string> = {
    async build(text, ask) {
      const { messages } = await goalAsk(ask.subject!, text, { goals: d.goals, now: d.now, gate: d.gate });
      return { brief: { instructions: GOAL_SYSTEM, input: messages, schema: REPLY, tool: REVISE_TOOL } };
    },
    async tool(a, input) {
      try {
        const r = await d.goals.revise(a.subject!, input, "agent");
        return { out: { changes: r.changes, rev: r.goal.goal.headRev }, log: [...changesOf(a), ...r.changes] };
      } catch (e) {
        if (e instanceof GoalNotFound) throw new AskClosed("The goal was removed meanwhile.");
        return { out: { error: e instanceof Error ? e.message : String(e) } };
      }
    },
    async apply(a, x) {
      const text = reply(x.answer);
      const changes = changesOf(a);
      await d.goals.read(a.subject!).catch(() => {
        throw new AskClosed("The goal was removed meanwhile.");
      });
      await d.goals.store.appendChat(a.subject!, [
        { role: "user", text: a.question ?? "", at: a.createdAt },
        { role: "assistant", text, at: iso(), ...(changes.length && { changes }) },
      ]);
      return { reply: text, changes };
    },
  };

  const simulate: AskHandler<ChatTurn[]> = {
    build: async (turns) => ({ brief: { instructions: SIM_SYSTEM, input: simMessages(turns, d.now()), schema: REPLY, tool: SIM_TOOL } }),
    async tool(a, input) {
      const runs = (a.log ?? []) as SimRun[];
      const r = await runSimTool(`${a.id}-${runs.length + 1}`, input, d.sim);
      return { out: JSON.parse(r.content), ...(r.run ? { log: [...runs, r.run] } : {}) };
    },
    apply: async (a, x) => ({ reply: reply(x.answer), runs: a.log ?? [] }),
  };

  const screenshot: AskHandler<{ type: string; bytes: Uint8Array }> = {
    build: async (f) => ({ brief: { instructions: VISION_PROMPT, input: null, schema: schema(FIELDS_SCHEMA) }, image: { type: f.type, data: Buffer.from(f.bytes).toString("base64") } }),
    async apply(_, x) {
      if (!x.answer || typeof x.answer !== "object" || !("pair" in x.answer)) throw new Error("answer has no fields: send every field of the schema, null for what the image doesn't show.");
      return { fields: cleanFields(x.answer as Record<string, unknown>) };
    },
  };

  const edit: AskHandler<LaterEdit> = {
    build: async (x) => ({ brief: { instructions: STYLE_RULES, input: userTurn(x.request), schema: schema(EDIT_SCHEMA) }, keep: x }),
    async apply(a, x) {
      const o = (x.answer ?? {}) as { title?: unknown; body?: unknown };
      if (typeof o.title !== "string" || typeof o.body !== "string" || !o.body.trim()) throw new Error("answer needs a title and a body.");
      const warnings = lintStyle(`${o.title}\n${o.body}`);
      // Sent back once with the problems named; after that it is kept with them noted.
      if (warnings.length && a.badAnswers === 0) throw new Error(`The entry ${warnings.join("; ")}.`);
      const k = a.keep as LaterEdit;
      const done = await new AgentJournal(kv, null, d.now).applyEdit(k, a.id, a.until, { title: o.title.trim().slice(0, 120), body: o.body.trim(), model: ROUTINE_MODEL, warnings });
      if (!done) throw new AskClosed("The entry was changed or deleted meanwhile, so it was left as it is.");
      return null;
    },
    async failed(a, error) {
      const k = a.keep as LaterEdit | null;
      if (k) await new AgentJournal(kv, null, d.now).editFailed(k.entry, a.id, a.until, error);
    },
  };

  const desk: AskHandler<DeskInput> = {
    build: async (x) => ({
      brief: { instructions: `${DESK_SYSTEM}\n\nEvery tool here is called through the one tool ${DESK_TOOL_NAME}: {"tool": "<name>", "args": {...}}.`, input: { thread: deskMessages(x.turns, x.account, d.now()), tools: deskDefs() }, schema: REPLY, tool: DESK_ONE_TOOL },
      keep: { account: x.account, words: x.turns.at(-1)!.text, said: saidIn(x.turns) },
    }),
    async tool(a, input) {
      const k = a.keep as { account: string; words: string; said?: string };
      const x = (input ?? {}) as { tool?: unknown; args?: unknown };
      const hands = deskHands(d.desk, { id: a.id, ...k, steps: (a.log ?? []) as Step[] });
      const r = await hands.use(String(x.tool ?? ""), x.args);
      return { out: r.out, log: hands.steps };
    },
    apply: async (a, x) => ({ reply: reply(x.answer), steps: a.log ?? [] }),
  };

  return { note, review, plan, thesis, goal, simulate, screenshot, edit, desk };
}
