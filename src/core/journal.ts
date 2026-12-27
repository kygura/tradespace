// The agent journal: lessons, market notes, trade reviews and theses written by agents (or by him through an agent),
// kept next to the desk's trade journal in the same store under "agent:journal". The edit pass (src/core/editor.ts)
// cleans the text; `raw` always keeps what was sent. Before a new entry is saved, near-duplicates are looked for, and
// the caller can append to or merge into the match instead.
import { randomBytes } from "node:crypto";
import { outOfCredit, type AiChoice } from "../ask/backend.ts";
import type { Kv } from "../journal/store.ts";
import type { EditFn, EditRequest, EditResult } from "./editor.ts";
import { InputError } from "./risk.ts";

export const KINDS = ["lesson", "market_note", "trade_review", "thesis"] as const;
export type Kind = (typeof KINDS)[number];
export type EntryStatus = "draft" | "published";

export type Entry = {
  id: string;
  created_at: string;
  updated_at: string;
  kind: Kind;
  title: string;
  body: string;
  raw: string;
  assets: string[];
  tags: string[];
  period: string | null;
  linked_trades: string[];
  source: string;
  status: EntryStatus;
  /** How the body was made: the model that edited it, or null when it is the raw text. */
  edited_by: string | null;
  /** Style rules the edit pass could not satisfy, if any. */
  style_warnings?: string[];
  /** The Claude routine's edit pass on this entry; the raw text stands until it is done, and stays when it fails. */
  edit?: EntryEdit;
};
/** `until`: a running one past this never came back. */
export type EntryEdit = { ask: string; state: "running" | "done" | "failed"; until: string; error?: string };

/** What the routine's edit replaces once it answers: the body as saved, or for an append only its new last part. */
export type LaterEdit = { entry: string; request: EditRequest; was: string; piece: string | null };
/** Hands a saved entry to the edit pass. `ask` null: it didn't start, for the reason given. */
export type EditLater = (x: LaterEdit) => Promise<{ ask: string; until: string } | { ask: null; error: string }>;

export const AGENT_JOURNAL_KEY = "agent:journal";
const KEY = AGENT_JOURNAL_KEY;
const MAX_RAW = 20_000;
const SIM_THRESHOLD = 0.45;

const nowIso = (now: number) => new Date(now).toISOString();
export const newEntryId = () => `je_${Date.now().toString(36)}${randomBytes(4).toString("hex")}`;

const list = (x: unknown, f: (s: string) => string) =>
  [...new Set((Array.isArray(x) ? x : typeof x === "string" ? x.split(",") : []).map((s) => f(String(s).trim())).filter(Boolean))].slice(0, 30);
const cleanAsset = (s: string) => s.toUpperCase().replace(/[^A-Z0-9:]/g, "").slice(0, 20);
const cleanTag = (s: string) => s.toLowerCase().replace(/[^a-z0-9_\-:]/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "").slice(0, 40);
const cleanSource = (s: unknown) => {
  const v = String(s ?? "").trim();
  if (v === "human") return v;
  const m = /^agent:([a-z0-9_.\-]{1,40})$/i.exec(v);
  if (!m) throw new InputError('source: "human" or "agent:<name>"');
  return `agent:${m[1]!.toLowerCase()}`;
};

// ---------- similarity ----------

const STOP = new Set("a an the and or but of to in on at for with from by is are was were be been it its this that these those i me my we our you he his she her they them their as if then than so not no do did does have has had will would can could should into over under about after before up down out just only very more most less also there here what when where which who how why".split(" "));
export const tokens = (s: string) => new Set(s.toLowerCase().replace(/[^a-z0-9.%$k\s]/g, " ").split(/\s+/).filter((w) => w.length > 1 && !STOP.has(w)));

