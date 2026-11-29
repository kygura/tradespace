// The thesis pass of the Fly watch tick (src/watch-cli.ts, every 5 minutes after collection): rechecks every open
// thesis against the tick's tape and pushes one informational alert per thesis whose claims newly broke. Code only, no
// LLM. Each break is pushed once: the claim's durable "alerted" mark is written only after the push was delivered, so a
// failed send (or quiet hours) is tried again next tick, and a break already pushed is never pushed again until the
// claim heals and breaks anew. One thesis failing never stops the others.
import { randomUUID } from "node:crypto";
import type { Tape } from "./checks.ts";
import { pendingBreaks, recheckRecord, type LedgerDeps } from "./ledger.ts";
import type { LedgerClaim, LedgerEvidence, LedgerThesis } from "./contract.ts";
import { NO_CHANGE, type ThesisRecord, type ThesisStore } from "./store.ts";

/** Sends one push; true only when it was delivered (ntfy answered "sent"). */
export type Push = (title: string, body: string) => Promise<boolean>;

export interface RecheckOpenDeps extends LedgerDeps {
  store: ThesisStore;
  tape: Tape;
  /** Absent: no push and no mark. */
  push?: Push;
  /** Inside the watch's quiet hours: breaks are kept pending, not pushed. */
  quiet?: boolean;
  log?: (msg: string) => void;
}

export interface RecheckOpenResult {
  checked: number;
  flips: number;
  invalidated: number;
  alerts: number;
  /** Theses with an unpushed break held back by quiet hours. */
  deferred: number;
  errors: Array<{ thesisId: string; error: string }>;
}

/** Recently invalidated theses still scanned for an unsent alert (the tick that invalidated them may have failed to send). */
const INVALIDATED_RETRY = 20;

const subjectLabel = (t: LedgerThesis) => (t.subject.kind === "asset" ? t.subject.key : `theme ${t.subject.key}`);

/** The push for a thesis's unpushed breaks, or null. Facts only: subject, claim text, observed value, source, time. Pure. */
export function breakAlert(thesis: LedgerThesis, pending: ReadonlyArray<{ claim: LedgerClaim; tape: Extract<LedgerEvidence, { kind: "tape" }> | null }>): { title: string; body: string } | null {
  if (!pending.length) return null;
  const subject = subjectLabel(thesis);
  const lines = pending.map(({ claim: c, tape }) => {
    const value = tape?.source.value ?? c.lastValue;
    const where = [tape?.source.source.label, tape?.source.ts ?? c.checkedAt].filter(Boolean).join(", ");
    return `${c.kind === "invalidation" ? "Invalidation triggered" : "Claim contradicted"}: ${c.text}. Observed ${value ?? "n/a"}${where ? ` (${where})` : ""}`;
  });
  return { title: thesis.status === "invalidated" ? `Thesis invalidated: ${subject}` : `Thesis claim broke: ${subject}`, body: lines.join("\n") };
}

function alertFor(rec: ThesisRecord) {
  const pending = pendingBreaks(rec);
  const tapes = rec.evidence.filter((e): e is Extract<LedgerEvidence, { kind: "tape" }> => e.kind === "tape" && e.polarity === "contradicts");
  return { pending, alert: breakAlert(rec.thesis, pending.map((claim) => ({ claim, tape: tapes.filter((e) => e.claimId === claim.id).at(-1) ?? null }))) };
}

export async function recheckOpenTheses(deps: RecheckOpenDeps): Promise<RecheckOpenResult> {
  const out: RecheckOpenResult = { checked: 0, flips: 0, invalidated: 0, alerts: 0, deferred: 0, errors: [] };
  const id = deps.id ?? randomUUID;
  const fail = (thesisId: string, e: unknown) => {
    const error = e instanceof Error ? e.message : String(e);
    out.errors.push({ thesisId, error });
    deps.log?.(`thesis ${thesisId}: ${error}`);
  };

  const alert = async (rec: ThesisRecord) => {
    const { pending, alert } = alertFor(rec);
    if (!alert || !deps.push) return;
    if (deps.quiet) {
      out.deferred++;
      return;
    }
    if (!(await deps.push(alert.title, alert.body))) throw new Error("alert send failed; retried next tick");
    const at = deps.now().toISOString();
    // Marked only after delivery, and only while the claim is still in the status that was pushed.
    await deps.store.mutate(rec.thesis.subject, (doc) => {
      const r = doc.theses.find((t) => t.thesis.id === rec.thesis.id);
      if (!r) return NO_CHANGE;
      for (const p of pending) {
        const c = r.claims.find((x) => x.id === p.id);
        if (c && c.status === p.status && !r.alerted[c.id]) r.alerted[c.id] = at;
      }
      return { doc, value: true };
    });
    out.alerts++;
  };

  const docs = await deps.store.all();
  for (const doc of docs) {
    const open = doc.theses.find((t) => t.thesis.status === "open");
    if (!open) continue;
    try {
      let res = { flips: 0, invalidated: false };
      const after = await deps.store.mutate(doc.subject, (d) => {
        const rec = d.theses.find((t) => t.thesis.id === open.thesis.id);
        if (!rec || rec.thesis.status !== "open") return NO_CHANGE;
        const r = recheckRecord(rec, deps.tape, id);
        res = { flips: r.flips.length, invalidated: r.invalidated };
        return r.changed ? { doc: d, value: structuredClone(rec) } : NO_CHANGE;
      });
      out.checked++;
      out.flips += res.flips;
      if (res.invalidated) out.invalidated++;
      await alert(after === NO_CHANGE ? open : after);
    } catch (e) {
      fail(open.thesis.id, e);
    }
  }
  // An invalidation whose push failed or was deferred: the thesis is no longer open, so the loop above skipped it.
  const invalidated = docs.flatMap((d) => d.theses).filter((t) => t.thesis.status === "invalidated").sort((a, b) => b.thesis.updatedAt.localeCompare(a.thesis.updatedAt)).slice(0, INVALIDATED_RETRY);
  for (const rec of invalidated) {
    try {
      await alert(rec);
    } catch (e) {
      fail(rec.thesis.id, e);
    }
  }
  return out;
}
