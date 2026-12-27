// One research run, start to finish, on the Anthropic API (AI_BACKEND=api; the routine's way is src/ask): take the lock, gather, ask Claude, save to KV,
// release the lock.
import { apiKey } from "../ask/backend.ts";
import type { CycleCache } from "../cycle/index.ts";
import type { Fetch } from "../http.ts";
import type { HlCtx } from "../types.ts";
import type { Journal, RegimeCache } from "../journal/store.ts";
import { researchModel, sdkStream, type MessagesStream } from "./claude.ts";
import { gatherContext } from "./context.ts";
import { writeNote } from "./note.ts";
import { reviewInput, writeReview } from "./review.ts";
import { ResearchStore } from "./store.ts";
import type { DeskNote, ResearchKind, WeeklyReview } from "./types.ts";

type Env = Record<string, string | undefined>;

export type ResearchDeps = {
  env: Env;
  journal: Journal;
  /** Stand-ins for tests: the Claude call, Hyperliquid and the regime read. */
  messagesStream?: MessagesStream;
  hlContextsFn?: (f?: Fetch) => Promise<HlCtx[]>;
  readRegimeFn?: (env: Env, now: number, cycle?: CycleCache | null) => Promise<RegimeCache>;
};

export class LockedError extends Error {
  constructor(kind: ResearchKind) {
    super(`A ${kind === "note" ? "desk note" : "weekly review"} is already being written.`);
    this.name = "LockedError";
  }
}

function caller(deps: ResearchDeps): MessagesStream {
  if (deps.messagesStream) return deps.messagesStream;
  const key = apiKey(deps.env);
  if (!key) throw new Error("The API is not the AI backend: set AI_BACKEND=api and ANTHROPIC_API_KEY");
  return sdkStream(key, { kv: deps.journal.kv, env: deps.env });
}

export async function generate(kind: "note", deps: ResearchDeps, now?: number): Promise<DeskNote>;
export async function generate(kind: "review", deps: ResearchDeps, now?: number): Promise<WeeklyReview>;
export async function generate(kind: ResearchKind, deps: ResearchDeps, now = Date.now()): Promise<DeskNote | WeeklyReview> {
  const store = new ResearchStore(deps.journal.kv);
  const call = caller(deps);
  const model = researchModel(deps.env);
  const lock = await store.acquire(kind, now);
  if (!lock) throw new LockedError(kind);
  try {
    if (kind === "note") {
      const { ctx } = await gatherContext({ journal: deps.journal, env: deps.env, now, hlContextsFn: deps.hlContextsFn, readRegimeFn: deps.readRegimeFn });
      const note = await writeNote(ctx, { call, model, now: Date.now() });
      await store.saveNote(note);
      return note;
    }
    const review = await writeReview(await reviewInput(deps.journal, now), { call, model, now: Date.now() });
    await store.saveReview(review);
    return review;
  } finally {
    await store.release(kind, lock).catch(() => {});
  }
}
