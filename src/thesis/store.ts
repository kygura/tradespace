// Where the thesis ledger lives: the journal's Kv (Upstash Redis in production, JSON files in dev, memory in tests;
// src/journal/store.ts). One document per subject, written only by compare-and-set (Kv.setIfVersion):
//
//   thesis:index                 { subjects: { "asset:ETH": [thesis ids, oldest first] } }
//   thesis:s:<kind>:<key>        SubjectDoc: every thesis the subject ever had, with its revisions, claims and evidence
//
// Why one document per subject: the rules that must hold together (one open thesis per subject, rev = head + 1, retire
// only live claims, every revision leaves a live invalidation) all live inside one subject, so one versioned write
// covers them. KV has no transactions; a writer reads the document and its version, applies its change in memory and
// writes it back only if the version has not moved (Lua EVAL on Upstash, a lock file on disk). A writer that lost the
// race re-reads and re-applies, re-checking every rule against the fresh document: two racing writers can never both
// open a thesis or drop each other's revision. The index is only ever added to, also by compare-and-set: the subject
// before its document is first written (a listed subject may have no document yet; never the reverse), a thesis id
// after the write that created it.
import type { Kv } from "../journal/store.ts";
import { EVIDENCE_CAP, subjectId, upgradeStoredCheck, type LedgerClaim, type LedgerEvidence, type LedgerThesis, type ThesisRevision, type ThesisSubject } from "./contract.ts";

/** One thesis with its history. `alerted`: claim id → when its current break was pushed (durable, see recheck.ts). */
export type ThesisRecord = { thesis: LedgerThesis; revisions: ThesisRevision[]; claims: LedgerClaim[]; evidence: LedgerEvidence[]; alerted: Record<string, string>; evidenceTrimmed: number };

/** What the per-coin user thesis (src/journal/thesis.ts) last synced into this subject: see legacy.ts. */
export type LegacyMark = { stamp: string; thesisId: string; rev: number; claimIds: string[] };

/** Theses oldest first; at most one is `open`. */
export type SubjectDoc = { subject: ThesisSubject; theses: ThesisRecord[]; legacy?: LegacyMark };

export const INDEX_KEY = "thesis:index";
export const docKey = (s: ThesisSubject) => `thesis:s:${subjectId(s)}`;
type Index = { subjects: Record<string, string[]> };

/** A write that kept losing the race. Nothing was written; re-read and retry. */
export class ThesisConflictError extends Error {
  override readonly name = "ThesisConflictError";
}

/** Returned by a mutate function to write nothing. */
export const NO_CHANGE = Symbol("no-change");
export type Mutation<T> = { doc: SubjectDoc; value: T } | typeof NO_CHANGE;

const RETRIES = 6;
const backoff = (i: number) => new Promise((r) => setTimeout(r, Math.min(200, 5 * 2 ** i) * (0.5 + Math.random())));

const parseSubjectId = (id: string): ThesisSubject | null => {
  const i = id.indexOf(":");
  const kind = id.slice(0, i);
  return kind === "asset" || kind === "theme" ? { kind, key: id.slice(i + 1) } : null;
};

/** Past EVIDENCE_CAP the oldest tape rows go first (a flapping claim writes one per flip), then the oldest of the rest;
 * the count trimmed is kept on the record. */
export function capEvidence(rec: ThesisRecord): ThesisRecord {
  const over = rec.evidence.length - EVIDENCE_CAP;
  if (over <= 0) return rec;
  const order = rec.evidence.map((e, i) => ({ tape: e.kind === "tape", i })).sort((a, b) => Number(b.tape) - Number(a.tape) || a.i - b.i);
  const drop = new Set(order.slice(0, over).map((x) => x.i));
  return { ...rec, evidence: rec.evidence.filter((_, i) => !drop.has(i)), evidenceTrimmed: rec.evidenceTrimmed + over };
}

/** A stored document in today's shape: checks written under an older contract are mapped (upgradeStoredCheck). Every
 * read goes through this, so the next write stores the new shape. */
export function upgradeDoc(doc: SubjectDoc): SubjectDoc {
  for (const t of doc.theses) for (const c of t.claims) c.check = upgradeStoredCheck(c.check);
  return doc;
}