export function similarity(a: { title: string; body: string }, b: { title: string; body: string }): number {
  const ta = tokens(`${a.title} ${a.body}`);
  const tb = tokens(`${b.title} ${b.body}`);
  if (!ta.size || !tb.size) return 0;
  let inter = 0;
  for (const w of ta) if (tb.has(w)) inter++;
  // Overlap over the smaller set, so a short note inside a long entry still counts as a match.
  const overlap = inter / Math.min(ta.size, tb.size);
  const jaccard = inter / (ta.size + tb.size - inter);
  const sameTitle = a.title.trim().toLowerCase() === b.title.trim().toLowerCase() && !!a.title.trim();
  return sameTitle ? 1 : Math.round(Math.max(jaccard, overlap * 0.8) * 1000) / 1000;
}

// ---------- input ----------

export type AddInput = {
  kind: Kind;
  raw: string;
  title: string | null;
  assets: string[];
  tags: string[];
  period: string | null;
  linked_trades: string[];
  source: string;
  status: EntryStatus;
  edit: boolean;
  on_duplicate: "ask" | "append" | "merge" | "create";
  /** Target for append/merge when the caller already knows it (from an earlier "duplicate" answer). */
  duplicate_of: string | null;
};

export function parseAddInput(b: Record<string, unknown>, defaultSource: string): AddInput {
  const errs: string[] = [];
  const kind = KINDS.includes(b.kind as Kind) ? (b.kind as Kind) : null;
  if (!kind) errs.push(`kind: one of ${KINDS.join(", ")}`);
  const raw = typeof b.raw === "string" ? b.raw : typeof b.body === "string" ? b.body : typeof b.text === "string" ? b.text : "";
  if (!raw.trim()) errs.push("raw: the notes to journal");
  if (raw.length > MAX_RAW) errs.push(`raw: at most ${MAX_RAW} characters`);
  const onDup = b.on_duplicate == null ? "ask" : String(b.on_duplicate);
  if (!["ask", "append", "merge", "create"].includes(onDup)) errs.push("on_duplicate: ask, append, merge or create");
  const status = b.status == null ? "draft" : b.status;
  if (status !== "draft" && status !== "published") errs.push("status: draft or published");
  let source = defaultSource;
  try {
    if (b.source != null) source = cleanSource(b.source);
  } catch (e) {
    errs.push((e as Error).message);
  }
  if (errs.length) throw new InputError(errs.join("; "));
  return {
    kind: kind!,
    raw: raw.trim(),
    title: typeof b.title === "string" && b.title.trim() ? b.title.trim().slice(0, 120) : null,
    assets: list(b.assets, cleanAsset),
    tags: list(b.tags, cleanTag),
    period: typeof b.period === "string" && b.period.trim() ? b.period.trim().slice(0, 40) : null,
    linked_trades: list(b.linked_trades, (s) => s.slice(0, 120)),
    source,
    status: status as EntryStatus,
    edit: b.edit === undefined ? true : b.edit === true || b.edit === "true",
    on_duplicate: onDup as AddInput["on_duplicate"],
    duplicate_of: typeof b.duplicate_of === "string" && b.duplicate_of.trim() ? b.duplicate_of.trim() : null,
  };
}

