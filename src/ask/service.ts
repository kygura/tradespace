// One path for everything the desk asks the Claude routine, which is who answers with no API key or no credits left on it
// (src/ask/backend.ts): the server writes the question down, starts the Claude routine once
// with the question's id, and the routine reads it, does the work and posts the answer back (/api/v1/asks/:id, with
// AGENT_KEY; prompts/routine/ask.md). The page polls /api/asks/:id until it is answered, failed or overdue.
//
// What each kind asks and what its answer does is in src/ask/kinds.ts; nothing here knows a feature. An answer is
// checked by its kind before it is kept: one that doesn't fit goes back to the routine with the reason, and the
// question stays open so it can be fixed. The routine is never started twice for one question: a start that may have
// gone through counts as gone through.
//
// Store: `ask:index` (light rows, newest first), `ask:<id>` (the question, its working data and result) and `ask:image:<id>`
// (a screenshot, deleted once the question is settled).
import type { Fetch } from "../http.ts";
import type { Kv } from "../journal/store.ts";
import { newId } from "../journal/util.ts";
import { InputError } from "../core/risk.ts";
import type { Source } from "../research/types.ts";
import { fireText, routineRefusedForGood, routineWent } from "../watch/wake.ts";

type Env = Record<string, string | undefined>;
const MIN = 60_000;

export const ASK_KINDS = ["note", "review", "plan", "thesis", "goal", "simulate", "screenshot", "edit", "desk"] as const;
export type AskKind = (typeof ASK_KINDS)[number];
export type AskState = "running" | "done" | "failed";

/** How long the routine has to answer. A session takes a minute or two to start before it reads the question. */
export const ASK_WAIT_MS: Record<AskKind, number> = { note: 30 * MIN, review: 25 * MIN, plan: 20 * MIN, thesis: 45 * MIN, goal: 15 * MIN, simulate: 15 * MIN, screenshot: 12 * MIN, edit: 20 * MIN, desk: 15 * MIN };
/** Questions an hour. The routine takes 30 starts an hour, and the watch's wakes need room in them. */
export const ASKS_PER_HOUR = 20;
/** Of those, the journal's edit passes: an agent filing many notes must not use up the rest. */
export const EDITS_PER_HOUR = 6;
/** Answers that didn't fit, and tool calls, before the question is given up. */
export const MAX_BAD_ANSWERS = 5;
export const MAX_TOOL_CALLS = 12;
/** The desk's agent reads the market and the account before it acts. */
export const MAX_DESK_CALLS = 30;
const mostCalls = (k: AskKind) => (k === "desk" ? MAX_DESK_CALLS : MAX_TOOL_CALLS);
const KEEP = 60;
const KEEP_MS = 3 * 86_400_000;
export const ROUTINE_MODEL = "the Claude routine";

/** What the page sees. `result` is the answer for the kinds that keep it nowhere else (chat, simulations, screenshots). */
export type AskView = {
  id: string;
  kind: AskKind;
  subject: string | null;
  state: AskState;
  /** His own words, for the kinds that have them. */
  question: string | null;
  createdAt: string;
  /** After this a question still running counts as never answered. */
  until: string;
  finishedAt: string | null;
  error: string | null;
  sessionUrl: string | null;
  /** A pull request the routine opened for the answer, when part of it belongs in the repo. */
  pr: string | null;
  result: unknown;
};
/** What the routine reads. */
export type AskBrief = {
  instructions: string;
  /** The data the instructions talk about. */
  input: unknown;
  /** The JSON shape of `answer`. */
  schema: Record<string, unknown>;
  /** Web pages may be cited, listed in `sources`. */
  web?: boolean;
  tool?: { name: string; description: string; input_schema: unknown };
  image?: { type: string };
};
export type Ask = Omit<AskView, "result"> & { brief: AskBrief | null; keep: unknown; result: unknown; toolCalls: number; badAnswers: number; log: unknown };
type Row = Pick<Ask, "id" | "kind" | "subject" | "state" | "createdAt" | "until">;

