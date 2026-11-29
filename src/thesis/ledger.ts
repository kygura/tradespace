// Thesis ledger rules. revise() is how a thesis is born and changed; recheckRecord() evaluates every live claim against
// the tape and writes what flipped; closeThesis() retires it; readMemory() and listTheses() are the read-backs. No LLM
// call anywhere: the clock, the id generator and the tape are injected.
import { createHash, randomUUID } from "node:crypto";
import { claimStatus, evaluateCheck, type Tape } from "./checks.ts";
import { MEMORY_WINDOW, THESIS_LIMITS, type LedgerClaim, type LedgerClaimStatus, type LedgerEvidence, type LedgerThesis, type LedgerThesisStatus, type RevisionInput, type ThesisAuthor, type ThesisListItem, type ThesisMemory, type ThesisRevision, type ThesisSubject } from "./contract.ts";
import { NO_CHANGE, ThesisConflictError, type SubjectDoc, type ThesisRecord, type ThesisStore } from "./store.ts";

export interface LedgerDeps {
  now(): Date;
  /** Ids for theses, claims and evidence. Default: crypto.randomUUID. */
  id?(): string;
}

export type LedgerErrorCode = "retire_not_live" | "bad_claim_ref" | "no_invalidation" | "not_found" | "not_open" | "conflict";
/** HTTP status per code, the same as hypertrade's. */
export const LEDGER_STATUS: Record<LedgerErrorCode, number> = { retire_not_live: 422, bad_claim_ref: 422, no_invalidation: 422, not_found: 404, not_open: 409, conflict: 409 };

/** A request the ledger refuses; nothing was written. `conflict`: other writes kept getting there first; re-read and retry. */
export class LedgerError extends Error {
  override readonly name = "LedgerError";
  constructor(
    readonly code: LedgerErrorCode,
    message: string,
  ) {
    super(message);
  }
}

async function orConflict<T>(p: Promise<T>): Promise<T> {
  try {
    return await p;
  } catch (e) {
    if (e instanceof ThesisConflictError) throw new LedgerError("conflict", e.message);
    throw e;
  }
}

const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

/** Host lowercased (by URL), fragment and utm_* dropped, no trailing slash: the same page cited twice is one row. */
export function normalizeUrl(url: string): string {
  const u = new URL(url);
  u.hash = "";
  for (const k of [...u.searchParams.keys()]) if (k.toLowerCase().startsWith("utm_")) u.searchParams.delete(k);
  u.pathname = u.pathname.replace(/\/+$/, "") || "/";
  return u.toString();
}
/** One web source per (page, claim) per thesis. */
export const webDedupeKey = (url: string, claimId: string | null) => `web:${claimId ?? "-"}:${createHash("sha256").update(normalizeUrl(url)).digest("hex").slice(0, 32)}`;
/** One tape row per (claim, new status, observation time). */
export const tapeDedupeKey = (claimId: string, status: LedgerClaimStatus, ts: string) => `tape:${claimId}:${status}:${ts}`;

/** Adds a row unless its dedupe key (or id) is already on the thesis. True when added. */
export function pushEvidence(rec: ThesisRecord, e: LedgerEvidence): boolean {
  if (rec.evidence.some((x) => x.id === e.id || x.dedupeKey === e.dedupeKey)) return false;
  rec.evidence.push(e);
  return true;
}

export const openRecord = (doc: SubjectDoc | null) => doc?.theses.find((t) => t.thesis.status === "open") ?? null;
export const liveClaims = (rec: ThesisRecord) => rec.claims.filter((c) => c.retiredRev === null);
const head = (rec: ThesisRecord) => rec.revisions.at(-1)!;

export interface ReviseResult {
  thesis: LedgerThesis;
  revision: ThesisRevision;
  /** True when this call opened a new thesis (rev 1). */
  created: boolean;
  /** The claims this revision added, in `addClaims` order, with their new stable ids. */
  addedClaims: LedgerClaim[];
}

/**
 * Applies a revision to the subject's document: opens a thesis at rev 1, or appends rev n + 1 to the open one. Throws
 * LedgerError (the document untouched) when a retired claim is not live, an evidence claimRef does not resolve, or the
 * revision would leave no live invalidation. Pure over the document; `at` is the revision's time.
 */
