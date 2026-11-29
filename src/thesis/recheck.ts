// The thesis pass of the Fly watch tick (src/watch-cli.ts, every 5 minutes after collection): rechecks every open
// thesis against the tick's tape and sends one informational alert per thesis whose claims newly broke: a high
// `thesis_break` item on the signal queue (queueBreaks), which wakes the routine by the watch's wake policy, quiet hours
// included. Code only, no LLM. Each break is sent once: the claim's durable "alerted" mark is written only after the
// item was written, so a failed write is tried again next tick (the item's id is the break's, so a retry never queues
// it twice), and a break already sent is sent again only when the claim heals and breaks anew 6 hours or more after
// that (ALERT_REARM_MS, ledger.ts). One thesis failing never stops the others.
import { randomUUID } from "node:crypto";
import type { Kv } from "../journal/store.ts";
import { appendItems, deskItem } from "../watch/queue.ts";
import type { RadarEvent } from "../watch/types.ts";
import { bridgeSignals } from "./bridge.ts";
import type { Tape } from "./checks.ts";
import { pendingBreaks, recheckRecord, type LedgerDeps } from "./ledger.ts";
import type { LedgerClaim, LedgerEvidence, LedgerThesis, ThesisCheck } from "./contract.ts";
import { thesisService } from "./service.ts";
import { NO_CHANGE, type ThesisRecord, type ThesisStore } from "./store.ts";

/** Sends one break alert; true only when it was delivered (written to the signal queue). */
export type Push = (alert: BreakAlert) => Promise<boolean>;

export interface RecheckOpenDeps extends LedgerDeps {
  store: ThesisStore;
  tape: Tape;
  /** Absent: no alert and no mark. */
  push?: Push;
  log?: (msg: string) => void;
  /** True once the pass's budget is spent: no further thesis is started; what is left waits for the next tick. */
  timeUp?: () => boolean;
}

export interface RecheckOpenResult {
  checked: number;
  flips: number;
  invalidated: number;
  alerts: number;
  errors: Array<{ thesisId: string; error: string }>;
  /** Theses left for the next tick because the budget ran out. */
  skipped: number;
}

/** Recently invalidated theses still scanned for an unsent alert (the tick that invalidated them may have failed to send). */
const INVALIDATED_RETRY = 20;

const subjectLabel = (t: LedgerThesis) => (t.subject.kind === "asset" ? t.subject.key : `theme ${t.subject.key}`);

/** A check in a few words, its level included: "price_vs_level ETH < 2000". Pure. */
export function checkText(c: ThesisCheck): string {
  switch (c.kind) {
    case "unknown":
      return "no machine check";
    case "event_exists":
      return `event_exists "${c.query}" within ${c.since_h}h`;
    case "funding_sign":
      return `funding_sign ${c.asset} ${c.sign}`;
    case "metric_threshold":
      return `${c.series} ${c.op} ${c.value}`;
    case "price_vs_level":
      return `price_vs_level ${c.asset} ${c.op} ${c.level}`;
    case "price_held":
      return `price_held ${c.asset} ${c.op} ${c.level} for ${c.window_h}h`;
    case "oi_change":
      return `oi_change ${c.asset} ${c.op} ${c.pct}% over ${c.window_h}h${c.price_dir ? ` with price ${c.price_dir}` : ""}`;
    case "vs_btc":
      return `vs_btc ${c.asset} ${c.op} ${c.pct} pts over ${c.window_h}h`;
    case "funding_z":
      return `funding_z ${c.asset} ${c.op} ${c.z} over ${c.lookback_h}h`;
    case "liquidations":
      return `liquidations ${c.asset} ${c.side} ${c.op} $${c.usd} over ${c.window_h}h`;
  }
}

/** One thesis's unsent breaks: the text (subject, claim, its check and level, the observed value, source, time) and
 * what the queue item carries. `at`: when the newest of them broke (its tape row), so a retry is the same item. */
export type BreakAlert = {
  title: string;
  body: string;
  thesisId: string;
  subject: LedgerThesis["subject"];
  status: LedgerThesis["status"];
  at: string | null;
  claims: Array<{ id: string; kind: LedgerClaim["kind"]; text: string; check: ThesisCheck; status: LedgerClaim["status"]; observed: number | string | null; source: string | null; ts: string | null }>;
};