export type Built = { brief: AskBrief; /** Whatever apply() needs besides the brief's input. */ keep?: unknown; image?: { type: string; data: string } };
export type Answer = { answer: unknown; sources: Source[] };
export type AskHandler<I> = {
  /** Gathers the question. Runs once the question is written down as running. */
  build(input: I, ask: Ask): Promise<Built>;
  /** Checks and keeps the answer. Throws with the reason when it can't be used. */
  apply(ask: Ask, a: Answer): Promise<unknown>;
  tool?(ask: Ask, input: unknown): Promise<{ out: unknown; log?: unknown }>;
  /** It failed, or was never answered. `began` false: the routine never started, so nothing was tried. */
  failed?(ask: Ask, error: string, began: boolean): Promise<void>;
};
export type AskHandlers = { [K in AskKind]: AskHandler<any> };

export class AskBusy extends Error {
  constructor(readonly ask: AskView) {
    super("Claude is already working on this. The answer shows here when it’s done.");
  }
}
export class AskLimit extends Error {}
/** The question can't take what was sent: already settled, given up, or not of that kind. */
export class AskClosed extends Error {}
export class AskMissing extends Error {}

export const NEVER = "Claude never answered. The run may have stopped, or never started.";
export const notStarted = (result: string): string => {
  const why = routineRefusedForGood(result);
  if (why === "paused") return "The Claude routine is paused, so nothing was started. Switch it back on, then ask again.";
  if (why === "token refused") return "The Claude routine refused the desk’s token, so nothing was started.";
  if (why === "routine not found") return "The Claude routine the desk points at no longer exists, so nothing was started.";
  if (/^failed \(429/.test(result)) return "The Claude routine has run as often as it may for now. Ask again later.";
  return "The Claude routine couldn’t be started. Ask again in a few minutes.";
};

const indexKey = "ask:index";
const askKey = (id: string) => `ask:${id}`;
const imageKey = (id: string) => `ask:image:${id}`;
const ID = /^[A-Za-z0-9]{4,40}$/;

// One writer at a time per question (and for the index) inside this process, the only one that serves the store.
const chains = new WeakMap<Kv, Map<string, Promise<unknown>>>();
function inTurn<T>(kv: Kv, key: string, fn: () => Promise<T>): Promise<T> {
  const m = chains.get(kv) ?? new Map<string, Promise<unknown>>();
  chains.set(kv, m);
  const run = (m.get(key) ?? Promise.resolve()).then(fn, fn);
  const settled = run.then(() => {}, () => {});
  m.set(key, settled);
  void settled.then(() => m.get(key) === settled && m.delete(key));
  return run;
}

const text = (x: unknown, max: number) => (typeof x === "string" ? x.trim().slice(0, max) : "");
const PR = /^https:\/\/github\.com\/kygura\/tradespace\/pull\/\d+$/;

/** The pages the routine says it read: http(s) only, one row per address. */
export function cleanSources(x: unknown): Source[] {
  const out = new Map<string, Source>();
  for (const s of Array.isArray(x) ? x.slice(0, 80) : []) {
    const url = text((s as Source | null)?.url, 2000);
    if (!/^https?:\/\/[^\s]+$/i.test(url) || !URL.canParse(url) || out.has(url)) continue;
    out.set(url, { title: text((s as Source).title, 300) || url, url });
  }
  return [...out.values()];
}

export type AskService = ReturnType<typeof askService>;

export function askService(o: { kv: Kv; env: Env; handlers: AskHandlers; fetch?: Fetch; now?: () => number }) {
  const { kv, env, handlers } = o;
  const now = o.now ?? Date.now;
  const iso = (ms: number) => new Date(ms).toISOString();

  const rows = async (): Promise<Row[]> => {
    const v = await kv.get(indexKey);
    return Array.isArray(v) ? (v as Row[]) : [];
  };
  const load = async (id: string): Promise<Ask> => {
    const v = ID.test(id) ? ((await kv.get(askKey(id))) as Ask | null) : null;
    if (!v || typeof v !== "object" || v.id !== id) throw new AskMissing(`no question ${id.slice(0, 40)}`);
    return v;
  };
  const save = (a: Ask) => kv.set(askKey(a.id), a);
  const overdue = (r: Pick<Row, "state" | "until">) => r.state === "running" && now() > Date.parse(r.until);
  const view = (a: Ask): AskView => {
    const late = overdue(a);
    return { id: a.id, kind: a.kind, subject: a.subject, state: late ? "failed" : a.state, question: a.question, createdAt: a.createdAt, until: a.until, finishedAt: a.finishedAt, error: late ? NEVER : a.error, sessionUrl: a.sessionUrl, pr: a.pr, result: a.state === "done" ? a.result : null };
  };

  const setState = (id: string, state: AskState) =>
    inTurn(kv, indexKey, async () => {
      const all = await rows();
      const r = all.find((x) => x.id === id);
      if (r) r.state = state;
      await kv.set(indexKey, all);
    });

  /** The end of a question. Its brief and image go: only the result stays. */
  async function settle(a: Ask, state: "done" | "failed", set: Partial<Ask>): Promise<Ask> {
    const done: Ask = { ...a, ...set, state, finishedAt: iso(now()), brief: null, keep: null, log: null };
    await save(done);
    await setState(a.id, state);
    await kv.del(imageKey(a.id)).catch(() => {});
    return done;
  }
  async function fail(a: Ask, error: string, began = true): Promise<Ask> {
    const f = await settle(a, "failed", { error });
    // The feature's own copy of the state (a plan's research_status) comes second: a page that reads the question sees
    // the failure either way.
    await handlers[a.kind].failed?.(a, error, began).catch((e: unknown) => console.error(`ask ${a.kind} failed hook:`, e instanceof Error ? e.message : e));
    return f;
  }

  async function latest(kind: AskKind, subject: string): Promise<AskView | null> {
    const r = (await rows()).find((x) => x.kind === kind && x.subject === subject);
    return r ? view(await load(r.id)) : null;
  }

  /** Writes the question down, or says why it can't be asked now. */
  const claim = (kind: AskKind, subject: string | null, question: string | null) =>
    inTurn(kv, indexKey, async () => {
      const all = await rows();
      const t = now();
      const same = subject == null ? undefined : all.find((r) => r.kind === kind && r.subject === subject);
      if (same?.state === "running" && !overdue(same)) throw new AskBusy(view(await load(same.id)));
      const slot = Math.floor(t / (60 * MIN));
      if (kind === "edit" && (await kv.incrBy(`ask:edits:${slot}`, 1, 120 * MIN)) > EDITS_PER_HOUR) throw new AskLimit("The journal’s edit passes for this hour are used up.");
      if ((await kv.incrBy(`ask:hour:${slot}`, 1, 120 * MIN)) > ASKS_PER_HOUR) throw new AskLimit(`Claude was asked ${ASKS_PER_HOUR} times this hour, which is the most the desk allows. Ask again after ${iso((slot + 1) * 60 * MIN).slice(11, 16)} UTC.`);
      const a: Ask = { id: newId(), kind, subject, state: "running", question, createdAt: iso(t), until: iso(t + ASK_WAIT_MS[kind]), finishedAt: null, error: null, sessionUrl: null, pr: null, result: null, brief: null, keep: null, toolCalls: 0, badAnswers: 0, log: null };
      await save(a);
      const next: Row[] = [{ id: a.id, kind, subject, state: "running", createdAt: a.createdAt, until: a.until }, ...all];
      const keep = next.filter((r, i) => (r.state === "running" && !overdue(r)) || (i < KEEP && t - Date.parse(r.createdAt) < KEEP_MS));
      await kv.set(indexKey, keep);
      for (const r of next.filter((x) => !keep.includes(x))) await Promise.all([kv.del(askKey(r.id)), kv.del(imageKey(r.id))]).catch(() => {});
      return a;
    });

  /** Asks. The view comes back running, or failed when the routine definitely didn't start. Throws AskBusy, AskLimit, and
   * whatever build() throws (the question is marked failed first). */
  async function start<I>(kind: AskKind, x: { subject?: string | null; question?: string | null; input: I }): Promise<AskView> {
    await sweep();
    const claimed = await claim(kind, x.subject ?? null, x.question ?? null);
    let a = claimed;
    try {
      const b = await handlers[kind].build(x.input, claimed);
      if (b.image) await kv.set(imageKey(a.id), b.image);
      a = { ...claimed, brief: b.image ? { ...b.brief, image: { type: b.image.type } } : b.brief, keep: b.keep ?? null };
      await save(a);
    } catch (e) {
      await fail(a, "The question couldn’t be put together.");
      throw e;
    }
    const r = await fireText(`ask ${a.id} ${kind}\n\nThe desk's server asks for one ${kind}. Follow prompts/routine/ask.md: read it with GET /api/v1/asks/${a.id} and post the answer to it.`, env, o.fetch);
    return inTurn(kv, a.id, async () => {
      // The answer may already be here.
      const cur = await load(a.id);
      if (cur.state !== "running") return view(cur);
      if (!routineWent(r.result)) {
        console.error(`ask ${a.id} (${kind}): routine ${r.result}`);
        return view(await fail(cur, notStarted(r.result), false));
      }
      const on = { ...cur, sessionUrl: r.sessionUrl };
      await save(on);
      return view(on);
    });
  }

  const running = async (kind: AskKind, subject: string) => (await rows()).some((r) => r.kind === kind && r.subject === subject && r.state === "running" && !overdue(r));

  /** Marks the overdue ones failed, with what that means for their feature. */
  async function sweep(): Promise<void> {
    for (const r of (await rows()).filter(overdue)) {
      await inTurn(kv, r.id, async () => {
        const a = await load(r.id).catch(() => null);
        if (!a) return setState(r.id, "failed");
        if (a.state === "running") await fail(a, NEVER);
      });
    }
  }

  async function get(id: string): Promise<AskView> {
    const a = await load(id);
    if (overdue(a)) await sweep();
    return view(a);
  }

  // ---------- the routine's side ----------

  const open = async (id: string): Promise<Ask & { brief: AskBrief }> => {
    const a = await load(id);
    if (a.state === "done") throw new AskClosed("This question is already answered.");
    if (a.state === "failed" || overdue(a)) throw new AskClosed(`This question is closed: ${view(a).error}`);
    if (!a.brief) throw new AskClosed("This question isn’t ready yet.");
    return a as Ask & { brief: AskBrief };
  };

  async function read(id: string) {
    const a = await open(id);
    return { id: a.id, kind: a.kind, until: a.until, ...a.brief };
  }
  async function image(id: string) {
    await open(id);
    const v = await kv.get(imageKey(id));
    if (!v) throw new AskMissing("this question has no image");
    return v;
  }
  const tool = (id: string, name: unknown, input: unknown) =>
    inTurn(kv, id, async () => {
      const a = await open(id);
      const h = handlers[a.kind];
      if (!h.tool || !a.brief.tool) throw new AskClosed("This question has no tool.");
      if (name !== a.brief.tool.name) throw new InputError(`name: ${a.brief.tool.name}`);
      if (a.toolCalls >= mostCalls(a.kind)) throw new AskClosed(`The tool was used ${mostCalls(a.kind)} times, the most for one question. Answer with what you have.`);
      a.toolCalls++;
      await save(a);
      const r = await h.tool(a, input);
      if (r.log !== undefined) await save({ ...a, log: r.log });
      return r.out;
    });

  const answer = (id: string, b: { answer?: unknown; sources?: unknown; error?: unknown; pr?: unknown }) =>
    inTurn(kv, id, async () => {
      if ((await load(id)).state === "done") return { status: "done", repeated: true };
      const a = await open(id);
      const gaveUp = text(b.error, 400);
      if (gaveUp) {
        await fail(a, `Claude couldn’t do this: ${gaveUp}`);
        return { status: "failed" };
      }
      if (b.answer == null) throw new InputError("send {answer, sources?} in the shape of the question's schema, or {error}");
      let result: unknown;
      try {
        result = await handlers[a.kind].apply(a, { answer: b.answer, sources: cleanSources(b.sources) });
      } catch (e) {
        if (e instanceof AskClosed) {
          await fail(a, e.message);
          throw e;
        }
        const why = e instanceof Error ? e.message : String(e);
        a.badAnswers++;
        if (a.badAnswers >= MAX_BAD_ANSWERS) {
          await fail(a, "Claude’s answer couldn’t be used.");
          throw new AskClosed(`${why} That was the last try: the question is closed.`);
        }
        await save(a);
        throw new InputError(`${why} Fix it and send the answer again.`);
      }
      const pr = text(b.pr, 200);
      await settle(a, "done", { result: result ?? null, error: null, pr: PR.test(pr) ? pr : null });
      return { status: "done" };
    });

  return { start, latest, running, sweep, get, read, image, tool, answer };
}