/** A raw-text title when there's no edit pass: the first line, cut at 70 characters. */
const fallbackTitle = (raw: string) => {
  const line = raw.split("\n").find((l) => l.trim())?.replace(/^[#*\s]+|[*\s]+$/g, "") ?? "Untitled";
  return line.length > 70 ? `${line.slice(0, 67).replace(/\s+\S*$/, "")}...` : line;
};

export type AddResult =
  | { status: "created" | "appended" | "merged"; entry: Entry; edited: boolean; edit_error?: string }
  | { status: "duplicate"; duplicate: Entry; similarity: number; options: Array<"append" | "merge" | "create">; hint: string };

export type SearchQuery = { q?: string | null; tags?: string[]; assets?: string[]; kind?: Kind | null; status?: EntryStatus | null; source?: string | null; limit?: number };

// One writer at a time per store in this process, whichever AgentJournal it goes through.
const chains = new WeakMap<Kv, Promise<unknown>>();

export class AgentJournal {
  constructor(
    readonly kv: Kv,
    readonly editor: EditFn | null = null,
    readonly clock: () => number = Date.now,
    readonly later: EditLater | null = null,
    /** The owner's setting (src/ask/backend.ts): the API, the routine, or the API first. */
    readonly choice: () => Promise<AiChoice> = async () => "auto",
  ) {}

  async all(): Promise<Entry[]> {
    const v = await this.kv.get(KEY);
    return Array.isArray(v) ? (v as Entry[]) : [];
  }

  #write<T>(fn: (entries: Entry[]) => Promise<T> | T): Promise<T> {
    const run = (chains.get(this.kv) ?? Promise.resolve()).then(async () => {
      const entries = await this.all();
      const out = await fn(entries);
      await this.kv.set(KEY, entries);
      return out;
    });
    chains.set(this.kv, run.catch(() => {}));
    return run;
  }

  async get(id: string): Promise<Entry | null> {
    return (await this.all()).find((e) => e.id === id) ?? null;
  }

  /** Entries most like this text, best first. */
  async similar(text: { title: string; body: string }, n = 3, exclude?: string): Promise<Array<{ entry: Entry; similarity: number }>> {
    return (await this.all())
      .filter((e) => e.id !== exclude)
      .map((entry) => ({ entry, similarity: similarity(text, { title: entry.title, body: `${entry.body}\n${entry.raw}` }) }))
      .filter((x) => x.similarity > 0)
      .sort((a, b) => b.similarity - a.similarity)
      .slice(0, n);
  }

  async #edit(x: Parameters<EditFn>[0], want: boolean): Promise<{ title: string; body: string; model: string | null; warnings: string[]; error?: string; later?: EditRequest }> {
    if (!want) return { title: x.title || fallbackTitle(x.raw), body: x.raw, model: null, warnings: [] };
    const choice = await this.choice();
    const editor = choice === "routine" ? null : this.editor;
    const later = choice === "api" ? null : this.later;
    if (!editor) return { title: x.title || fallbackTitle(x.raw), body: x.raw, model: null, warnings: [], ...(later ? { later: x } : { error: "edit pass off, saved the raw text" }) };
    try {
      const r = await editor(x);
      return { title: r.title, body: r.body, model: r.model, warnings: r.warnings };
    } catch (e) {
      if (later && outOfCredit(e)) return { title: x.title || fallbackTitle(x.raw), body: x.raw, model: null, warnings: [], later: x };
      return { title: x.title || fallbackTitle(x.raw), body: x.raw, model: null, warnings: [], error: `${e instanceof Error ? e.message : String(e)}; saved the raw text` };
    }
  }

  /** Sends a saved entry's raw text to the routine and says on the entry that it is being edited. */
  async #sendLater(entry: Entry, x: { later?: EditRequest } | null, piece: string | null = null): Promise<{ entry: Entry; edit_error?: string }> {
    if (!x?.later || !this.later) return { entry };
    const r = await this.later({ entry: entry.id, request: x.later, was: entry.body, piece }).catch((e: unknown) => ({ ask: null, error: e instanceof Error ? e.message : String(e) }));
    if (r.ask === null) return { entry, edit_error: `${r.error} Saved the raw text.` };
    const edit: EntryEdit = { ask: r.ask, state: "running", until: r.until };
    const now = await this.#write((entries) => {
      const e = entries.find((y) => y.id === entry.id);
      if (!e) return { ...entry, edit };
      // The answer can be quicker than this line.
      if (e.edit?.ask !== r.ask) e.edit = edit;
      return { ...e };
    });
    return { entry: now };
  }

  /** The routine's edit has come back. False when the entry was changed or deleted since: it stays as it is now. */
  async applyEdit(x: LaterEdit, ask: string, until: string, ed: Omit<EditResult, "model"> & { model: string }): Promise<boolean> {
    return this.#write((entries) => {
      const e = entries.find((y) => y.id === x.entry);
      if (!e || e.body !== x.was) return false;
      e.body = x.piece == null ? ed.body : `${x.was.slice(0, x.was.length - x.piece.length)}${ed.body}`;
      if (x.piece == null) {
        e.title = ed.title;
        e.edited_by = ed.model;
      }
      if (ed.warnings.length) e.style_warnings = ed.warnings;
      else delete e.style_warnings;
      e.edit = { ask, state: "done", until };
      e.updated_at = nowIso(this.clock());
      return true;
    });
  }
  async editFailed(id: string, ask: string, until: string, error: string): Promise<void> {
    await this.#write((entries) => {
      const e = entries.find((y) => y.id === id);
      if (e && (!e.edit || e.edit.ask === ask)) e.edit = { ask, state: "failed", until, error };
    });
  }

  /** Add an entry. With on_duplicate "ask" (the default) a near-duplicate comes back instead of a new entry. */
  async add(x: AddInput): Promise<AddResult> {
    const now = this.clock();
    let target: Entry | null = null;
    let sim = 0;
    if (x.duplicate_of) {
      target = await this.get(x.duplicate_of);
      if (!target) throw new InputError(`duplicate_of: no entry ${x.duplicate_of}`);
      sim = 1;
    } else if (x.on_duplicate !== "create") {
      const best = (await this.similar({ title: x.title ?? "", body: x.raw }, 1))[0];
      if (best && best.similarity >= SIM_THRESHOLD) {
        target = best.entry;
        sim = best.similarity;
      }
    }
    if (target && x.on_duplicate === "ask")
      return {
        status: "duplicate",
        duplicate: target,
        similarity: sim,
        options: ["append", "merge", "create"],
        hint: `An entry like this exists (${target.id}). Send the same call again with on_duplicate "append" (add these notes under it), "merge" (rewrite the two as one entry) or "create" (save a new entry anyway), and duplicate_of "${target.id}".`,
      };
    if (target && (x.on_duplicate === "append" || x.on_duplicate === "merge")) {
      const mode = x.on_duplicate;
      const t = target;
      const ed = mode === "merge" ? await this.#edit({ kind: t.kind, raw: x.raw, title: t.title, assets: [...new Set([...t.assets, ...x.assets])], tags: [...new Set([...t.tags, ...x.tags])], period: t.period ?? x.period, existing: { title: t.title, body: t.body } }, x.edit) : null;
      const appendBody = mode === "append" ? (await this.#edit({ kind: t.kind, raw: x.raw, title: null, assets: x.assets, tags: x.tags, period: x.period }, x.edit)) : null;
      const entry = await this.#write((entries) => {
        const e = entries.find((y) => y.id === t.id);
        if (!e) throw new InputError(`entry ${t.id} is gone`);
        e.raw = `${e.raw}\n\n---\n${nowIso(now)} ${x.source}:\n${x.raw}`.slice(-MAX_RAW * 2);
        if (mode === "merge" && ed && ed.model) {
          e.title = ed.title;
          e.body = ed.body;
          e.edited_by = ed.model;
          e.style_warnings = ed.warnings;
        } else {
          const add = appendBody?.body ?? x.raw;
          e.body = `${e.body}\n\n**Update ${nowIso(now).slice(0, 10)}.** ${add}`;
        }
        e.assets = [...new Set([...e.assets, ...x.assets])];
        e.tags = [...new Set([...e.tags, ...x.tags])];
        e.linked_trades = [...new Set([...e.linked_trades, ...x.linked_trades])];
        e.period ??= x.period;
        e.updated_at = nowIso(now);
        return { ...e };
      });
      const sent = await this.#sendLater(entry, ed ?? appendBody, mode === "append" ? x.raw : null);
      const err = (ed ?? appendBody)?.error ?? sent.edit_error;
      return { status: mode === "merge" ? "merged" : "appended", entry: sent.entry, edited: !!(ed ?? appendBody)?.model, ...(err ? { edit_error: err } : {}) };
    }
    const ed = await this.#edit({ kind: x.kind, raw: x.raw, title: x.title, assets: x.assets, tags: x.tags, period: x.period }, x.edit);
    const entry: Entry = {
      id: newEntryId(),
      created_at: nowIso(now),
      updated_at: nowIso(now),
      kind: x.kind,
      title: ed.title,
      body: ed.body,
      raw: x.raw,
      assets: x.assets,
      tags: x.tags,
      period: x.period,
      linked_trades: x.linked_trades,
      source: x.source,
      status: x.status,
      edited_by: ed.model,
      ...(ed.warnings.length ? { style_warnings: ed.warnings } : {}),
    };
    await this.#write((entries) => {
      entries.push(entry);
    });
    const sent = await this.#sendLater(entry, ed);
    const err = ed.error ?? sent.edit_error;
    return { status: "created", entry: sent.entry, edited: !!ed.model, ...(err ? { edit_error: err } : {}) };
  }

  /** Change fields. A new `raw` is run through the edit pass again (unless edit is false) and replaces the body. */
  async update(id: string, b: Record<string, unknown>): Promise<{ entry: Entry; edited: boolean; edit_error?: string }> {
    const cur = await this.get(id);
    if (!cur) throw new NotFound(`no entry ${id}`);
    const errs: string[] = [];
    if (b.kind != null && !KINDS.includes(b.kind as Kind)) errs.push(`kind: one of ${KINDS.join(", ")}`);
    if (b.status != null && b.status !== "draft" && b.status !== "published") errs.push("status: draft or published");
    if (b.raw != null && (typeof b.raw !== "string" || !b.raw.trim() || b.raw.length > MAX_RAW)) errs.push("raw: non-empty text");
    if (b.body != null && (typeof b.body !== "string" || !b.body.trim())) errs.push("body: non-empty markdown");
    if (errs.length) throw new InputError(errs.join("; "));
    const edit = b.edit === undefined ? true : b.edit === true || b.edit === "true";
    const kind = (b.kind as Kind) ?? cur.kind;
    const assets = b.assets != null ? list(b.assets, cleanAsset) : cur.assets;
    const tags = b.tags != null ? list(b.tags, cleanTag) : cur.tags;
    const period = b.period !== undefined ? (typeof b.period === "string" && b.period.trim() ? b.period.trim().slice(0, 40) : null) : cur.period;
    const ed = typeof b.raw === "string" ? await this.#edit({ kind, raw: b.raw.trim(), title: typeof b.title === "string" ? b.title : cur.title, assets, tags, period }, edit) : null;
    const now = this.clock();
    const entry = await this.#write((entries) => {
      const e = entries.find((y) => y.id === id);
      if (!e) throw new NotFound(`no entry ${id}`);
      e.kind = kind;
      e.assets = assets;
      e.tags = tags;
      e.period = period;
      if (b.status != null) e.status = b.status as EntryStatus;
      if (b.linked_trades != null) e.linked_trades = list(b.linked_trades, (s) => s.slice(0, 120));
      if (ed) {
        e.raw = (b.raw as string).trim();
        e.title = ed.title;
        e.body = ed.body;
        e.edited_by = ed.model;
        e.style_warnings = ed.warnings;
      }
      if (typeof b.title === "string" && b.title.trim() && !ed) e.title = b.title.trim().slice(0, 120);
      if (typeof b.body === "string" && !ed) {
        // A body written by hand replaces the edited text; raw stays as it was.
        e.body = b.body.trim();
        e.edited_by = null;
      }
      e.updated_at = nowIso(now);
      return { ...e };
    });
    const sent = await this.#sendLater(entry, ed);
    const err = ed?.error ?? sent.edit_error;
    return { entry: sent.entry, edited: !!ed?.model, ...(err ? { edit_error: err } : {}) };
  }

  async linkTrades(id: string, trades: unknown): Promise<Entry> {
    const ids = list(trades, (s) => s.slice(0, 120));
    if (!ids.length) throw new InputError("trade_ids: one or more Propr or Breakout trade ids");
    const now = this.clock();
    return this.#write((entries) => {
      const e = entries.find((y) => y.id === id);
      if (!e) throw new NotFound(`no entry ${id}`);
      e.linked_trades = [...new Set([...e.linked_trades, ...ids])];
      e.updated_at = nowIso(now);
      return { ...e };
    });
  }

  /** Filter by kind, status, source, every tag and every asset given; rank by the words of q. */
  async search(s: SearchQuery): Promise<{ total: number; entries: Array<Entry & { score?: number }> }> {
    const limit = Math.min(100, Math.max(1, s.limit ?? 20));
    const qt = s.q?.trim() ? tokens(s.q) : null;
    const rows = (await this.all())
      .filter((e) => !s.kind || e.kind === s.kind)
      .filter((e) => !s.status || e.status === s.status)
      .filter((e) => !s.source || e.source === s.source)
      .filter((e) => (s.tags ?? []).every((t) => e.tags.includes(cleanTag(t))))
      .filter((e) => (s.assets ?? []).every((a) => e.assets.includes(cleanAsset(a))))
      .map((e) => {
        if (!qt) return { e, score: 0 };
        const title = tokens(e.title);
        const rest = tokens(`${e.body} ${e.raw} ${e.tags.join(" ")} ${e.assets.join(" ")}`);
        let score = 0;
        for (const w of qt) score += (title.has(w) ? 3 : 0) + (rest.has(w) ? 1 : 0);
        return { e, score };
      })
      .filter((x) => !qt || x.score > 0)
      .sort((a, b) => b.score - a.score || b.e.updated_at.localeCompare(a.e.updated_at));
    return { total: rows.length, entries: rows.slice(0, limit).map((x) => (qt ? { ...x.e, score: x.score } : x.e)) };
  }

  /** A trade_review draft written by the system after a live ladder (no edit pass; the agent's reason is the raw). */
  async addSystemDraft(x: { kind: Kind; title: string; body: string; raw: string; assets: string[]; tags: string[]; linked_trades: string[]; source: string }): Promise<Entry> {
    const now = this.clock();
    const entry: Entry = { id: newEntryId(), created_at: nowIso(now), updated_at: nowIso(now), period: null, status: "draft", edited_by: null, ...x };
    await this.#write((entries) => {
      entries.push(entry);
    });
    return entry;
  }
}

export class NotFound extends Error {}

export const parseSearch = (p: URLSearchParams | Record<string, unknown>): SearchQuery => {
  const get = (k: string) => (p instanceof URLSearchParams ? p.get(k) : p[k] == null ? null : p[k]);
  const arr = (k: string) => {
    const v = get(k);
    return v == null ? [] : Array.isArray(v) ? v.map(String) : String(v).split(",").map((s) => s.trim()).filter(Boolean);
  };
  const kind = get("kind");
  if (kind != null && kind !== "" && !KINDS.includes(kind as Kind)) throw new InputError(`kind: one of ${KINDS.join(", ")}`);
  const status = get("status");
  if (status != null && status !== "" && status !== "draft" && status !== "published") throw new InputError("status: draft or published");
  const limit = Number(get("limit") ?? 20);
  return { q: get("q") == null ? null : String(get("q")), tags: arr("tags"), assets: arr("assets"), kind: (kind || null) as Kind | null, status: (status || null) as EntryStatus | null, source: get("source") ? String(get("source")) : null, limit: Number.isFinite(limit) ? limit : 20 };
};