/** The ledger's storage on any Kv. One implementation; the Kv backends are what differ, and one test suite runs on all three. */
export class ThesisStore {
  constructor(
    readonly kv: Kv,
    readonly log: (msg: string) => void = (m) => console.warn(m),
  ) {}

  async read(subject: ThesisSubject): Promise<SubjectDoc | null> {
    const { value } = await this.kv.getVersioned(docKey(subject));
    return value && typeof value === "object" ? upgradeDoc(structuredClone(value as SubjectDoc)) : null;
  }

  /** Every subject that ever had a thesis, with its thesis ids. */
  async index(): Promise<Array<{ subject: ThesisSubject; ids: string[] }>> {
    const { value } = await this.kv.getVersioned(INDEX_KEY);
    const subjects = (value as Index | null)?.subjects ?? {};
    return Object.entries(subjects).flatMap(([id, ids]) => {
      const s = parseSubjectId(id);
      return s ? [{ subject: s, ids }] : [];
    });
  }

  /** Every subject document, in index order. */
  async all(): Promise<SubjectDoc[]> {
    const docs = await Promise.all((await this.index()).map((i) => this.read(i.subject)));
    return docs.filter((d): d is SubjectDoc => d !== null);
  }

  /** The subject holding a thesis id: by the index, else (an id whose index entry a crash lost) by the documents. */
  async subjectOf(thesisId: string): Promise<ThesisSubject | null> {
    const hit = (await this.index()).find((i) => i.ids.includes(thesisId));
    if (hit) return hit.subject;
    return (await this.all()).find((d) => d.theses.some((t) => t.thesis.id === thesisId))?.subject ?? null;
  }

  async #addToIndex(subject: ThesisSubject, ids: string[]): Promise<void> {
    const sid = subjectId(subject);
    for (let i = 0; i < RETRIES * 2; i++) {
      const { value, version } = await this.kv.getVersioned(INDEX_KEY);
      const idx: Index = { subjects: { ...((value as Index | null)?.subjects ?? {}) } };
      const have = idx.subjects[sid];
      const add = ids.filter((x) => !have?.includes(x));
      if (have && !add.length) return;
      idx.subjects[sid] = [...(have ?? []), ...add];
      if (await this.kv.setIfVersion(INDEX_KEY, version, idx)) return;
      await backoff(i);
    }
    throw new ThesisConflictError("the thesis index kept changing; retry");
  }

  /**
   * Read, change, compare-and-set. `fn` gets a copy of the subject's document (a fresh empty one when it has none) and
   * returns the new document with a value, or NO_CHANGE. On a lost race it runs again on the fresh document, so its
   * checks always see what it writes over. Throws what `fn` throws, or ThesisConflictError when it never got through.
   */
  async mutate<T>(subject: ThesisSubject, fn: (doc: SubjectDoc) => Mutation<T>): Promise<T | typeof NO_CHANGE> {
    const key = docKey(subject);
    for (let i = 0; i < RETRIES; i++) {
      const { value, version } = await this.kv.getVersioned(key);
      const doc: SubjectDoc = value && typeof value === "object" ? upgradeDoc(structuredClone(value as SubjectDoc)) : { subject, theses: [] };
      const before = new Set(doc.theses.map((t) => t.thesis.id));
      const m = fn(doc);
      if (m === NO_CHANGE) return NO_CHANGE;
      // The subject is indexed before its document is first written (so it is always listed); a new thesis id after
      // the write wins (so a write that lost the race leaves no id behind).
      const fresh = m.doc.theses.map((t) => t.thesis.id).filter((x) => !before.has(x));
      if (version === 0) await this.#addToIndex(subject, []);
      const out: SubjectDoc = { ...m.doc, theses: m.doc.theses.map(capEvidence) };
      if (await this.kv.setIfVersion(key, version, out)) {
        // The write landed: never report it as a conflict (a caller would retry and duplicate it). An id the index
        // missed is still found by the document scan (subjectOf); the subject itself was indexed before.
        if (fresh.length)
          await this.#addToIndex(subject, fresh).catch((e: unknown) => this.log(`thesis index not updated for ${fresh.join(", ")} (${subjectId(subject)}): ${e instanceof Error ? e.message : e}`));
        return m.value;
      }
      await backoff(i);
    }
    throw new ThesisConflictError(`${subjectId(subject)} kept changing under this write; re-read it and retry`);
  }
}
