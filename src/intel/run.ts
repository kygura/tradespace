// One rewrite of the regime thesis, start to finish: take the lock, collect, decide whether anything is new, ask
// Claude (with web search) for the next version, check it, save it, remember what was read, release the lock.
import { apiKey } from "../ask/backend.ts";
import type { CycleCache } from "../cycle/index.ts";
import type { Fetch } from "../http.ts";
import type { HlCtx } from "../types.ts";
import type { Journal, RegimeCache } from "../journal/store.ts";
import { newId } from "../journal/util.ts";
import { researchModel, sdkStream, type MessagesStream } from "../research/claude.ts";
import { regimeRead } from "../research/context.ts";
import { searchToJson } from "../research/note.ts";
import { buildSeed, buildThesis } from "./core/build.ts";
import { THESIS_CONVERT_SYSTEM, THESIS_SCHEMA, THESIS_SYSTEM, THESIS_TEXT_ASK, priorForPrompt, thesisUser } from "./core/prompt.ts";
import type { Evidence, HistoryEntry, Link, RegimeThesis } from "./core/types.ts";
import { collectAll, type CollectResult } from "./collect.ts";
import { IntelStore } from "./store.ts";

type Env = Record<string, string | undefined>;

export const INTEL_SEARCH = { type: "web_search_20260209", name: "web_search", max_uses: 12 } as const;

export type IntelDeps = {
  env: Env;
  journal: Journal;
  now?: number;
  /** Stand-ins for tests. */
  messagesStream?: MessagesStream;
  fetchFn?: Fetch;
  hlContextsFn?: (f?: Fetch) => Promise<HlCtx[]>;
  readRegimeFn?: (env: Env, now: number, cycle?: CycleCache | null) => Promise<RegimeCache>;
  collectFn?: typeof collectAll;
};

export type UpdateOptions = {
  /** Skip the rewrite unless a report or note arrived that the thesis has not read yet (the Glassnode-day runs). */
  ifNew?: boolean;
};

export type UpdateResult = { status: "written"; thesis: RegimeThesis; notes: string[] } | { status: "skipped" | "locked"; reason: string; notes: string[] };

export class IntelError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IntelError";
  }
}

/** Data snapshots (no URL) are read fresh every run; reports and notes count as new once. */
export const isReport = (e: Evidence) => e.url != null || e.source === "weekly-tape";

function caller(deps: IntelDeps): MessagesStream {
  if (deps.messagesStream) return deps.messagesStream;
  const key = apiKey(deps.env);
  if (!key) throw new IntelError("The API is not the AI backend: set AI_BACKEND=api and ANTHROPIC_API_KEY");
  return sdkStream(key, { kv: deps.journal.kv, env: deps.env });
}

export async function collect(deps: IntelDeps): Promise<CollectResult> {
  const now = deps.now ?? Date.now();
  const meta = await deps.journal.meta();
  const reg = await regimeRead(meta.regime, { env: deps.env, now, readRegimeFn: deps.readRegimeFn }).catch(() => null);
  return (deps.collectFn ?? collectAll)({ env: deps.env, now, fetchFn: deps.fetchFn, hlContextsFn: deps.hlContextsFn, regime: reg?.m ?? null });
}

/** What a rewrite reads: the user turn, and the evidence in it. `nothingNew`: every report was read by an earlier version. */
export async function gatherThesis(deps: IntelDeps, now: number) {
  const store = new IntelStore(deps.journal.kv);
  const { evidence, notes } = await collect({ ...deps, now });
  const [seen, previous, history] = await Promise.all([store.seen(), store.thesis(), store.history()]);
  const fresh = evidence.filter((e) => isReport(e) && !seen.has(e.id));
  const reports = previous ? fresh : evidence.filter(isReport);
  const snapshots = evidence.filter((e) => !isReport(e));
  const user = thesisUser({
    now: new Date(now).toISOString(),
    previous: priorForPrompt(previous),
    history: history.slice(1, 13).map((h) => ({ version: h.version, created: h.created, phase: h.phase, changelog: h.changelog })),
    evidence: reports.map((e) => ({ source: e.source, kind: e.kind, title: e.title, url: e.url, published: e.published, text: e.text })),
    market: { snapshots: snapshots.map((e) => ({ source: e.source, title: e.title, text: e.text, data: e.data ?? null })), collector_notes: notes },
  });
  return { user, reports, read: [...reports, ...snapshots], previous, notes, nothingNew: !!previous && !fresh.length };
}