export function applyRevision(doc: SubjectDoc, inp: RevisionInput, at: string, id: () => string): ReviseResult {
  const open = openRecord(doc);
  const live = open ? liveClaims(open) : [];
  const liveIds = new Set(live.map((c) => c.id));
  const retire = new Set(inp.retireClaimIds);
  for (const r of retire) if (!liveIds.has(r)) throw new LedgerError("retire_not_live", `claim ${r} is not a live claim of this thesis`);

  const thesisId = open?.thesis.id ?? id();
  const rev = (open?.thesis.headRev ?? 0) + 1;
  const addedClaims = inp.addClaims.map((c): LedgerClaim => ({ ...c, id: id(), thesisId, status: "unknown", addedRev: rev, retiredRev: null, checkedAt: null, lastValue: null }) as LedgerClaim);
  const stays = [...live.filter((c) => !retire.has(c.id)), ...addedClaims];
  if (!stays.some((c) => c.kind === "invalidation")) throw new LedgerError("no_invalidation", "a living thesis needs at least one invalidation claim: what would prove it wrong");

  const evidence = inp.evidence.map((e, i): LedgerEvidence => {
    // A retired claim can still be cited by the revision that retires it (the source is why it goes).
    const claimId = e.claimRef === null ? null : typeof e.claimRef === "number" ? addedClaims[e.claimRef]?.id : liveIds.has(e.claimRef) ? e.claimRef : undefined;
    if (claimId === undefined) throw new LedgerError("bad_claim_ref", `evidence[${i}].claimRef ${JSON.stringify(e.claimRef)} is neither a live claim id nor an index into addClaims`);
    return { id: id(), thesisId, claimId, kind: "web", polarity: e.polarity, at, runId: inp.runId, note: e.note, source: { ...e.source, observed: false }, dedupeKey: webDedupeKey(e.source.url, claimId) };
  });

  const revision: ThesisRevision = { thesisId, rev, at, author: inp.author, runId: inp.runId, stance: inp.stance, summary: inp.summary, reason: inp.reason };
  let rec: ThesisRecord;
  if (open) {
    rec = open;
    rec.thesis = { ...rec.thesis, headRev: rev, stance: inp.stance, updatedAt: at };
    for (const c of rec.claims) if (retire.has(c.id)) c.retiredRev = rev;
  } else {
    rec = { thesis: { id: thesisId, subject: doc.subject, status: "open", stance: inp.stance, headRev: 1, createdAt: at, updatedAt: at }, revisions: [], claims: [], evidence: [], alerted: {}, evidenceTrimmed: 0 };
    doc.theses.push(rec);
  }
  rec.revisions.push(revision);
  rec.claims.push(...addedClaims);
  for (const e of evidence) pushEvidence(rec, e);
  return { thesis: structuredClone(rec.thesis), revision, created: !open, addedClaims };
}

/** Opens or revises the subject's thesis (applyRevision under the store's compare-and-set). `at` defaults to now. */
export async function revise(store: ThesisStore, subject: ThesisSubject, inp: RevisionInput, deps: LedgerDeps & { at?: string }): Promise<ReviseResult> {
  const id = deps.id ?? randomUUID;
  const r = await orConflict(
    store.mutate(subject, (doc) => {
      const prev = openRecord(doc)?.revisions.at(-1)?.at;
      const want = deps.at ?? deps.now().toISOString();
      // Revisions never go back in time, even when the clock or a migrated stamp says earlier.
      const at = prev && prev > want ? prev : want;
      const value = applyRevision(doc, inp, at, id);
      return { doc, value };
    }),
  );
  return r as ReviseResult;
}

