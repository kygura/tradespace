// The thesis pass of the Fly watch tick (src/watch-cli.ts, every 5 minutes after collection): rechecks every open
// thesis against the tick's tape and pushes one informational alert per thesis whose claims newly broke. Code only, no
// LLM. Each break is pushed once: the claim's durable "alerted" mark is written only after the push was delivered, so a
// failed send (or quiet hours) is tried again next tick, and a break already pushed is pushed again only when the
// claim heals and breaks anew 6 hours or more after that push (ALERT_REARM_MS, ledger.ts). One thesis failing never stops the others.
import { randomUUID } from "node:crypto";
import type { Kv } from "../journal/store.ts";
import { notify } from "../notify.ts";
import type { RadarEvent } from "../watch/types.ts";
import { bridgeSignals } from "./bridge.ts";
import type { Tape } from "./checks.ts";
import { pendingBreaks, recheckRecord, type LedgerDeps } from "./ledger.ts";
import type { LedgerClaim, LedgerEvidence, LedgerThesis } from "./contract.ts";
import { thesisService } from "./service.ts";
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
  /** True once the pass's budget is spent: no further thesis is started; what is left waits for the next tick. */
  timeUp?: () => boolean;
}

export interface RecheckOpenResult {
  checked: number;
  flips: number;
  invalidated: number;
  alerts: number;
  /** Theses with an unpushed break held back by quiet hours. */
  deferred: number;
  errors: Array<{ thesisId: string; error: string }>;
  /** Theses left for the next tick because the budget ran out. */
  skipped: number;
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
  const out: RecheckOpenResult = { checked: 0, flips: 0, invalidated: 0, alerts: 0, deferred: 0, errors: [], skipped: 0 };
  const timeUp = () => (deps.timeUp?.() ? (out.skipped++, true) : false);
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
    if (timeUp()) continue;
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
    if (pendingBreaks(rec).length && timeUp()) continue;
    try {
      await alert(rec);
    } catch (e) {
      fail(rec.thesis.id, e);
    }
  }
  return out;
}

/** The watch's ntfy push for thesis alerts (priority 3, no tags); undefined without NTFY_TOPIC, so the pass tries
 * nothing and marks nothing. */
export function ntfyPush(env: Record<string, string | undefined>, fetchFn: typeof fetch): Push | undefined {
  if (!env.NTFY_TOPIC?.trim()) return undefined;
  return async (title, body) => (await notify(title, body, env, fetchFn, { priority: "3", tags: "" })) === "sent";
}

/** Longest the thesis pass may take in one watch tick; what is left waits for the next tick. */
export const THESIS_PASS_BUDGET_MS = 30_000;

export interface ThesisPassDeps {
  kv: Kv;
  /** The tick's time. */
  now: number;
  tape: Tape;
  /** The tick's fired signals that were written (bridged to open theses). */
  fired: RadarEvent[];
  /** The signal files' directory. */
  dir?: string;
  quiet: boolean;
  push?: Push;
  log: (msg: string) => void;
  budgetMs?: number;
  /** Told how many open theses there were, checked or left for the next tick (the watch's idle wake backstop), with
   * the pass's full result. */
  onChecked?: (n: number, r: RecheckOpenResult) => void;
}

/**
 * The watch tick's thesis pass (docs/THESIS.md): migrate old-style theses, attach the fired signals, recheck every open
 * thesis and push its breaks, within `budgetMs`. Past the budget it starts no further thesis and returns at once; a push
 * still in flight finishes in the background, and everything unmarked is pending next tick. Returns the log line.
 */
export async function thesisPass(d: ThesisPassDeps): Promise<string> {
  const budget = d.budgetMs ?? THESIS_PASS_BUDGET_MS;
  const start = Date.now();
  const work = (async () => {
    const ledger = thesisService(d.kv, () => d.now);
    await ledger.migrate();
    const deps = { store: ledger.store, now: () => new Date(d.now), log: d.log };
    const bridged = await bridgeSignals(deps, d.fired, d.dir);
    const r = await recheckOpenTheses({ ...deps, tape: d.tape, quiet: d.quiet, push: d.push, timeUp: () => Date.now() - start >= budget });
    d.onChecked?.(r.checked + r.skipped, r);
    return `${r.checked} checked, ${r.flips} flip(s), ${r.invalidated} invalidated, ${r.alerts} alert(s)${r.deferred ? `, ${r.deferred} held for quiet hours` : ""}${r.skipped ? `, ${r.skipped} left for the next tick` : ""}${bridged ? `, ${bridged} signal(s) attached` : ""}${r.errors.length ? `, ${r.errors.length} error(s)` : ""}`;
  })();
  work.catch(() => {}); // a failure after the budget ran out has no one to tell
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<string>((res) => (timer = setTimeout(() => res(`timed out after ${budget / 1000}s; the rest waits for the next tick`), budget)));
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}