/** Checks the model's next version and saves it; an empty one leaves the previous version in place. */
export async function keepThesis(raw: unknown, x: { now: number; model: string; previous: RegimeThesis | null; found: Link[]; read: Evidence[]; usage: RegimeThesis["usage"] }, store: IntelStore): Promise<RegimeThesis> {
  const seen: Link[] = [...x.found, ...x.read.flatMap((e) => (e.url ? [{ title: e.title, url: e.url }] : []))];
  const thesis = buildThesis(raw, { now: new Date(x.now).toISOString(), model: x.model, id: newId(), previous: x.previous, seen, evidenceIds: x.read.map((e) => e.id), usage: x.usage });
  if (!thesis.tldr && !thesis.source_reads.length) throw new IntelError("The model returned an empty thesis; the previous version stands.");
  await store.save(thesis);
  await store.remember(x.read);
  return thesis;
}

export async function updateThesis(deps: IntelDeps, opts: UpdateOptions = {}): Promise<UpdateResult> {
  const now = deps.now ?? Date.now();
  const store = new IntelStore(deps.journal.kv);
  if (!(await store.lock(now))) return { status: "locked", reason: "A thesis rewrite is already running.", notes: [] };
  try {
    const { user, reports, read, previous, notes, nothingNew } = await gatherThesis(deps, now);
    if (opts.ifNew && nothingNew) return { status: "skipped", reason: "No new report or note since the last version.", notes };

    const model = researchModel(deps.env);
    const r = await searchToJson(
      {
        system: THESIS_SYSTEM,
        schema: THESIS_SCHEMA,
        user,
        search: INTEL_SEARCH,
        effort: "high",
        textAsk: THESIS_TEXT_ASK,
        convertSystem: THESIS_CONVERT_SYSTEM,
        convertInput: (sources, text) => ({ sources: [...sources, ...reports.flatMap((e) => (e.url ? [{ title: e.title, url: e.url }] : []))], notes: text }),
      },
      { call: caller(deps), model },
    );
    const thesis = await keepThesis(r.raw, { now, model, previous, found: r.sources, read, usage: r.usage }, store);
    return { status: "written", thesis, notes };
  } finally {
    await store.unlock();
  }
}

/** The seed file's shape: a thesis body plus the changelog rows that came before it. */
export type SeedFile = Record<string, unknown> & { history?: Array<Omit<HistoryEntry, "id"> & { id?: string }> };

/** Writes the first version from a seed document (his notes, already shaped). Refuses over an existing thesis unless forced. */
export async function seedThesis(journal: Journal, seed: SeedFile, opts: { force?: boolean; now?: number } = {}): Promise<RegimeThesis> {
  const store = new IntelStore(journal.kv);
  if ((await store.thesis()) && !opts.force) throw new IntelError("A thesis already exists; pass --force to replace it with the seed.");
  const now = new Date(opts.now ?? Date.now()).toISOString();
  const created = typeof seed.created === "string" && Number.isFinite(Date.parse(seed.created)) ? new Date(seed.created).toISOString() : now;
  const t = buildSeed(seed, { now: created, id: newId() });
  const older: HistoryEntry[] = (Array.isArray(seed.history) ? seed.history : []).map((h, i) => ({
    id: h.id ?? `seed-${i}`,
    version: 0,
    created: h.created,
    phase: h.phase,
    stance: h.stance,
    conviction: h.conviction,
    consensus: h.consensus ?? null,
    changelog: h.changelog,
  }));
  await store.save(t, older.filter((h) => h.created && h.phase && h.changelog && h.created < created));
  return t;
}