/** Closes an open thesis with a final operator revision that records why. Throws LedgerError not_found / not_open / conflict. */
export async function closeThesis(store: ThesisStore, thesisId: string, reason: string, deps: LedgerDeps & { author?: ThesisAuthor }): Promise<LedgerThesis> {
  const subject = await store.subjectOf(thesisId);
  if (!subject) throw new LedgerError("not_found", `thesis ${thesisId} does not exist`);
  const r = await orConflict(
    store.mutate(subject, (doc) => {
      const rec = doc.theses.find((t) => t.thesis.id === thesisId);
      if (!rec) throw new LedgerError("not_found", `thesis ${thesisId} does not exist`);
      if (rec.thesis.status !== "open") throw new LedgerError("not_open", `thesis ${thesisId} is ${rec.thesis.status}`);
      const h = head(rec);
      const now = deps.now().toISOString();
      const at = h.at > now ? h.at : now;
      const rev = rec.thesis.headRev + 1;
      rec.revisions.push({ thesisId, rev, at, author: deps.author ?? "operator", runId: null, stance: rec.thesis.stance, summary: h.summary, reason: clip(reason, THESIS_LIMITS.reason) });
      rec.thesis = { ...rec.thesis, status: "closed", headRev: rev, updatedAt: at };
      return { doc, value: structuredClone(rec.thesis) };
    }),
  );
  return r as LedgerThesis;
}

const byUpdatedNewest = (a: ThesisRecord, b: ThesisRecord) => b.thesis.updatedAt.localeCompare(a.thesis.updatedAt) || (a.thesis.id < b.thesis.id ? -1 : 1);

/** The subject's open thesis, else its most recently updated one (check `thesis.status`), with its recent history. */
export function memoryOf(doc: SubjectDoc | null, window: { revisions: number; evidence: number } = MEMORY_WINDOW): ThesisMemory | null {
  const rec = openRecord(doc) ?? [...(doc?.theses ?? [])].sort(byUpdatedNewest)[0];
  if (!rec) return null;
  return structuredClone({
    thesis: rec.thesis,
    head: head(rec),
    claims: liveClaims(rec),
    revisions: [...rec.revisions].reverse().slice(0, window.revisions),
    evidence: rec.evidence.map((e, seq) => ({ e, seq })).sort((a, b) => b.e.at.localeCompare(a.e.at) || b.seq - a.seq).slice(0, window.evidence).map(({ e }) => e),
  });
}

export const readMemory = async (store: ThesisStore, subject: ThesisSubject) => memoryOf(await store.read(subject));

/** Theses newest first with their head revision and live claims. Default 50. */
export async function listTheses(store: ThesisStore, args: { status?: LedgerThesisStatus; limit?: number } = {}): Promise<{ items: ThesisListItem[] }> {
  const recs = (await store.all()).flatMap((d) => d.theses).filter((t) => !args.status || t.thesis.status === args.status);
  return { items: recs.sort(byUpdatedNewest).slice(0, args.limit ?? 50).map((r) => structuredClone({ thesis: r.thesis, head: head(r), claims: liveClaims(r) })) };
}

// ---------- recheck ----------

export interface ClaimFlip {
  claimId: string;
  kind: LedgerClaim["kind"];
  text: string;
  from: LedgerClaimStatus;
  to: LedgerClaimStatus;
  value: number | string | null;
  ts: string | null;
  /** The tape evidence row written for this flip; null for a flip to unknown. */
  evidenceId: string | null;
}

/** A status flip or a reading older than this rewrites the claim's checkedAt/lastValue; otherwise a pass writes nothing. */
export const CHECK_REFRESH_MS = 60 * 60_000;

/** A claim breaks when contradicted (claim) or triggered (invalidation); each break is pushed once. */
export const isBreak = (s: LedgerClaimStatus) => s === "contradicted" || s === "triggered";
/** A check back to supported / clear ends the break, so a later one may alert again. Unknown (a data gap) keeps the mark. */
export const healed = (s: LedgerClaimStatus) => s === "supported" || s === "clear";
/** A claim's alert mark outlives a heal for this long: a claim flapping around its level pushes at most once per window. */
export const ALERT_REARM_MS = 6 * 60 * 60_000;

/**
 * Re-evaluates every live claim of an open thesis record against the tape, in place. A status that changed gets one tape
 * evidence row (confirms for → supported/clear, contradicts for → contradicted/triggered; none for → unknown). A
 * triggered invalidation invalidates the thesis with a `system` revision naming the claim and the observed value.
 * Returns whether anything needs writing. Pure but for `id`.
 */