/** The alert for a thesis's unsent breaks, or null. Facts only. Pure. */
export function breakAlert(thesis: LedgerThesis, pending: ReadonlyArray<{ claim: LedgerClaim; tape: Extract<LedgerEvidence, { kind: "tape" }> | null }>): BreakAlert | null {
  if (!pending.length) return null;
  const subject = subjectLabel(thesis);
  const claims = pending.map(({ claim: c, tape }) => ({ id: c.id, kind: c.kind, text: c.text, check: c.check, status: c.status, observed: tape?.source.value ?? c.lastValue, source: tape?.source.source.label ?? null, ts: tape?.source.ts ?? c.checkedAt }));
  const lines = claims.map((c) => {
    const where = [c.source, c.ts].filter(Boolean).join(", ");
    return `${c.kind === "invalidation" ? "Invalidation triggered" : "Claim contradicted"}: ${c.text} [${checkText(c.check)}]. Observed ${c.observed ?? "n/a"}${where ? ` (${where})` : ""}`;
  });
  const at = pending.map((p) => p.tape?.at ?? p.claim.checkedAt).filter((x): x is string => !!x).sort().at(-1) ?? null;
  return { title: thesis.status === "invalidated" ? `Thesis invalidated: ${subject}` : `Thesis claim broke: ${subject}`, body: lines.join("\n"), thesisId: thesis.id, subject: thesis.subject, status: thesis.status, at, claims };
}

function alertFor(rec: ThesisRecord) {
  const pending = pendingBreaks(rec);
  const tapes = rec.evidence.filter((e): e is Extract<LedgerEvidence, { kind: "tape" }> => e.kind === "tape" && e.polarity === "contradicts");
  return { pending, alert: breakAlert(rec.thesis, pending.map((claim) => ({ claim, tape: tapes.filter((e) => e.claimId === claim.id).at(-1) ?? null }))) };
}

export async function recheckOpenTheses(deps: RecheckOpenDeps): Promise<RecheckOpenResult> {
  const out: RecheckOpenResult = { checked: 0, flips: 0, invalidated: 0, alerts: 0, errors: [], skipped: 0 };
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
    if (!(await deps.push(alert))) throw new Error("alert send failed; retried next tick");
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
  // An invalidation whose alert failed: the thesis is no longer open, so the loop above skipped it.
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

/** The thesis alert as a high `thesis_break` item on the signal queue (src/watch/queue.ts): the watch's next tick
 * sees the write and wakes the routine, quiet hours included. The id is the break's (newest break time, subject,
 * thesis), so an alert written whose mark then failed is not queued twice. `clock` stamps the item, after any wake
 * the tick already sent, so the wake policy counts it as new. */
export function queueBreaks(kv: Kv, clock: () => number = Date.now): Push {
  return async (a) => {
    const at = new Date(clock()).toISOString();
    const coin = a.subject.kind === "asset" ? a.subject.key : "";
    const id = `${(a.at ?? at).replace(/[-:]/g, "").slice(0, 15)}-${a.subject.key.replace(/[^A-Za-z0-9]/g, "")}-thesis_break-${a.thesisId.replace(/[^A-Za-z0-9]/g, "").slice(0, 24)}`;
    await appendItems(kv, [deskItem({ id, kind: "thesis_break", severity: "high", coin, at, text: `${a.title}. ${a.body}`, detail: a })], at);
    return true;
  };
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
  push?: Push;
  log: (msg: string) => void;
  budgetMs?: number;
  /** Told how many open theses there were, checked or left for the next tick (the watch's idle wake backstop), with
   * the pass's full result. */
  onChecked?: (n: number, r: RecheckOpenResult) => void;
}

/**
 * The watch tick's thesis pass (docs/THESIS.md): migrate old-style theses, attach the fired signals, recheck every open
 * thesis and queue its breaks, within `budgetMs`. Past the budget it starts no further thesis and returns at once; an
 * alert still in flight finishes in the background, and everything unmarked is pending next tick. Returns the log line.
 */
export async function thesisPass(d: ThesisPassDeps): Promise<string> {
  const budget = d.budgetMs ?? THESIS_PASS_BUDGET_MS;
  const start = Date.now();
  const work = (async () => {
    const ledger = thesisService(d.kv, () => d.now);
    await ledger.migrate();
    const deps = { store: ledger.store, now: () => new Date(d.now), log: d.log };
    const bridged = await bridgeSignals(deps, d.fired, d.dir);
    const r = await recheckOpenTheses({ ...deps, tape: d.tape, push: d.push, timeUp: () => Date.now() - start >= budget });
    d.onChecked?.(r.checked + r.skipped, r);
    return `${r.checked} checked, ${r.flips} flip(s), ${r.invalidated} invalidated, ${r.alerts} alert(s)${r.skipped ? `, ${r.skipped} left for the next tick` : ""}${bridged ? `, ${bridged} signal(s) attached` : ""}${r.errors.length ? `, ${r.errors.length} error(s)` : ""}`;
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
