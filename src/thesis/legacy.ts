// The per-coin user theses (src/journal/thesis.ts, `JournalData.theses`: bias, text, invalidation price, review-by),
// folded into the ledger. The ledger is the source of truth; the old rows are never changed or deleted (rollback: point
// the readers back at `d.theses`).
//
// Migration: each old row becomes, once, an operator revision on the coin's asset thesis (bias → stance, text →
// summary, invalidation price → a price_vs_level invalidation claim; no price, or a neutral bias, → an `unknown`-kind
// invalidation claim). It is idempotent per row version: the subject document remembers which row version (time and content) it
// last took (SubjectDoc.legacy), inside the same compare-and-set as the revision, so two instances migrating at once write
// one revision. It runs lazily on the first read of the theses (userTheses) or by hand (`bun run thesis migrate`).
//
// The desk's old Theses page still saves rows with PUT /api/theses/:coin; a saved row has a new `updated`, so the next
// sync appends it as an operator revision (retiring only the claims the previous sync added). Readers that took the
// old rows (plan fit, research context, weekly review, /api/state) now take userTheses(): the open asset theses of the
// ledger in the old row shape.
import { createHash, randomUUID } from "node:crypto";
import type { Kv } from "../journal/store.ts";
import type { Thesis } from "../journal/thesis.ts";
import type { NewClaim, RevisionInput, ThesisSubject } from "./contract.ts";
import { applyRevision, liveClaims, openRecord, type LedgerDeps } from "./ledger.ts";
import { NO_CHANGE, ThesisStore, type SubjectDoc } from "./store.ts";

/** The invalidation claim for an old row: a price check when it has a level and a side, else an `unknown` check. */
export function legacyInvalidation(t: Pick<Thesis, "coin" | "bias" | "invalidation">): NewClaim {
  if (t.invalidation != null && t.bias !== "neutral") {
    const below = t.bias === "long";
    return { kind: "invalidation", text: `${t.coin} trades ${below ? "below" : "above"} ${t.invalidation} (the invalidation written on the Theses page)`, check: { kind: "price_vs_level", asset: t.coin, op: below ? "<" : ">", level: t.invalidation } };
  }
  const reason = t.invalidation != null ? `a neutral thesis gives no side for the level ${t.invalidation}` : "no invalidation price was written";
  return { kind: "invalidation", text: `${t.coin}: ${reason}; restate it as a check`, check: { kind: "unknown", reason } };
}

/** The operator revision an old row becomes. `retire`: the claims the previous sync of this row added, still live. */
export function legacyRevision(t: Thesis, opts: { first: boolean; retire: string[] }): RevisionInput {
  return {
    stance: t.bias,
    summary: t.text.trim() || `${t.coin} ${t.bias} (written on the Theses page without text)`,
    reason: opts.first ? `Migrated from the per-coin thesis written on the Theses page (updated ${t.updated}).` : `Edited on the Theses page (updated ${t.updated}).`,
    runId: null,
    author: "operator",
    addClaims: [legacyInvalidation(t)],
    retireClaimIds: opts.retire,
    evidence: [],
  };
}

/** A row's version: its time and content (two saves in the same millisecond still differ). */
export const legacyStamp = (t: Thesis) => `${t.updated}|${createHash("sha256").update(JSON.stringify([t.bias, t.text, t.invalidation])).digest("hex").slice(0, 16)}`;

/** Rows already synced in this process, per store: coin → stamp. Saves a read per row per request. */
const synced = new WeakMap<Kv, Map<string, string>>();

/** Syncs the old rows into the ledger (see the header). Returns the coins that got a revision. Idempotent. */
export async function syncLegacy(store: ThesisStore, rows: Thesis[], deps: LedgerDeps): Promise<string[]> {
  const id = deps.id ?? randomUUID;
  const memo = synced.get(store.kv) ?? synced.set(store.kv, new Map()).get(store.kv)!;
  const done: string[] = [];
  for (const row of rows) {
    const stamp = legacyStamp(row);
    if (memo.get(row.coin) === stamp) continue;
    const subject: ThesisSubject = { kind: "asset", key: row.coin };
    const r = await store.mutate(subject, (doc) => {
      if (doc.legacy?.stamp === stamp) return NO_CHANGE;
      const open = openRecord(doc);
      const liveIds = new Set(open ? liveClaims(open).map((c) => c.id) : []);
      const retire = open && doc.legacy?.thesisId === open.thesis.id ? doc.legacy.claimIds.filter((c) => liveIds.has(c)) : [];
      // The row's own time for its revision (the thesis was written then), never earlier than the head.
      const prev = open?.revisions.at(-1)?.at;
      const at = prev && prev > row.updated ? prev : new Date(row.updated).toISOString();
      const rev = applyRevision(doc, legacyRevision(row, { first: !doc.legacy, retire }), at, id);
      doc.legacy = { stamp, thesisId: rev.thesis.id, rev: rev.revision.rev, claimIds: rev.addedClaims.map((c) => c.id) };
      return { doc, value: row.coin };
    });
    memo.set(row.coin, stamp);
    if (r !== NO_CHANGE) done.push(r);
  }
  return done;
}

/** The open asset theses in the old row shape. A thesis whose head is still the synced row shows that row as written. */
export function legacyView(docs: SubjectDoc[], rows: Thesis[]): Thesis[] {
  const out: Thesis[] = [];
  for (const doc of docs) {
    const rec = openRecord(doc);
    if (doc.subject.kind !== "asset" || !rec) continue;
    const row = rows.find((r) => r.coin === doc.subject.key);
    const l = doc.legacy;
    if (row && l && l.stamp === legacyStamp(row) && l.thesisId === rec.thesis.id && l.rev === rec.thesis.headRev) {
      out.push(row);
      continue;
    }
    const price = liveClaims(rec).find((c) => c.kind === "invalidation" && c.check.kind === "price_vs_level");
    out.push({
      coin: doc.subject.key,
      bias: rec.thesis.stance,
      text: rec.revisions.at(-1)!.summary,
      invalidation: price?.check.kind === "price_vs_level" ? price.check.level : null,
      review_by: row?.review_by ?? null,
      updated: rec.thesis.updatedAt,
    });
  }
  return out.sort((a, b) => a.coin.localeCompare(b.coin));
}

/** What the readers of the old per-coin theses read now: syncs the old rows, then the ledger's open asset theses. */
export async function userTheses(kv: Kv, rows: Thesis[], deps: LedgerDeps = { now: () => new Date() }): Promise<Thesis[]> {
  const store = new ThesisStore(kv);
  try {
    await syncLegacy(store, rows, deps);
    return legacyView(await store.all(), rows);
  } catch (e) {
    // A store that cannot be read must not take the desk down: the old rows, as before the ledger.
    console.error("thesis ledger unreadable, using the old per-coin theses:", e instanceof Error ? e.message : e);
    return rows;
  }
}