export function recheckRecord(rec: ThesisRecord, tape: Tape, id: () => string): { changed: boolean; flips: ClaimFlip[]; invalidated: boolean } {
  if (rec.thesis.status !== "open") return { changed: false, flips: [], invalidated: false };
  const checkedAt = new Date(tape.now).toISOString();
  const flips: ClaimFlip[] = [];
  const triggered: Array<{ claim: LedgerClaim; value: number | string | null; ts: string | null }> = [];
  let changed = false;
  for (const c of liveClaims(rec)) {
    const r = evaluateCheck(c.check, tape);
    const to = claimStatus(c.kind, r.status);
    const value = r.evidence?.value ?? null;
    const ts = r.evidence?.ts ?? null;
    if (to !== c.status) {
      let evidenceId: string | null = null;
      if (to !== "unknown" && r.evidence) {
        const row: LedgerEvidence = { id: id(), thesisId: rec.thesis.id, claimId: c.id, kind: "tape", polarity: healed(to) ? "confirms" : "contradicts", at: checkedAt, runId: null, note: `${c.status} → ${to}`, source: r.evidence, dedupeKey: tapeDedupeKey(c.id, to, r.evidence.ts) };
        if (pushEvidence(rec, row)) evidenceId = row.id;
      }
      flips.push({ claimId: c.id, kind: c.kind, text: c.text, from: c.status, to, value, ts, evidenceId });
      // The mark clears on a heal, or on a new break after a heal, once it is ALERT_REARM_MS old; a younger mark stays
      // (a re-break inside the window is not pushed again).
      const mark = rec.alerted[c.id];
      if (mark && tape.now - Date.parse(mark) >= ALERT_REARM_MS && (healed(to) || (healed(c.status) && isBreak(to)))) delete rec.alerted[c.id];
    }
    if (to !== c.status || !c.checkedAt || tape.now - Date.parse(c.checkedAt) >= CHECK_REFRESH_MS) {
      Object.assign(c, { status: to, checkedAt, lastValue: value });
      changed = true;
    }
    if (to === "triggered") triggered.push({ claim: c, value, ts });
  }
  if (!triggered.length) return { changed, flips, invalidated: false };
  const h = head(rec);
  const at = h.at > checkedAt ? h.at : checkedAt;
  const rev = rec.thesis.headRev + 1;
  const reason = triggered.map((t) => `"${t.claim.text}" triggered (observed ${t.value ?? "n/a"}${t.ts ? ` at ${t.ts}` : ""})`).join("; ");
  rec.revisions.push({ thesisId: rec.thesis.id, rev, at, author: "system", runId: null, stance: rec.thesis.stance, summary: h.summary, reason: clip(`Invalidated: ${reason}`, THESIS_LIMITS.reason) });
  rec.thesis = { ...rec.thesis, status: "invalidated", headRev: rev, updatedAt: at };
  return { changed: true, flips, invalidated: true };
}

/** Live claims in a break status not yet pushed for that break, in insertion order. */
export const pendingBreaks = (rec: ThesisRecord) => liveClaims(rec).filter((c) => isBreak(c.status) && !rec.alerted[c.id]);

/** Appends a record row (a bridge) to the subject's OPEN thesis. Never opens one. False for no open thesis or a repeat. */
export async function appendToOpen(store: ThesisStore, subject: ThesisSubject, row: (thesis: LedgerThesis) => Omit<Extract<LedgerEvidence, { kind: "record" }>, "thesisId" | "id">, deps: LedgerDeps): Promise<boolean> {
  const id = deps.id ?? randomUUID;
  // Read first: most signals are on coins without a thesis, and a read costs less than a write attempt.
  if (!openRecord(await store.read(subject))) return false;
  const r = await store.mutate(subject, (doc) => {
    const rec = openRecord(doc);
    if (!rec) return NO_CHANGE;
    const e = { ...row(rec.thesis), thesisId: rec.thesis.id, id: id() } as LedgerEvidence;
    return pushEvidence(rec, e) ? { doc, value: true } : NO_CHANGE;
  });
  return r === true;
}

